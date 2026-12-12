import { env } from "cloudflare:workers";
import type { Client } from "pg";
import type { Env } from "../auth/index";
import type { TenantContext } from "../auth/tenant";
import { forTenantDb } from "./client";

/**
 * Single database entry point for every Worker MCP tool (book lesson 19.9).
 *
 * - Connects strictly through the `HYPERDRIVE` binding (pooled connections to Neon
 *   as the least-privilege `stockroom_connector` role, with query caching disabled).
 * - Opens a transaction, sets `set_config('app.tenant_id', $1, true)` from the
 *   verified `TenantContext.orgId` (never from tool arguments), runs `fn`, and commits.
 * - Rolls back automatically on any error so writes are atomic and `app.tenant_id`
 *   never leaks across pooled connections.
 */
export function forTenant<T>(
  ctx: Pick<TenantContext, "orgId">,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const workerEnv = env as unknown as Env;
  return forTenantDb(workerEnv.HYPERDRIVE?.connectionString, ctx, fn);
}
