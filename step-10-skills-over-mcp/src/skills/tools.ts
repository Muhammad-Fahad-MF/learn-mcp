/**
 * Admin-only MCP tool for editing the signed-in company's sales playbook data
 * (`salesTargets`, `productTerms`, `signOffSteps`).
 *
 * Security invariants:
 * - Closes over the verified per-request `TenantContext`; never accepts `orgId` or `userId`.
 * - Enforces `requireAdmin(tenant)` on every call (returns 403 Forbidden for plain members
 *   and for recently demoted admins on their very next call).
 * - Tight length limits (1..500 chars per field) and plain-text validation prevent bloat
 *   and control-character injection.
 * - Writes through `forTenant` (forced RLS) and clears `org:<orgId>:playbook` in KV so
 *   the company's `company-playbook` skill digest changes immediately.
 */

import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Env } from "../auth/index";
import { logSafeDbError, safeDbErrorMessage, toolError } from "../shared/errors";
import { requireAdmin, TenantError, type TenantContext } from "../tenant/index";
import { companyPlaybookUri } from "./extension";
import {
  formatCompanyPlaybookAsText,
  PLAYBOOK_FIELD_MAX_LENGTH,
  updateCompanyPlaybook,
} from "./playbook";

const PlaybookFieldSchema = z
  .string()
  .trim()
  .min(1, "Field cannot be empty when provided.")
  .max(
    PLAYBOOK_FIELD_MAX_LENGTH,
    `Must be at most ${PLAYBOOK_FIELD_MAX_LENGTH} characters of plain text.`
  );

const UpdatePlaybookInputSchema = z.object({
  salesTargets: PlaybookFieldSchema.optional().describe(
    "Plain-text sales targets for your company (e.g. monthly revenue goal, margin target; 1-500 chars)."
  ),
  productTerms: PlaybookFieldSchema.optional().describe(
    "Plain-text product terminology or naming conventions used by your company (1-500 chars)."
  ),
  signOffSteps: PlaybookFieldSchema.optional().describe(
    "Plain-text review and approval sign-off steps required before sharing reports (1-500 chars)."
  ),
});

export function registerPlaybookTools(
  server: McpServer,
  tenant: TenantContext | null
): void {
  const workerEnv = env as unknown as Env;

  if (!tenant) {
    server.registerTool(
      "update_company_playbook",
      {
        title: "Update company sales playbook (admin)",
        description:
          "Update your company's sales targets, product terms, or sign-off steps (1-500 chars each, plain text). Admin role required. Requires sign-in.",
        inputSchema: UpdatePlaybookInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      () =>
        toolError(
          "Company playbook tools require a signed-in company context. Sign in through OAuth first."
        )
    );
    return;
  }

  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company sales playbook (admin)",
      description:
        "Update your company's sales playbook data: salesTargets, productTerms, and/or signOffSteps " +
        `(plain text, 1-${PLAYBOOK_FIELD_MAX_LENGTH} characters each; provide at least one field). ` +
        "Admin role required — checked on every call. Stored as plain data in Postgres under row-level " +
        "security and rendered as quoted data inside your company's private `company-playbook` skill " +
        "(updating changes the skill's SHA-256 digest so clients prompt users to re-approve it).",
      inputSchema: UpdatePlaybookInputSchema,
      outputSchema: z.object({
        orgId: z.string(),
        salesTargets: z.string(),
        productTerms: z.string(),
        signOffSteps: z.string(),
        updatedAt: z.string().nullable(),
        source: z.enum(["cache", "database"]),
        cacheKey: z.string(),
        skillUri: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        requireAdmin(tenant);
      } catch (err) {
        if (err instanceof TenantError) {
          return toolError(`403 Forbidden: ${err.message} to update the company playbook.`);
        }
        return toolError("403 Forbidden: Admin role required to update the company playbook.");
      }

      try {
        const updated = await updateCompanyPlaybook(tenant, workerEnv.SETTINGS_KV, args);
        const skillUri = companyPlaybookUri(tenant.orgId);
        const text = [
          formatCompanyPlaybookAsText(updated, "Updated Company Playbook (KV cache cleared)"),
          `- Skill URI: ${skillUri}`,
          "- Note: The company-playbook skill's SHA-256 digest has updated; MCP clients will ask users to review and re-approve it before reloading.",
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            ...updated,
            skillUri,
          } as unknown as Record<string, unknown>,
        };
      } catch (error) {
        logSafeDbError("update_company_playbook", error);
        return toolError(safeDbErrorMessage(error, "Updating the company playbook"));
      }
    }
  );
}
