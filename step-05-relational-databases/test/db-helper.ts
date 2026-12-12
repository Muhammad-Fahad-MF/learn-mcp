import { randomUUID } from "node:crypto";
import path from "node:path";
import { Client } from "pg";
import { parseDotVars } from "../db/migrate";

export interface DisposableTestDb {
  dbName: string;
  connectionString: string;
  drop: () => Promise<void>;
}

/**
 * Resolve the admin Postgres URL for automated tests from `TEST_DATABASE_URL`
 * (environment variable or local `.dev.vars`).
 *
 * Refuses to use `DATABASE_URL` or any non-local host (unless
 * `ALLOW_REMOTE_TEST_DB=true`) so tests can never touch `dev` or `step-05`.
 */
export function resolveTestAdminUrl(): string {
  const stepRoot = path.resolve(import.meta.dirname, "..");
  const dotVars = parseDotVars(path.join(stepRoot, ".dev.vars"));

  const testUrl = process.env.TEST_DATABASE_URL || dotVars.TEST_DATABASE_URL || "";
  const devUrl = process.env.DATABASE_URL || dotVars.DATABASE_URL || "";

  if (!testUrl) {
    throw new Error(
      "TEST_DATABASE_URL is not set. Start your local PostgreSQL 18.4 service (`postgresql-x64-18`) " +
        "and add `TEST_DATABASE_URL=postgresql://postgres:<password>@localhost:5432/postgres` to `.dev.vars`."
    );
  }

  if (devUrl && testUrl === devUrl) {
    throw new Error(
      "TEST_DATABASE_URL must not match DATABASE_URL — tests create and drop databases and must never target your dev or step-05 Neon branch."
    );
  }

  const parsed = new URL(testUrl);
  const localHosts = new Set(["localhost", "127.0.0.1", "::1"]);
  if (!localHosts.has(parsed.hostname) && process.env.ALLOW_REMOTE_TEST_DB !== "true") {
    throw new Error(
      `TEST_DATABASE_URL host "${parsed.hostname}" is not local. Set ALLOW_REMOTE_TEST_DB=true only if pointing at a dedicated test-only remote Postgres.`
    );
  }

  return testUrl;
}

/**
 * Create a fresh Postgres database owned exclusively by this test run and
 * return a `drop()` cleanup helper that terminates connections and drops it.
 */
export async function createDisposableTestDb(): Promise<DisposableTestDb> {
  const adminUrl = resolveTestAdminUrl();
  const dbName = `learn_mcp_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

  const admin = new Client({ connectionString: adminUrl });
  admin.on("error", (err) => {
    console.error("Test admin Postgres client error:", err.message);
  });

  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await admin.end().catch(() => {});
  }

  const targetUrl = new URL(adminUrl);
  targetUrl.pathname = `/${dbName}`;

  const drop = async () => {
    const cleanup = new Client({ connectionString: adminUrl });
    cleanup.on("error", (err) => {
      console.error("Test cleanup Postgres client error:", err.message);
    });
    await cleanup.connect();
    try {
      await cleanup.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
        [dbName]
      );
      await cleanup.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    } finally {
      await cleanup.end().catch(() => {});
    }
  };

  return {
    dbName,
    connectionString: targetUrl.toString(),
    drop,
  };
}
