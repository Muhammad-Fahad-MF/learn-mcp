/**
 * Per-request tenant context resolution.
 *
 * The company (`orgId`), user (`userId`), current `role`, and isolation `tier`
 * are resolved ONCE per request from the verified OAuth access token plus live
 * D1 lookups (`member` and `tenants`) — never from tool arguments or headers.
 *
 * Membership and role are re-checked against D1 on EVERY request, so a removed
 * member or demoted admin loses access on their very next call, even while
 * their JWT has not yet expired (book lesson 18.14).
 */

import type { D1Database } from "@cloudflare/workers-types";
import type { AuthInfo } from "@modelcontextprotocol/server";
import type { betterAuth } from "better-auth";
import { z } from "zod";

export const TENANT_TIERS = ["shared", "enterprise"] as const;
export type TenantTier = (typeof TENANT_TIERS)[number];

export const TENANT_ROLES = ["member", "admin"] as const;
export type TenantRole = (typeof TENANT_ROLES)[number];

export const ALLOWED_DB_BINDINGS = ["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"] as const;
export type DatabaseBindingName = (typeof ALLOWED_DB_BINDINGS)[number];

export interface TenantContext {
  readonly orgId: string;
  readonly userId: string;
  readonly role: TenantRole;
  readonly tier: TenantTier;
  readonly dbBinding: DatabaseBindingName;
  readonly requestId: string;
}

/**
 * Portable tenant envelope carried by queue messages, Workflow params,
 * MCP Tasks, and Events in steps 12 to 15. Background handlers re-check
 * membership and role from D1 before taking any consequential action.
 */
export interface TenantEnvelope {
  readonly orgId: string;
  readonly userId: string;
  readonly requestId: string;
}

export const TenantEnvelopeSchema = z.object({
  orgId: z.string().trim().min(1).max(128),
  userId: z.string().trim().min(1).max(128),
  requestId: z.string().trim().min(1).max(128),
});

/** Thrown when a request cannot be attributed to an active membership or valid tenant config. */
export class TenantError extends Error {
  constructor(
    message: string,
    public readonly status: number = 403
  ) {
    super(message);
    this.name = "TenantError";
  }
}

function isAllowedDbBinding(value: string): value is DatabaseBindingName {
  return (ALLOWED_DB_BINDINGS as readonly string[]).includes(value);
}

function isTenantTier(value: string): value is TenantTier {
  return (TENANT_TIERS as readonly string[]).includes(value);
}

/**
 * Resolve the verified TenantContext for a single HTTP request.
 *
 * 1. Reads `userId` (`sub`) and `orgId` (`org_id`) exclusively from the verified token.
 * 2. Re-queries D1 `member` table to confirm active membership and fetch the live role.
 * 3. Queries D1 `tenants` table to fetch the company's isolation tier and database binding
 *    (defaulting to `shared` / `HYPERDRIVE` for newly created companies with no row yet).
 */
export async function resolveTenant(
  auth: ReturnType<typeof betterAuth>,
  db: D1Database,
  authInfo: AuthInfo & { extra?: { org_id?: string; sub?: string } },
  requestId: string = crypto.randomUUID()
): Promise<TenantContext> {
  const extra = authInfo.extra as { sub?: unknown; org_id?: unknown } | undefined;
  const rawUserId = extra?.sub;
  const rawOrgId = extra?.org_id;

  if (!rawUserId || typeof rawUserId !== "string" || !rawUserId.trim()) {
    throw new TenantError("No user ID in token", 401);
  }
  if (!rawOrgId || typeof rawOrgId !== "string" || !rawOrgId.trim()) {
    throw new TenantError("No company in token", 401);
  }

  const userId = rawUserId.trim();
  const orgId = rawOrgId.trim();

  // Re-validate membership and current role against D1 on EVERY request.
  const ctx = await auth.$context;
  const member = (await (ctx.adapter as unknown as {
    findOne: (q: {
      model: string;
      where: Array<{ field: string; value: string }>;
    }) => Promise<{ role?: string; status?: string } | null>;
  }).findOne({
    model: "member",
    where: [
      { field: "organizationId", value: orgId },
      { field: "userId", value: userId },
    ],
  })) as { role?: string; status?: string } | null;

  if (!member) {
    throw new TenantError("You are not a member of this company", 403);
  }
  if (member.status !== undefined && member.status !== "active") {
    throw new TenantError("Membership is not active", 403);
  }

  // Strictly normalize role: only explicit "admin" grants admin privileges.
  const role: TenantRole = member.role === "admin" ? "admin" : "member";

  // Resolve isolation tier & database binding from D1 `tenants` table.
  const tenantRow = await db
    .prepare('SELECT "tier", "db_binding" FROM "tenants" WHERE "org_id" = ? LIMIT 1')
    .bind(orgId)
    .first<{ tier: string; db_binding: string }>();

  let tier: TenantTier = "shared";
  let dbBinding: DatabaseBindingName = "HYPERDRIVE";

  if (tenantRow) {
    if (!isTenantTier(tenantRow.tier) || !isAllowedDbBinding(tenantRow.db_binding)) {
      throw new TenantError("Invalid tenant database routing configuration", 500);
    }
    tier = tenantRow.tier;
    dbBinding = tenantRow.db_binding;
  }

  if (tier === "shared" && dbBinding !== "HYPERDRIVE") {
    throw new TenantError("Shared-tier tenants must route through HYPERDRIVE", 500);
  }
  if (tier === "enterprise" && dbBinding === "HYPERDRIVE") {
    throw new TenantError("Enterprise-tier tenants must route through a dedicated database binding", 500);
  }

  return Object.freeze({
    orgId,
    userId,
    role,
    tier,
    dbBinding,
    requestId,
  });
}

/** Require admin role; call inside every admin-only tool handler. */
export function requireAdmin(ctx: Pick<TenantContext, "role">): void {
  if (ctx.role !== "admin") {
    throw new TenantError("Admin role required", 403);
  }
}
