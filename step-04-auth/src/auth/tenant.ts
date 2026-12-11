/**
 * Per-request tenant resolution.
 *
 * The company (orgId), user and role come ONLY from the verified access token
 * plus a fresh D1 membership lookup — never from tool arguments or headers.
 * Membership is re-checked on every call, so removal or demotion takes effect
 * on the next request.
 */

import { betterAuth } from "better-auth";
import type { AuthInfo } from "@modelcontextprotocol/server";

export interface TenantContext {
  userId: string;
  orgId: string;
  role: "member" | "admin";
}

/** Thrown when a request cannot be attributed to an active membership. */
export class TenantError extends Error {
  constructor(message: string, public readonly status: number = 403) {
    super(message);
    this.name = "TenantError";
  }
}

/**
 * Resolve the tenant for a request. Re-queries D1 every time so a removed or
 * demoted member is rejected immediately, even if their token is still valid.
 *
 * @param auth - Better Auth instance (provides `$context.adapter` for D1 access).
 * @param authInfo - Verified token claims, carrying `sub` (userId) and `org_id`.
 */
export async function resolveTenant(
  auth: ReturnType<typeof betterAuth>,
  authInfo: AuthInfo & { extra?: { org_id?: string; sub?: string } }
): Promise<TenantContext> {
  const userId = authInfo.extra?.sub ?? (authInfo as any).sub;
  const orgId = authInfo.extra?.org_id ?? (authInfo as any).orgId;

  if (!userId || typeof userId !== "string") {
    throw new TenantError("No user ID in token", 401);
  }
  if (!orgId || typeof orgId !== "string") {
    throw new TenantError("No company in token", 401);
  }

  // Re-validate membership against D1 on every request.
  // $context is a Promise; await it to get AuthContext with .adapter.
  const ctx = await auth.$context;
  const member: any = await (ctx.adapter as any).findOne({
    model: "member",
    where: [
      { field: "organizationId", value: orgId },
      { field: "userId", value: userId },
    ],
  });

  if (!member) {
    throw new TenantError("You are not a member of this company", 403);
  }
  if (member.status !== undefined && member.status !== "active") {
    throw new TenantError("Membership is not active", 403);
  }

  return {
    userId,
    orgId,
    role: member.role as "member" | "admin",
  };
}

/** Require admin role; call inside every admin-only tool handler. */
export function requireAdmin(ctx: TenantContext): void {
  if (ctx.role !== "admin") {
    throw new TenantError("Admin role required", 403);
  }
}

/** KV key prefix: org:<orgId>:user:<userId>: */
export function kvPrefix(ctx: TenantContext): string {
  return `org:${ctx.orgId}:user:${ctx.userId}:`;
}

/** KV key for a note, tenant-scoped. */
export function noteKey(ctx: TenantContext, id: string): string {
  return `${kvPrefix(ctx)}note:${id}`;
}
