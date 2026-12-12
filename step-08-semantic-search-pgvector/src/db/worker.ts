import { env } from "cloudflare:workers";
import type { Client } from "pg";
import type { Env } from "../auth/index";
import {
  resolveHyperdriveBinding,
  tenantLogPrefix,
  type TenantContext,
} from "../tenant/index";
import { forTenantDb } from "./client";

/**
 * Single database entry point for every Worker MCP tool, resource, and prompt.
 *
 * - Routes through `resolveHyperdriveBinding(env, ctx)`:
 *     - `shared` tier     -> `env.HYPERDRIVE` (shared Neon DB, caching disabled)
 *     - `enterprise` tier -> `env.HYPERDRIVE_ENTERPRISE` (dedicated Neon DB, caching disabled)
 * - Opens a transaction, sets `set_config('app.tenant_id', $1, true)` from the
 *   verified `TenantContext.orgId` (never from tool arguments), runs `fn`, and commits.
 * - Rolls back automatically on any error so writes are atomic and `app.tenant_id`
 *   never leaks across pooled connections.
 *
 * No tool code ever inspects `tenant.tier` or `tenant.dbBinding`.
 */
export function forTenant<T>(
  ctx: Pick<TenantContext, "orgId" | "tier" | "dbBinding" | "requestId">,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const workerEnv = env as unknown as Env;
  const target = resolveHyperdriveBinding(workerEnv, ctx);
  console.log(
    `[tenant-router] ${tenantLogPrefix(ctx)} tier=${ctx.tier} binding=${target.bindingName}`
  );
  return forTenantDb(target.connectionString, ctx, fn);
}
