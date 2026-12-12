/**
 * Worker-side auth factory and protected MCP handler.
 *
 * `createAuth(env)` builds the Better Auth instance per request (memoised per
 * isolate via WeakMap keyed on the D1 binding — no module-level env trap).
 * `createProtectedMcpHandler(env)` wraps `requireMcpAuth` so that:
 *   1. The access token is validated (audience = this server's resource).
 *   2. The tenant ({ orgId, userId, role, tier, dbBinding, requestId }) is
 *      resolved from D1 on every call.
 *   3. A missing/removed membership returns a clean 403, never a 500.
 *   4. The tenant is attached to authInfo.extra.tenant for buildServer.
 */

import { betterAuth } from "better-auth";
import { requireMcpAuth } from "@better-auth/mcp";
import type { Ai, D1Database, Hyperdrive, KVNamespace } from "@cloudflare/workers-types";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { authOptions, resourceUrl } from "./options";
import { resolveTenant, type TenantContext, TenantError } from "../tenant/index";
import { handleMcp } from "../mcp";

export interface Env {
  DB: D1Database;
  SETTINGS_KV: KVNamespace;
  HYPERDRIVE: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  AI?: Ai;
  EMBEDDING_PROVIDER?: string;
  RETRIEVAL_THRESHOLD?: string;
  BETTER_AUTH_URL: string;
  BETTER_AUTH_SECRET: string;
}

/** Memoised Better Auth instance per isolate, keyed on the D1 binding object. */
const authCache = new WeakMap<D1Database, ReturnType<typeof betterAuth>>();

export function createAuth(env: Env): ReturnType<typeof betterAuth> {
  let auth = authCache.get(env.DB);
  if (!auth) {
    auth = betterAuth(
      authOptions({
        database: env.DB,
        baseURL: env.BETTER_AUTH_URL,
        secret: env.BETTER_AUTH_SECRET,
      }) as any
    );
    authCache.set(env.DB, auth);
  }
  return auth!;
}

/**
 * Build the protected /mcp handler.
 *
 * requireMcpAuth validates the JWT in-process via local JWKS (no HTTP request),
 * checking signature, issuer, audience (= resource), and expiry. Missing or
 * invalid tokens get a 401 with an RFC 9728 WWW-Authenticate header pointing to
 * /.well-known/oauth-protected-resource/mcp.
 *
 * The delegate builds AuthInfo from the verified claims (sub + org_id), resolves
 * the caller's live membership, role, and isolation tier from D1 on every request,
 * and passes the resolved TenantContext into the module-level MCP handler via
 * authInfo.extra.tenant.
 */
export function createProtectedMcpHandler(env: Env) {
  const auth = createAuth(env);
  const resource = resourceUrl(env.BETTER_AUTH_URL);

  return requireMcpAuth(
    auth as any,
    async (request, claims: any) => {
      const scope = typeof claims.scope === "string" ? claims.scope : "";
      const clientId =
        (typeof claims.azp === "string" && claims.azp) ||
        (typeof claims.client_id === "string" && claims.client_id) ||
        "unknown";
      const sub = typeof claims.sub === "string" ? claims.sub : undefined;
      const orgId = typeof claims.org_id === "string" ? claims.org_id : undefined;

      const authInfo: AuthInfo & {
        extra?: { org_id?: string; sub?: string; tenant?: TenantContext };
      } = {
        token: request.headers.get("authorization")?.slice(7) ?? "",
        clientId,
        scopes: scope ? scope.split(" ") : [],
        expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
        resource: new URL(resource),
        extra: {
          sub,
          org_id: orgId,
        },
      };

      // Resolve tenant from D1 BEFORE calling mcpHandler.fetch.
      // Rejects removed/missing/inactive membership with a clean 403.
      try {
        const tenant = await resolveTenant(auth as any, env.DB, authInfo);
        authInfo.extra = {
          ...authInfo.extra,
          org_id: tenant.orgId,
          sub: tenant.userId,
          tenant,
        };
      } catch (err) {
        if (err instanceof TenantError) {
          return new Response(
            JSON.stringify({ error: err.message }),
            { status: err.status, headers: { "Content-Type": "application/json" } }
          );
        }
        throw err;
      }

      // Strict pass-through: authInfo reaches the factory context (ctx.authInfo)
      // and tool/resource/prompt callbacks via buildServer.
      return handleMcp(request, authInfo);
    },
    { resource }
  );
}
