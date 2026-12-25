/**
 * Tenant-scoped naming and envelope helpers reused by steps 7 through 21.
 *
 * Every KV key, Durable Object name, log prefix, queue message, Workflow run,
 * MCP Task, and Event carries the verified company (`orgId`) from `TenantContext`
 * — never from tool input (book lesson 18.12).
 */

import type { TenantContext, TenantEnvelope } from "./context";

/**
 * Valid single key/name segment: printable ASCII without `:`, whitespace,
 * path traversal (`..`), or slashes. Prevents key-space collisions such as
 * `orgId = "a:settings"` or `part = "../org:b:settings"`.
 */
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

function assertSafeSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("..")) {
    throw new Error(`Invalid ${label}: must be a non-empty safe identifier without ".."`);
  }
  if (!SAFE_SEGMENT_RE.test(trimmed)) {
    throw new Error(
      `Invalid ${label} "${trimmed}": only letters, digits, ".", "_" and "-" are allowed (no ":" or whitespace)`
    );
  }
  return trimmed;
}

/**
 * Build a company-scoped Workers KV key: `org:<orgId>:<part1>:<part2>...`.
 *
 * Example: `tenantKey(ctx, "settings")` -> `"org:org_abc:settings"`.
 */
export function tenantKey(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  const orgId = assertSafeSegment(ctx.orgId, "tenant orgId");
  if (parts.length === 0) {
    throw new Error("tenantKey requires at least one key part after the tenant prefix");
  }
  const safeParts = parts.map((part, idx) => assertSafeSegment(part, `key part[${idx}]`));
  return `org:${orgId}:${safeParts.join(":")}`;
}

/**
 * Build a tenant-scoped Cloudflare Durable Object name from verified IDs:
 *   - `scope = "user"` (default): `org:<orgId>:user:<userId>` (per-user drafts, rate limits)
 *   - `scope = "company"`: `org:<orgId>` (company-wide counters, limits, subscriptions)
 *
 * Never build a Durable Object name from tool input.
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "user" | "company" = "user"
): string {
  const orgId = assertSafeSegment(ctx.orgId, "tenant orgId");
  if (scope === "company") {
    return `org:${orgId}`;
  }
  const userId = assertSafeSegment(ctx.userId, "tenant userId");
  return `org:${orgId}:user:${userId}`;
}

/**
 * Create a portable TenantEnvelope for queue messages, Workflow params,
 * MCP Tasks, and Events.
 */
export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">
): TenantEnvelope {
  const orgId = assertSafeSegment(ctx.orgId, "tenant orgId");
  const userId = assertSafeSegment(ctx.userId, "tenant userId");
  const requestId = assertSafeSegment(ctx.requestId, "requestId");
  return Object.freeze({ orgId, userId, requestId });
}

/** Safe log prefix carrying orgId and requestId without any business row data or PII. */
export function tenantLogPrefix(ctx: Pick<TenantContext, "orgId" | "requestId">): string {
  return `[org=${ctx.orgId} req=${ctx.requestId}]`;
}
