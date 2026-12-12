import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { errorMessage, toolError } from "../shared/errors";
import { requireAdmin, TenantError, type TenantContext } from "./tenant";

/**
 * Company/membership tools backed by Cloudflare D1.
 *
 * Scoped to `tenant.orgId` (resolved from the verified access token + D1 lookup)
 * and guarded by `requireAdmin(tenant)` on every call.
 */
export function registerCompanyTools(
  server: McpServer,
  tenant: TenantContext | null
): void {
  if (!tenant) {
    server.registerTool(
      "list_company_members",
      {
        title: "List company members",
        description: "List company members (admin only).",
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true },
      },
      () => toolError("list_company_members is not available without a signed-in company context.")
    );
    return;
  }

  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admin)",
      description:
        "List all members of your company: user id, role and status. " +
        "Admin role required — checked on every call. Returns no secret data.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z
          .array(
            z.object({
              userId: z.string(),
              name: z.string().optional(),
              email: z.string().optional(),
              role: z.string(),
              status: z.string(),
            })
          )
          .describe("Members of the caller's company."),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      // Role check on EVERY call — hiding a tool from the list does not stop a call.
      try {
        requireAdmin(tenant);
      } catch (err) {
        if (err instanceof TenantError) {
          return toolError(`403 Forbidden: ${err.message} to list company members.`);
        }
        return toolError("403 Forbidden: Admin role required to list company members.");
      }

      try {
        const result = await env.DB.prepare(
          'SELECT m."userId", m."role", u."name", u."email" FROM "member" m LEFT JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ?'
        )
          .bind(tenant.orgId)
          .all<{ userId: string; role: string; name: string | null; email: string | null }>();
        const members = (result.results ?? []).map((m) => ({
          userId: m.userId,
          ...(m.name ? { name: m.name } : {}),
          ...(m.email ? { email: m.email } : {}),
          role: m.role,
          status: "active",
        }));
        const text =
          members.length === 0
            ? "0 members in your company."
            : `${members.length} member${members.length === 1 ? "" : "s"} in your company:\n` +
              members
                .map((m) => {
                  const identity = m.name && m.email
                    ? `${m.name} <${m.email}>`
                    : m.email ?? m.name ?? m.userId;
                  return `- ${identity} (userId: ${m.userId}, role: ${m.role}, status: ${m.status})`;
                })
                .join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: { members },
        };
      } catch (error) {
        return toolError(
          `Failed to list company members: ${errorMessage(error)}. Try again, or contact support if it keeps failing.`
        );
      }
    }
  );
}
