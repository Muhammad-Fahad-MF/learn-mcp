import path from "node:path";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

  return {
    test: {
      // pool and poolRunner are set by the cloudflareTest() plugin below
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
  };
});
