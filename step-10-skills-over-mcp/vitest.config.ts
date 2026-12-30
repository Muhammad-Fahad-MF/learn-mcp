import { createRequire } from "node:module";
import path from "node:path";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { parseDotVars } from "./db/migrate.ts";
import {
  TEST_CONNECTOR_PASSWORD,
  WORKER_ENTERPRISE_DB_NAME,
  WORKER_SHARED_DB_NAME,
} from "./test/db-helper.ts";

const require = createRequire(import.meta.url);
// @cloudflare/vitest-plugin resolves workerd CJS fallback requests through the root Vite
// server, so pg-cloudflare's "workerd" export condition needs a root alias in project mode.
// Node ("db" project) never loads pg-cloudflare.
const pgCloudflareWorkerd = path.join(
  path.dirname(require.resolve("pg-cloudflare/package.json")),
  "dist/index.js"
);

function buildConnectorUrl(adminUrl: string, dbName: string): string {
  const parsed = new URL(adminUrl);
  parsed.pathname = `/${dbName}`;
  parsed.username = "stockroom_connector";
  parsed.password = TEST_CONNECTOR_PASSWORD;
  return parsed.toString();
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  const dotVars = parseDotVars(path.join(import.meta.dirname, ".dev.vars"));
  const testAdminUrl = process.env.TEST_DATABASE_URL || dotVars.TEST_DATABASE_URL || "";

  // Wire Miniflare's two local Hyperdrive bindings (shared + dedicated enterprise)
  // to the two disposable Postgres databases created by `test/global-setup.ts`,
  // connecting strictly as the least-privilege `stockroom_connector` role (NOBYPASSRLS).
  if (testAdminUrl) {
    process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = buildConnectorUrl(
      testAdminUrl,
      WORKER_SHARED_DB_NAME
    );
    process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE =
      buildConnectorUrl(testAdminUrl, WORKER_ENTERPRISE_DB_NAME);
  }

  return {
    resolve: {
      alias: {
        "pg-cloudflare": pgCloudflareWorkerd,
      },
    },
    test: {
      globalSetup: ["./test/global-setup.ts"],
      projects: [
        {
          test: {
            name: "db",
            environment: "node",
            // Run Postgres DB files sequentially so CREATE/DROP DATABASE never contend on cluster locks.
            fileParallelism: false,
            testTimeout: 30_000,
            hookTimeout: 30_000,
            include: [
              "test/migrations.test.ts",
              "test/sales-queries.test.ts",
              "test/rls-matrix.test.ts",
              "test/tenancy/database-isolation.test.ts",
              "test/retrieval.test.ts",
            ],
          },
        },
        {
          test: {
            name: "worker",
            testTimeout: 30_000,
            hookTimeout: 30_000,
            include: [
              "test/auth.test.ts",
              "test/oauth-e2e.test.ts",
              "test/stateless.test.ts",
              "test/sales.test.ts",
              "test/tenancy/worker-isolation.test.ts",
              "test/retrieval-worker.test.ts",
              "test/widgets.test.ts",
              "test/skills.test.ts",
            ],
          },
          plugins: [
            cloudflareTest({
              wrangler: { configPath: "./wrangler.jsonc" },
              // Keep unit tests and CI 100% offline: never reach Cloudflare Workers AI over the network.
              remoteBindings: false,
              miniflare: {
                bindings: {
                  BETTER_AUTH_SECRET: "test-only-secret-test-only-secret-test-only",
                  BETTER_AUTH_URL: "http://localhost",
                  EMBEDDING_PROVIDER: "test",
                  TEST_MIGRATIONS: migrations,
                },
              },
            }),
          ],
        },
      ],
    },
  };
});
