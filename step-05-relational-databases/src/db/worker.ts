import { env } from "cloudflare:workers";
import type { Client } from "pg";
import type { Env } from "../auth/index";
import { withDb } from "./client";

/**
 * Run a Postgres operation from inside a Cloudflare Worker request.
 *
 * Step 5 connects via `env.DATABASE_URL` (Wrangler secret in production,
 * `.dev.vars` locally). In Step 6, swap this single line to
 * `env.HYPERDRIVE.connectionString` without touching any query code.
 */
export function withWorkerDb<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const workerEnv = env as unknown as Env;
  return withDb(workerEnv.DATABASE_URL, fn);
}
