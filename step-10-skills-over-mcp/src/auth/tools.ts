import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createAuth, type Env } from "./index";
import {
  formatCompanySettingsAsText,
  getCompanySettings,
  updateCompanySettings,
} from "../company/settings";
import { errorMessage, logSafeDbError, safeDbErrorMessage, toolError } from "../shared/errors";
import { requireAdmin, TenantError, type TenantContext } from "../tenant/index";

/**
 * Company, settings, and membership tools.
 *
 * Security invariants:
 * - Every tool closes over the per-request verified `TenantContext` (`orgId`, `userId`, `role`).
 * - NO tool accepts `org_id`, `orgId`, `user_id`, or `userId` as input.
 * - There is NO `switch_company` tool: a token speaks for one company for its whole life.
 * - Admin-only tools (`list_company_members`, `update_company_settings`, `invite_member`,
 *   `remove_member`) check `requireAdmin(tenant)` on EVERY call and return a clear 403 error
 *   for members (including recently demoted admins).
 * - Because Better Auth's organization endpoints require a browser session cookie rather than
 *   an OAuth Bearer token, `invite_member` and `remove_member` write through Better Auth's
 *   database adapter inside the verified tenant context, after checking the admin role.
 */
export function registerCompanyTools(
  server: McpServer,
  tenant: TenantContext | null
): void {
  const workerEnv = env as unknown as Env;

  if (!tenant) {
    const unauthMsg =
      "Company tools require a signed-in company context. Sign in through OAuth first.";

    server.registerTool(
      "list_my_companies",
      {
        title: "List my companies",
        description:
          "List every company you belong to and show which one this connection is bound to. Requires sign-in.",
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      () => toolError(unauthMsg)
    );

    server.registerTool(
      "list_company_members",
      {
        title: "List company members (admin)",
        description: "List all members of your company (admin only). Requires sign-in.",
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      () => toolError(unauthMsg)
    );

    server.registerTool(
      "get_company_settings",
      {
        title: "Get company settings",
        description:
          "Read your company's currency, fiscal year start month, and sales threshold. Requires sign-in.",
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      () => toolError(unauthMsg)
    );

    server.registerTool(
      "update_company_settings",
      {
        title: "Update company settings (admin)",
        description:
          "Update your company's currency, fiscal year start month, or sales threshold (admin only). Requires sign-in.",
        inputSchema: z.object({
          currency: z.string().trim().regex(/^[A-Za-z]{3}$/).optional(),
          fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
          salesThreshold: z.number().min(0).max(1_000_000_000).optional(),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      () => toolError(unauthMsg)
    );

    server.registerTool(
      "invite_member",
      {
        title: "Invite a company member (admin)",
        description:
          "Create an invitation link for a colleague to join your company (admin only). Requires sign-in.",
        inputSchema: z.object({
          email: z.string().trim().email().max(254),
          role: z.enum(["member", "admin"]).optional(),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      () => toolError(unauthMsg)
    );

    server.registerTool(
      "remove_member",
      {
        title: "Remove a company member (admin)",
        description:
          "Remove a member from your company by email so they lose access on their next call (admin only). Requires sign-in.",
        inputSchema: z.object({
          email: z.string().trim().email().max(254),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      () => toolError(unauthMsg)
    );

    return;
  }

  // 1. list_my_companies (member or admin)
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List all companies that you belong to, your role in each, and which company your current " +
        "OAuth token is bound to. A token speaks for one company for its entire life: there is no " +
        "switch-company tool, so to work in another company, reconnect this MCP server and choose " +
        "the other company during sign-in. Read-only.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        currentOrgId: z.string(),
        companies: z.array(
          z.object({
            orgId: z.string(),
            name: z.string(),
            slug: z.string().optional(),
            role: z.string(),
            isCurrent: z.boolean(),
          })
        ),
        switchInstructions: z.string(),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const result = await workerEnv.DB.prepare(
          `SELECT m."organizationId" AS orgId,
                  m."role" AS role,
                  o."name" AS name,
                  o."slug" AS slug
           FROM "member" m
           JOIN "organization" o ON o."id" = m."organizationId"
           WHERE m."userId" = ?
           ORDER BY o."name" ASC`
        )
          .bind(tenant.userId)
          .all<{ orgId: string; role: string; name: string; slug: string | null }>();

        const companies = (result.results ?? []).map((row) => ({
          orgId: row.orgId,
          name: row.name,
          ...(row.slug ? { slug: row.slug } : {}),
          role: row.role,
          isCurrent: row.orgId === tenant.orgId,
        }));

        const switchInstructions =
          "Each OAuth token is bound to one company for its whole life. To work in another company, " +
          "disconnect and reconnect this MCP server in Claude or ChatGPT and pick the other company when prompted.";

        const lines = [
          `You belong to ${companies.length} compan${companies.length === 1 ? "y" : "ies"}:`,
          ...companies.map(
            (c) =>
              `- ${c.name} (role: ${c.role})${c.isCurrent ? " [CURRENT CONNECTION]" : ""}`
          ),
          "",
          switchInstructions,
        ];

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            currentOrgId: tenant.orgId,
            companies,
            switchInstructions,
          },
        };
      } catch (error) {
        return toolError(
          `Failed to list your companies: ${errorMessage(error)}. Try again, or contact support if it keeps failing.`
        );
      }
    }
  );

  // 2. list_company_members (admin only)
  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admin)",
      description:
        "List all members of your current company: user id, name, email, role, and status. " +
        "Admin role required — checked on every call. Returns no secret data. Read-only.",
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
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        requireAdmin(tenant);
      } catch (err) {
        if (err instanceof TenantError) {
          return toolError(`403 Forbidden: ${err.message} to list company members.`);
        }
        return toolError("403 Forbidden: Admin role required to list company members.");
      }

      try {
        const result = await workerEnv.DB.prepare(
          'SELECT m."userId", m."role", u."name", u."email" FROM "member" m LEFT JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ? ORDER BY u."email" ASC'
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
                  const identity =
                    m.name && m.email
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

  // 3. get_company_settings (member or admin)
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read your company's reporting currency, fiscal year start month (1-12), and high-value " +
        "sales threshold. Stored in Postgres with row-level security and cached in Workers KV " +
        "under a company-scoped key. Read-only.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        orgId: z.string(),
        currency: z.string(),
        fiscalYearStartMonth: z.number().int(),
        salesThreshold: z.string(),
        updatedAt: z.string().nullable(),
        source: z.enum(["cache", "database"]),
        cacheKey: z.string(),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const settings = await getCompanySettings(tenant, workerEnv.SETTINGS_KV);
        return {
          content: [{ type: "text", text: formatCompanySettingsAsText(settings) }],
          structuredContent: settings as unknown as Record<string, unknown>,
        };
      } catch (error) {
        logSafeDbError("get_company_settings", error);
        return toolError(safeDbErrorMessage(error, "Reading company settings"));
      }
    }
  );

  // 4. update_company_settings (admin only)
  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings (admin)",
      description:
        "Update your company's reporting currency (3-letter ISO code like USD, EUR, GBP, PKR), " +
        "fiscal year start month (1-12), or high-value sales threshold. Admin role required — " +
        "checked on every call. Updates Postgres under row-level security and clears the company's KV cache.",
      inputSchema: z.object({
        currency: z
          .string()
          .trim()
          .regex(/^[A-Za-z]{3}$/, "Use a 3-letter ISO 4217 currency code (e.g. USD, EUR, GBP).")
          .optional()
          .describe("3-letter ISO currency code (e.g. USD, EUR, GBP, PKR)."),
        fiscalYearStartMonth: z
          .number()
          .int()
          .min(1)
          .max(12)
          .optional()
          .describe("Month number (1 = January through 12 = December) when the fiscal year starts."),
        salesThreshold: z
          .number()
          .min(0)
          .max(1_000_000_000)
          .optional()
          .describe("Non-negative threshold amount for flagging high-value orders."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        currency: z.string(),
        fiscalYearStartMonth: z.number().int(),
        salesThreshold: z.string(),
        updatedAt: z.string().nullable(),
        source: z.enum(["cache", "database"]),
        cacheKey: z.string(),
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
          return toolError(`403 Forbidden: ${err.message} to update company settings.`);
        }
        return toolError("403 Forbidden: Admin role required to update company settings.");
      }

      try {
        const updated = await updateCompanySettings(tenant, workerEnv.SETTINGS_KV, args);
        return {
          content: [
            {
              type: "text",
              text: formatCompanySettingsAsText(
                updated,
                "Updated Company Settings (KV cache cleared)"
              ),
            },
          ],
          structuredContent: updated as unknown as Record<string, unknown>,
        };
      } catch (error) {
        logSafeDbError("update_company_settings", error);
        return toolError(safeDbErrorMessage(error, "Updating company settings"));
      }
    }
  );

  // 5. invite_member (admin only)
  server.registerTool(
    "invite_member",
    {
      title: "Invite a company member (admin)",
      description:
        "Create a 7-day invitation link for a colleague to join your current company as a member " +
        "or admin. Admin role required — checked on every call. Because this server sends no email, " +
        "share the returned /accept-invitation link directly; the invitee must sign in with a " +
        "verified email address matching the invitation to accept.",
      inputSchema: z.object({
        email: z
          .string()
          .trim()
          .email()
          .max(254)
          .describe("Email address of the person to invite."),
        role: z
          .enum(["member", "admin"])
          .optional()
          .describe("Role to assign upon acceptance: member (default) or admin."),
      }),
      outputSchema: z.object({
        invitationId: z.string(),
        email: z.string(),
        role: z.enum(["member", "admin"]),
        status: z.string(),
        expiresAt: z.string(),
        acceptUrl: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      try {
        requireAdmin(tenant);
      } catch (err) {
        if (err instanceof TenantError) {
          return toolError(`403 Forbidden: ${err.message} to invite company members.`);
        }
        return toolError("403 Forbidden: Admin role required to invite company members.");
      }

      const normalizedEmail = email.trim().toLowerCase();
      const assignedRole: "member" | "admin" = role === "admin" ? "admin" : "member";

      try {
        const auth = createAuth(workerEnv);
        const authCtx = await auth.$context;
        const adapter = authCtx.adapter as unknown as {
          findOne: (q: {
            model: string;
            where: Array<{ field: string; value: string }>;
          }) => Promise<Record<string, unknown> | null>;
          create: (q: {
            model: string;
            data: Record<string, unknown>;
            forceAllowId?: boolean;
          }) => Promise<Record<string, unknown>>;
        };

        // Check if this email already belongs to an active member of this company.
        const existingUser = await adapter.findOne({
          model: "user",
          where: [{ field: "email", value: normalizedEmail }],
        });
        if (existingUser && typeof existingUser.id === "string") {
          const existingMember = await adapter.findOne({
            model: "member",
            where: [
              { field: "organizationId", value: tenant.orgId },
              { field: "userId", value: existingUser.id },
            ],
          });
          if (existingMember) {
            return toolError(
              `${normalizedEmail} is already a member of your company (role: ${String(existingMember.role ?? "member")}).`
            );
          }
        }

        const now = new Date();
        const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
        const invitationId = crypto.randomUUID();

        await adapter.create({
          model: "invitation",
          data: {
            id: invitationId,
            organizationId: tenant.orgId,
            email: normalizedEmail,
            role: assignedRole,
            status: "pending",
            expiresAt,
            createdAt: now,
            inviterId: tenant.userId,
          },
          forceAllowId: true,
        });

        const acceptUrl = new URL(
          `/accept-invitation?code=${encodeURIComponent(invitationId)}`,
          workerEnv.BETTER_AUTH_URL
        ).href;

        const text = [
          `Created invitation for ${normalizedEmail} as ${assignedRole}.`,
          `- Invitation ID: ${invitationId}`,
          `- Expires: ${expiresAt.toISOString()}`,
          `- Accept link: ${acceptUrl}`,
          "",
          "Note: This server sends no email. Share the accept link with your colleague. " +
            "They must sign in with a verified email matching this address to accept.",
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            invitationId,
            email: normalizedEmail,
            role: assignedRole,
            status: "pending",
            expiresAt: expiresAt.toISOString(),
            acceptUrl,
          },
        };
      } catch (error) {
        return toolError(
          `Failed to create invitation: ${errorMessage(error)}. Try again, or contact support if it keeps failing.`
        );
      }
    }
  );

  // 6. remove_member (admin only — identifies target by email, never accepts userId or orgId)
  server.registerTool(
    "remove_member",
    {
      title: "Remove a company member (admin)",
      description:
        "Remove a member from your current company by their email address. Admin role required — " +
        "checked on every call. Removal takes effect immediately on the member's very next request, " +
        "even if their OAuth access token has not expired yet. Cannot remove yourself or the last admin.",
      inputSchema: z.object({
        email: z
          .string()
          .trim()
          .email()
          .max(254)
          .describe("Email address of the member to remove from your company."),
      }),
      outputSchema: z.object({
        removedEmail: z.string(),
        previousRole: z.string(),
        removed: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email }) => {
      try {
        requireAdmin(tenant);
      } catch (err) {
        if (err instanceof TenantError) {
          return toolError(`403 Forbidden: ${err.message} to remove company members.`);
        }
        return toolError("403 Forbidden: Admin role required to remove company members.");
      }

      const normalizedEmail = email.trim().toLowerCase();

      try {
        const auth = createAuth(workerEnv);
        const authCtx = await auth.$context;
        const adapter = authCtx.adapter as unknown as {
          findOne: (q: {
            model: string;
            where: Array<{ field: string; value: string }>;
          }) => Promise<Record<string, unknown> | null>;
          findMany: (q: {
            model: string;
            where: Array<{ field: string; value: string }>;
          }) => Promise<Array<Record<string, unknown>>>;
          delete: (q: {
            model: string;
            where: Array<{ field: string; value: string }>;
          }) => Promise<unknown>;
        };

        const targetUser = await adapter.findOne({
          model: "user",
          where: [{ field: "email", value: normalizedEmail }],
        });
        if (!targetUser || typeof targetUser.id !== "string") {
          // Identical error whether email does not exist or belongs to another company.
          return toolError("Member not found in your company.");
        }

        const membership = await adapter.findOne({
          model: "member",
          where: [
            { field: "organizationId", value: tenant.orgId },
            { field: "userId", value: targetUser.id },
          ],
        });
        if (!membership || typeof membership.id !== "string") {
          return toolError("Member not found in your company.");
        }

        if (targetUser.id === tenant.userId) {
          return toolError(
            "You cannot remove yourself from the company. Ask another company admin to remove your account."
          );
        }

        const previousRole = String(membership.role ?? "member");
        if (previousRole === "admin") {
          const allMembers = await adapter.findMany({
            model: "member",
            where: [{ field: "organizationId", value: tenant.orgId }],
          });
          const adminCount = allMembers.filter((m) => m.role === "admin").length;
          if (adminCount <= 1) {
            return toolError(
              "Cannot remove the last admin of the company. Promote another member to admin first."
            );
          }
        }

        // Remove membership strictly scoped by its row ID (already verified against tenant.orgId).
        await adapter.delete({
          model: "member",
          where: [{ field: "id", value: membership.id }],
        });

        // Clear activeOrganizationId on any browser session pointing at this company.
        await workerEnv.DB.prepare(
          'UPDATE "session" SET "activeOrganizationId" = NULL WHERE "userId" = ? AND "activeOrganizationId" = ?'
        )
          .bind(targetUser.id, tenant.orgId)
          .run();

        const text =
          `Removed ${normalizedEmail} (previous role: ${previousRole}) from your company. ` +
          "Their access is revoked immediately on their next request.";

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            removedEmail: normalizedEmail,
            previousRole,
            removed: true,
          },
        };
      } catch (error) {
        return toolError(
          `Failed to remove member: ${errorMessage(error)}. Try again, or contact support if it keeps failing.`
        );
      }
    }
  );
}
