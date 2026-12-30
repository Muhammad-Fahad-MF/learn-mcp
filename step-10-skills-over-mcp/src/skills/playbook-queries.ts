/**
 * Pure PostgreSQL queries and strict validation for `public.company_playbooks`.
 *
 * Kept free of `cloudflare:workers` imports so both the Worker runtime and
 * Node-based Postgres tests / setup scripts can import it directly.
 *
 * Security invariants:
 * - Every query explicitly filters on `org_id` AND runs inside a tenant-scoped
 *   transaction with forced RLS (`app.tenant_id`).
 * - Playbook fields are strictly bounded plain data (max 500 chars each, no
 *   control characters) and are rendered as quoted data inside a fixed skill
 *   template — never as instructions to the model.
 */

import type { Client } from "pg";
import { ToolValidationError } from "../shared/errors";

export const PLAYBOOK_FIELD_MAX_LENGTH = 500;

export const DEFAULT_COMPANY_PLAYBOOK = {
  salesTargets:
    "Not customized yet. Ask a company admin to set monthly revenue, order volume, and growth targets with update_company_playbook.",
  productTerms:
    "Not customized yet. Use product names and SKUs directly from Stockroom catalog tools.",
  signOffSteps:
    "Not customized yet. Standard review: share the monthly summary with the sales manager before sending externally.",
} as const;

export interface CompanyPlaybook {
  orgId: string;
  salesTargets: string;
  productTerms: string;
  signOffSteps: string;
  updatedAt: string | null;
}

export interface UpdateCompanyPlaybookInput {
  salesTargets?: string;
  productTerms?: string;
  signOffSteps?: string;
}

// Reject ASCII control chars other than newline (\n) and horizontal tab (\t).
const DISALLOWED_CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

function sanitizePlaybookField(fieldName: string, raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (normalized.length === 0) {
    throw new ToolValidationError(`${fieldName} cannot be empty when provided.`);
  }
  if (normalized.length > PLAYBOOK_FIELD_MAX_LENGTH) {
    throw new ToolValidationError(
      `${fieldName} must be at most ${PLAYBOOK_FIELD_MAX_LENGTH} characters (got ${normalized.length}).`
    );
  }
  if (DISALLOWED_CONTROL_CHARS.test(normalized)) {
    throw new ToolValidationError(
      `${fieldName} must be plain text without ASCII control characters.`
    );
  }
  return normalized;
}

export function validatePlaybookPatch(input: UpdateCompanyPlaybookInput): {
  salesTargets?: string;
  productTerms?: string;
  signOffSteps?: string;
} {
  const out: {
    salesTargets?: string;
    productTerms?: string;
    signOffSteps?: string;
  } = {};

  if (input.salesTargets !== undefined) {
    out.salesTargets = sanitizePlaybookField("salesTargets", input.salesTargets);
  }
  if (input.productTerms !== undefined) {
    out.productTerms = sanitizePlaybookField("productTerms", input.productTerms);
  }
  if (input.signOffSteps !== undefined) {
    out.signOffSteps = sanitizePlaybookField("signOffSteps", input.signOffSteps);
  }

  if (
    out.salesTargets === undefined &&
    out.productTerms === undefined &&
    out.signOffSteps === undefined
  ) {
    throw new ToolValidationError(
      "Provide at least one playbook field to update: salesTargets, productTerms, or signOffSteps."
    );
  }

  return out;
}

/**
 * Pure Postgres read (must run inside a tenant-scoped transaction).
 * Returns safe default text when the company has not customized its playbook yet.
 */
export async function readCompanyPlaybookFromDb(
  client: Client,
  orgId: string
): Promise<CompanyPlaybook> {
  const res = await client.query<{
    org_id: string;
    sales_targets: string;
    product_terms: string;
    sign_off_steps: string;
    updated_at: string;
  }>(
    `SELECT org_id,
            sales_targets,
            product_terms,
            sign_off_steps,
            updated_at::text AS updated_at
     FROM public.company_playbooks
     WHERE org_id = $1
     LIMIT 1`,
    [orgId]
  );

  const row = res.rows[0];
  if (!row) {
    return {
      orgId,
      salesTargets: DEFAULT_COMPANY_PLAYBOOK.salesTargets,
      productTerms: DEFAULT_COMPANY_PLAYBOOK.productTerms,
      signOffSteps: DEFAULT_COMPANY_PLAYBOOK.signOffSteps,
      updatedAt: null,
    };
  }

  return {
    orgId: row.org_id,
    salesTargets: row.sales_targets || DEFAULT_COMPANY_PLAYBOOK.salesTargets,
    productTerms: row.product_terms || DEFAULT_COMPANY_PLAYBOOK.productTerms,
    signOffSteps: row.sign_off_steps || DEFAULT_COMPANY_PLAYBOOK.signOffSteps,
    updatedAt: row.updated_at,
  };
}

/**
 * Pure Postgres upsert (must run inside a tenant-scoped transaction).
 */
export async function upsertCompanyPlaybookInDb(
  client: Client,
  orgId: string,
  input: UpdateCompanyPlaybookInput
): Promise<CompanyPlaybook> {
  const patch = validatePlaybookPatch(input);
  const current = await readCompanyPlaybookFromDb(client, orgId);

  const nextSalesTargets = patch.salesTargets ?? current.salesTargets;
  const nextProductTerms = patch.productTerms ?? current.productTerms;
  const nextSignOffSteps = patch.signOffSteps ?? current.signOffSteps;

  const res = await client.query<{
    org_id: string;
    sales_targets: string;
    product_terms: string;
    sign_off_steps: string;
    updated_at: string;
  }>(
    `INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id) DO UPDATE SET
       sales_targets = EXCLUDED.sales_targets,
       product_terms = EXCLUDED.product_terms,
       sign_off_steps = EXCLUDED.sign_off_steps,
       updated_at = now()
     RETURNING org_id,
               sales_targets,
               product_terms,
               sign_off_steps,
               updated_at::text AS updated_at`,
    [orgId, nextSalesTargets, nextProductTerms, nextSignOffSteps]
  );

  const row = res.rows[0]!;
  return {
    orgId: row.org_id,
    salesTargets: row.sales_targets,
    productTerms: row.product_terms,
    signOffSteps: row.sign_off_steps,
    updatedAt: row.updated_at,
  };
}
