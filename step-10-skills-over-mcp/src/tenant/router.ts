/**
 * Tenant database router.
 *
 * The SINGLE place that turns a verified `TenantContext` into the right
 * Cloudflare Hyperdrive binding:
 *   - `shared` tier     -> `env.HYPERDRIVE` (shared Neon DB + forced RLS)
 *   - `enterprise` tier -> `env.HYPERDRIVE_ENTERPRISE` (dedicated Neon DB + forced RLS)
 *
 * Fails closed: an enterprise company whose dedicated binding is missing or
 * misconfigured NEVER falls back to the shared database.
 *
 * Tool code never inspects `tenant.tier` or `tenant.dbBinding` — tools call
 * `forTenant(tenant, fn)` and let this router select the database.
 */

import type { Hyperdrive } from "@cloudflare/workers-types";
import type { DatabaseBindingName, TenantContext } from "./context";

export interface TenantRouterEnv {
  HYPERDRIVE: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
}

export interface RoutedDatabaseTarget {
  bindingName: DatabaseBindingName;
  connectionString: string;
}

/**
 * Resolve the Hyperdrive binding and connection string for a verified tenant.
 */
export function resolveHyperdriveBinding(
  env: TenantRouterEnv,
  ctx: Pick<TenantContext, "orgId" | "tier" | "dbBinding">
): RoutedDatabaseTarget {
  if (ctx.tier === "shared") {
    if (ctx.dbBinding !== "HYPERDRIVE") {
      throw new Error(
        `Invalid routing for shared tenant "${ctx.orgId}": expected HYPERDRIVE binding.`
      );
    }
    const binding = env.HYPERDRIVE;
    if (!binding?.connectionString) {
      throw new Error(
        "Shared Hyperdrive binding (HYPERDRIVE) is not configured. Check wrangler.jsonc and .env."
      );
    }
    return {
      bindingName: "HYPERDRIVE",
      connectionString: binding.connectionString,
    };
  }

  // Enterprise (dedicated) tier — explicit allowlist, NEVER fall back to shared HYPERDRIVE.
  const dedicatedBindings: Record<string, Hyperdrive | undefined> = {
    HYPERDRIVE_ENTERPRISE: env.HYPERDRIVE_ENTERPRISE,
  };

  const binding = dedicatedBindings[ctx.dbBinding];
  if (!binding?.connectionString) {
    throw new Error(
      `Dedicated Hyperdrive binding "${ctx.dbBinding}" for enterprise tenant "${ctx.orgId}" is not configured. Refusing to fall back to the shared database.`
    );
  }

  return {
    bindingName: ctx.dbBinding,
    connectionString: binding.connectionString,
  };
}
