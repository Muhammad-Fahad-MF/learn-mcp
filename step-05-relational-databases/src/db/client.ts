import { Client } from "pg";

/**
 * Open a per-request Postgres connection, run `fn`, and always close it.
 *
 * Workers cannot share TCP sockets across requests, so we never keep a Pool or
 * Client at module scope. In Step 6, callers swap `env.DATABASE_URL` for
 * `env.HYPERDRIVE.connectionString` without changing any queries.
 */
export async function withDb<T>(
  connectionString: string | undefined,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  if (!connectionString) {
    throw new Error(
      "DATABASE_URL is not configured. Add it to .dev.vars for local dev or set it with `wrangler secret put DATABASE_URL`."
    );
  }

  const client = new Client({ connectionString });

  // Attach an error listener before connecting so a dropped socket never
  // crashes the Worker isolate as an unhandled error event.
  client.on("error", (err) => {
    console.error("Postgres client error:", err.message);
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}
