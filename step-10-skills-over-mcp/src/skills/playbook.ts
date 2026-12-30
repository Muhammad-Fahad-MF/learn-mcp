/**
 * Worker-side company playbook store: Neon Postgres (with forced RLS) +
 * Cloudflare Workers KV cache under `tenantKey(ctx, "playbook")` (`org:<orgId>:playbook`).
 *
 * Reads check KV first, fall back to Neon through `forTenant(ctx, ...)`, and
 * populate KV with a short TTL. Admin updates write to Neon through `forTenant`
 * and immediately delete the company's KV key so the next `skills/list`,
 * `skills/get`, or `resources/read` immediately observes the new content and
 * recalculated SHA-256 digest.
 */

import type { KVNamespace } from "@cloudflare/workers-types";
import { forTenant } from "../db/worker";
import { requireAdmin, tenantKey, type TenantContext } from "../tenant/index";
import {
  readCompanyPlaybookFromDb,
  upsertCompanyPlaybookInDb,
  type CompanyPlaybook,
  type UpdateCompanyPlaybookInput,
} from "./playbook-queries";

export {
  DEFAULT_COMPANY_PLAYBOOK,
  PLAYBOOK_FIELD_MAX_LENGTH,
  readCompanyPlaybookFromDb,
  upsertCompanyPlaybookInDb,
  validatePlaybookPatch,
  type CompanyPlaybook,
  type UpdateCompanyPlaybookInput,
} from "./playbook-queries";

export const PLAYBOOK_CACHE_TTL_SECONDS = 300;

export interface CompanyPlaybookResult extends CompanyPlaybook {
  source: "cache" | "database";
  cacheKey: string;
}

/**
 * Fetch the signed-in company's playbook data: KV (`org:<orgId>:playbook`) first,
 * then Neon via `forTenant(ctx, ...)`.
 */
export async function getCompanyPlaybook(
  ctx: TenantContext,
  kv: KVNamespace
): Promise<CompanyPlaybookResult> {
  const cacheKey = tenantKey(ctx, "playbook");
  const cached = await kv.get<CompanyPlaybook>(cacheKey, "json");

  // Defense in depth: verify cached payload matches the verified orgId before trusting it.
  if (cached && cached.orgId === ctx.orgId) {
    return {
      ...cached,
      source: "cache",
      cacheKey,
    };
  }

  const fromDb = await forTenant(ctx, (client) => readCompanyPlaybookFromDb(client, ctx.orgId));
  await kv.put(cacheKey, JSON.stringify(fromDb), {
    expirationTtl: PLAYBOOK_CACHE_TTL_SECONDS,
  });

  return {
    ...fromDb,
    source: "database",
    cacheKey,
  };
}

/**
 * Admin-only playbook update: writes to Neon via `forTenant` and immediately clears KV cache
 * so the company-playbook skill's SHA-256 digest updates on the very next read.
 */
export async function updateCompanyPlaybook(
  ctx: TenantContext,
  kv: KVNamespace,
  input: UpdateCompanyPlaybookInput
): Promise<CompanyPlaybookResult> {
  requireAdmin(ctx);
  const cacheKey = tenantKey(ctx, "playbook");
  const updated = await forTenant(ctx, (client) =>
    upsertCompanyPlaybookInDb(client, ctx.orgId, input)
  );
  await kv.delete(cacheKey);

  return {
    ...updated,
    source: "database",
    cacheKey,
  };
}

export function formatCompanyPlaybookAsText(
  playbook: CompanyPlaybookResult,
  heading: string = "Company Playbook"
): string {
  return [
    `${heading} (company: ${playbook.orgId}):`,
    `- Sales targets: ${playbook.salesTargets}`,
    `- Product terms: ${playbook.productTerms}`,
    `- Sign-off steps: ${playbook.signOffSteps}`,
    `- Last updated: ${playbook.updatedAt ?? "defaults (not customized yet)"}`,
    `- Source: ${playbook.source} (KV key: ${playbook.cacheKey})`,
  ].join("\n");
}
