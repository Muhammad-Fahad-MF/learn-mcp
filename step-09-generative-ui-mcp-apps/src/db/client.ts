import { Client } from "pg";
import { logSafeDbError } from "../shared/errors";

export interface TenantScope {
  orgId: string;
}

/**
 * Open a per-request Postgres connection, run `fn`, and always close it.
 *
 * Workers cannot share TCP sockets across requests, so we never keep a Pool or
 * Client at module scope. Hyperdrive pools the upstream TCP connections behind
 * `env.HYPERDRIVE.connectionString`.
 */
export async function withDb<T>(
  connectionString: string | undefined,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  if (!connectionString) {
    throw new Error(
      "Hyperdrive/Postgres connection string is not configured. Bind HYPERDRIVE in wrangler.jsonc and set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env for local dev."
    );
  }

  const client = new Client({ connectionString });
  let closing = false;

  // Attach an error listener before connecting so a dropped socket never
  // crashes the Worker isolate as an unhandled error event. Log code only (no row data).
  // Ignore pg-cloudflare's benign TypeError emitted during intentional `client.end()` teardown.
  client.on("error", (err) => {
    if (closing && err instanceof TypeError) return;
    logSafeDbError("client-socket", err);
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
}

/**
 * Run `fn` inside a single transaction on an already-connected `Client` with
 * `app.tenant_id` set strictly for this transaction (`is_local = true`).
 *
 * Because `is_local` is `true`, PostgreSQL clears `app.tenant_id` automatically
 * when the transaction commits or rolls back — a pooled Hyperdrive connection
 * can never carry one company's tenant setting into the next request (book lesson 19.9).
 */
export async function runInTenantTransaction<T>(
  client: Client,
  ctx: TenantScope,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const orgId = ctx.orgId?.trim();
  if (!orgId) {
    throw new Error("A non-empty verified tenant orgId is required.");
  }

  await client.query("BEGIN");
  try {
    // Parameterized ($1) + transaction-local (true): never interpolate tenant IDs into SQL.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

/**
 * Open a Postgres connection, start a transaction scoped to `ctx.orgId` via
 * `set_config('app.tenant_id', $1, true)`, run `fn`, commit (or roll back on error),
 * and close the connection.
 */
export async function forTenantDb<T>(
  connectionString: string | undefined,
  ctx: TenantScope,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  return withDb(connectionString, (client) => runInTenantTransaction(client, ctx, fn));
}
