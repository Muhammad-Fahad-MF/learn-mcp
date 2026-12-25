/**
 * Pure PostgreSQL queries and validation for `public.company_settings`.
 *
 * Kept free of `cloudflare:workers` imports so both the Worker runtime and
 * Node-based Postgres tests / setup scripts can import it directly.
 */

import type { Client } from "pg";
import { ToolValidationError } from "../shared/errors";

export const DEFAULT_COMPANY_SETTINGS = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  salesThreshold: "1000.00",
} as const;

export interface CompanySettings {
  orgId: string;
  currency: string;
  fiscalYearStartMonth: number;
  salesThreshold: string;
  updatedAt: string | null;
}

export interface UpdateCompanySettingsInput {
  currency?: string;
  fiscalYearStartMonth?: number;
  salesThreshold?: number;
}

const CURRENCY_RE = /^[A-Z]{3}$/;

export function validateSettingsPatch(input: UpdateCompanySettingsInput): {
  currency?: string;
  fiscalYearStartMonth?: number;
  salesThreshold?: string;
} {
  const out: {
    currency?: string;
    fiscalYearStartMonth?: number;
    salesThreshold?: string;
  } = {};

  if (input.currency !== undefined) {
    const clean = input.currency.trim().toUpperCase();
    if (!CURRENCY_RE.test(clean)) {
      throw new ToolValidationError(
        "currency must be a 3-letter uppercase ISO 4217 code (for example USD, EUR, GBP, or PKR)."
      );
    }
    out.currency = clean;
  }

  if (input.fiscalYearStartMonth !== undefined) {
    if (
      !Number.isInteger(input.fiscalYearStartMonth) ||
      input.fiscalYearStartMonth < 1 ||
      input.fiscalYearStartMonth > 12
    ) {
      throw new ToolValidationError("fiscalYearStartMonth must be an integer between 1 and 12.");
    }
    out.fiscalYearStartMonth = input.fiscalYearStartMonth;
  }

  if (input.salesThreshold !== undefined) {
    if (
      typeof input.salesThreshold !== "number" ||
      !Number.isFinite(input.salesThreshold) ||
      input.salesThreshold < 0 ||
      input.salesThreshold > 1_000_000_000
    ) {
      throw new ToolValidationError(
        "salesThreshold must be a non-negative number up to 1,000,000,000."
      );
    }
    out.salesThreshold = input.salesThreshold.toFixed(2);
  }

  if (
    out.currency === undefined &&
    out.fiscalYearStartMonth === undefined &&
    out.salesThreshold === undefined
  ) {
    throw new ToolValidationError(
      "Provide at least one setting to update: currency, fiscalYearStartMonth, or salesThreshold."
    );
  }

  return out;
}

/**
 * Pure Postgres read (must run inside a tenant-scoped transaction).
 * Returns company defaults when no row exists yet.
 */
export async function readCompanySettingsFromDb(
  client: Client,
  orgId: string
): Promise<CompanySettings> {
  const res = await client.query<{
    org_id: string;
    currency: string;
    fiscal_year_start_month: number;
    sales_threshold: string;
    updated_at: string;
  }>(
    `SELECT org_id,
            currency,
            fiscal_year_start_month::int AS fiscal_year_start_month,
            sales_threshold::text AS sales_threshold,
            updated_at::text AS updated_at
     FROM public.company_settings
     WHERE org_id = $1
     LIMIT 1`,
    [orgId]
  );

  const row = res.rows[0];
  if (!row) {
    return {
      orgId,
      currency: DEFAULT_COMPANY_SETTINGS.currency,
      fiscalYearStartMonth: DEFAULT_COMPANY_SETTINGS.fiscalYearStartMonth,
      salesThreshold: DEFAULT_COMPANY_SETTINGS.salesThreshold,
      updatedAt: null,
    };
  }

  return {
    orgId: row.org_id,
    currency: row.currency,
    fiscalYearStartMonth: row.fiscal_year_start_month,
    salesThreshold: row.sales_threshold,
    updatedAt: row.updated_at,
  };
}

/**
 * Pure Postgres upsert (must run inside a tenant-scoped transaction).
 */
export async function upsertCompanySettingsInDb(
  client: Client,
  orgId: string,
  input: UpdateCompanySettingsInput
): Promise<CompanySettings> {
  const patch = validateSettingsPatch(input);
  const current = await readCompanySettingsFromDb(client, orgId);

  const nextCurrency = patch.currency ?? current.currency;
  const nextFiscalMonth = patch.fiscalYearStartMonth ?? current.fiscalYearStartMonth;
  const nextThreshold = patch.salesThreshold ?? current.salesThreshold;

  const res = await client.query<{
    org_id: string;
    currency: string;
    fiscal_year_start_month: number;
    sales_threshold: string;
    updated_at: string;
  }>(
    `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at)
     VALUES ($1, $2, $3, $4::numeric(12, 2), now())
     ON CONFLICT (org_id) DO UPDATE SET
       currency = EXCLUDED.currency,
       fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
       sales_threshold = EXCLUDED.sales_threshold,
       updated_at = now()
     RETURNING org_id,
               currency,
               fiscal_year_start_month::int AS fiscal_year_start_month,
               sales_threshold::text AS sales_threshold,
               updated_at::text AS updated_at`,
    [orgId, nextCurrency, nextFiscalMonth, nextThreshold]
  );

  const row = res.rows[0]!;
  return {
    orgId: row.org_id,
    currency: row.currency,
    fiscalYearStartMonth: row.fiscal_year_start_month,
    salesThreshold: row.sales_threshold,
    updatedAt: row.updated_at,
  };
}
