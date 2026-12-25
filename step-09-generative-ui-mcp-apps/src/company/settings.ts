/**
 * Worker-side company settings layer: Neon Postgres (with forced RLS) +
 * Cloudflare Workers KV cache under `tenantKey(ctx, "settings")` (`org:<orgId>:settings`).
 *
 * Reads check KV first, fall back to Neon through `forTenant(ctx, ...)`, and
 * populate KV with a short TTL. Admin updates write to Neon through `forTenant`
 * and immediately delete the company's KV key so stale settings are never served.
 */

import type { KVNamespace } from "@cloudflare/workers-types";
import { forTenant } from "../db/worker";
import { requireAdmin, tenantKey, type TenantContext } from "../tenant/index";
import {
  readCompanySettingsFromDb,
  upsertCompanySettingsInDb,
  type CompanySettings,
  type UpdateCompanySettingsInput,
} from "./settings-queries";

export {
  DEFAULT_COMPANY_SETTINGS,
  readCompanySettingsFromDb,
  upsertCompanySettingsInDb,
  validateSettingsPatch,
  type CompanySettings,
  type UpdateCompanySettingsInput,
} from "./settings-queries";

export const SETTINGS_CACHE_TTL_SECONDS = 300;

export interface CompanySettingsResult extends CompanySettings {
  source: "cache" | "database";
  cacheKey: string;
}

/**
 * Fetch company settings: KV cache (`org:<orgId>:settings`) first, then Neon via `forTenant`.
 */
export async function getCompanySettings(
  ctx: TenantContext,
  kv: KVNamespace
): Promise<CompanySettingsResult> {
  const cacheKey = tenantKey(ctx, "settings");
  const cached = await kv.get<CompanySettings>(cacheKey, "json");

  // Defense in depth: verify cached payload matches the verified orgId before trusting it.
  if (cached && cached.orgId === ctx.orgId) {
    return {
      ...cached,
      source: "cache",
      cacheKey,
    };
  }

  const fromDb = await forTenant(ctx, (client) => readCompanySettingsFromDb(client, ctx.orgId));
  await kv.put(cacheKey, JSON.stringify(fromDb), {
    expirationTtl: SETTINGS_CACHE_TTL_SECONDS,
  });

  return {
    ...fromDb,
    source: "database",
    cacheKey,
  };
}

/**
 * Admin-only settings update: writes to Neon via `forTenant` and clears KV cache.
 */
export async function updateCompanySettings(
  ctx: TenantContext,
  kv: KVNamespace,
  input: UpdateCompanySettingsInput
): Promise<CompanySettingsResult> {
  requireAdmin(ctx);
  const cacheKey = tenantKey(ctx, "settings");
  const updated = await forTenant(ctx, (client) =>
    upsertCompanySettingsInDb(client, ctx.orgId, input)
  );
  await kv.delete(cacheKey);

  return {
    ...updated,
    source: "database",
    cacheKey,
  };
}

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

export function formatCompanySettingsAsText(
  settings: CompanySettingsResult,
  heading: string = "Company Settings"
): string {
  const monthName =
    MONTH_NAMES[settings.fiscalYearStartMonth - 1] ?? String(settings.fiscalYearStartMonth);
  return [
    `${heading} (company: ${settings.orgId}):`,
    `- Currency: ${settings.currency}`,
    `- Fiscal year start month: ${settings.fiscalYearStartMonth} (${monthName})`,
    `- Sales alert threshold: ${settings.salesThreshold} ${settings.currency}`,
    `- Last updated: ${settings.updatedAt ?? "defaults (not customized yet)"}`,
    `- Source: ${settings.source} (KV key: ${settings.cacheKey})`,
  ].join("\n");
}
