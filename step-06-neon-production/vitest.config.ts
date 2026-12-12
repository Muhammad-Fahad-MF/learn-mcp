import { createRequire } from "node:module";
import path from "node:path";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { parseDotVars } from "./db/migrate.ts";

const require = createRequire(import.meta.url);
// @cloudflare/vitest-plugin resolves workerd CJS fallback requests through the root Vite
// server, so pg-cloudflare's "workerd" export condition needs a root alias in project mode.
// Node ("db" project) never loads pg-cloudflare.
const pgCloudflareWorkerd = path.join(
  path.dirname(require.resolve("pg-cloudflare/package.json")),
  "dist/index.js"
);

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  const dotVars = parseDotVars(path.join(import.meta.dirname, ".dev.vars"));
  const testAdminUrl = process.env.TEST_DATABASE_URL || dotVars.TEST_DATABASE_URL || "";

  // Wire Miniflare's local Hyperdrive binding to the local test Postgres instance
  // so worker tests never touch a Neon branch or require credentials in wrangler.jsonc.
  if (testAdminUrl) {
    process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = testAdminUrl;
  }

  return {
    resolve: {
      alias: {
        "pg-cloudflare": pgCloudflareWorkerd,
      },
    },
    test: {
      projects: [
        {
          test: {
            name: "db",
            environment: "node",
            include: [
              "test/migrations.test.ts",
              "test/sales-queries.test.ts",
              "test/rls-matrix.test.ts",
            ],
          },
        },
        {
          test: {
            name: "worker",
            include: [
              "test/auth.test.ts",
              "test/oauth-e2e.test.ts",
              "test/stateless.test.ts",
              "test/sales.test.ts",
            ],
          },
          plugins: [
            cloudflareTest({
              wrangler: { configPath: "./wrangler.jsonc" },
              miniflare: {
                bindings: {
                  BETTER_AUTH_SECRET: "test-only-secret-test-only-secret-test-only",
                  BETTER_AUTH_URL: "http://localhost",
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
