import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { errorMessage, toolError } from "../shared/errors";
import { resourcesChanged } from "../shared/notifications";
import type { Note } from "./model";
import { deleteNote, getNote, listNotes, putNote } from "./store";
import type { TenantContext } from "../auth/tenant";
import { requireAdmin, TenantError } from "../auth/tenant";

/**
 * The notes tools: model-controlled.
 *
 * A tool's name, description, input schema, output schema and annotations are
 * prompts. They teach the model when to call the tool and what it will get
 * back, so they stay together with the handler they describe.
 *
 * Every tool scopes data to `tenant` (resolved from the verified token in
 * buildServer) — never from tool arguments.
 */

export function registerNotesTools(
  server: McpServer,
  tenant: TenantContext | null
): void {
  if (!tenant) {
    // No tenant: all tools refuse. This should not happen because requireMcpAuth
    // resolves the tenant before reaching the MCP handler, but we guard anyway.
    const refuse = (action: string) =>
      toolError(`${action} is not available without a signed-in company context.`);

    server.registerTool(
      "list_notes",
      { title: "List notes", description: "List saved notes.", inputSchema: z.object({}), annotations: { readOnlyHint: true } },
      () => refuse("list_notes")
    );
    server.registerTool(
      "create_note",
      { title: "Create note", description: "Create a new note.", inputSchema: z.object({}), annotations: { readOnlyHint: false } },
      () => refuse("create_note")
    );
    server.registerTool(
      "get_note",
      { title: "Get note", description: "Read a note by id.", inputSchema: z.object({}), annotations: { readOnlyHint: true } },
      () => refuse("get_note")
    );
    server.registerTool(
      "delete_note",
      { title: "Delete note", description: "Delete a note by id.", inputSchema: z.object({}), annotations: { readOnlyHint: false, destructiveHint: true } },
      () => refuse("delete_note")
    );
    server.registerTool(
      "list_company_members",
      { title: "List company members", description: "List company members (admin only).", inputSchema: z.object({}), annotations: { readOnlyHint: true } },
      () => refuse("list_company_members")
    );
    return;
  }

  // ---- list_notes ----
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List saved notes. Returns each note's id, title and created-at " +
        "timestamp (not the body). Use this to discover note ids before " +
        "calling get_note or delete_note. Does not return note bodies.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).default(20).describe("Maximum number of notes to return, 1-100 (default 20)."),
      }),
      outputSchema: z.object({
        count: z.number().int().describe("Number of notes returned."),
        notes: z.array(z.object({ id: z.string(), title: z.string(), created_at: z.string() })).describe("Array of saved notes (id, title, created-at only)."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ limit }) => {
      try {
        const notes = await listNotes(tenant, limit ?? 20);
        const text =
          notes.length === 0
            ? "No notes found."
            : notes
                .map((note) => `- ${note.title} (id: ${note.id}, created_at: ${note.created_at})`)
                .join("\n");
        return { content: [{ type: "text", text }], structuredContent: { count: notes.length, notes } };
      } catch (error) {
        return toolError(
          `Failed to list notes: ${errorMessage(error)}. Try again, or contact support if it keeps failing.`
        );
      }
    }
  );

  // ---- get_note ----
  server.registerTool(
    "get_note",
    {
      title: "Get note",
      description:
        "Return the full body of a single saved note by id. Use list_notes " +
        "first if you do not know the note's id. Returns title, body and " +
        "timestamps. Does not create or modify anything.",
      inputSchema: z.object({
        id: z.string().min(1).max(128).describe("The id of the note to retrieve."),
      }),
      outputSchema: z.object({ id: z.string(), title: z.string(), body: z.string(), created_at: z.string(), updated_at: z.string() }),
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      try {
        const note = await getNote(tenant, id);
        if (!note) {
          return toolError(`Note ${id} not found. Use list_notes to find valid note ids.`);
        }
        return {
          content: [{ type: "text", text: [`Note: ${note.title}`, `ID: ${note.id}`, `Created: ${note.created_at}`, `Updated: ${note.updated_at}`, `Body: ${note.body}`].join("\n") }],
          structuredContent: note,
        };
      } catch (error) {
        return toolError(`Failed to read note ${id}: ${errorMessage(error)}. Try again, or contact support if it keeps failing.`);
      }
    }
  );

  // ---- create_note ----
  server.registerTool(
    "create_note",
    {
      title: "Create note",
      description:
        "Create a new saved note with a title and body. Returns the new " +
        "note id and timestamps. Use this when the user wants to save a new " +
        "note. Does not delete or modify existing notes.",
      inputSchema: z.object({
        title: z.string().min(1).max(200).describe("Note title, 1-200 characters."),
        body: z.string().min(1).max(10_000).describe("Note body, 1-10,000 characters."),
      }),
      outputSchema: z.object({ id: z.string(), title: z.string(), body: z.string(), created_at: z.string(), updated_at: z.string() }),
      annotations: { readOnlyHint: false },
    },
    async ({ title, body }) => {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const note: Note = { id, title, body, created_at: now, updated_at: now };
      try {
        await putNote(tenant, note);
      } catch (error) {
        return toolError(
          `Failed to save note "${title}": ${errorMessage(error)}. Try again, or contact support if it keeps failing.`
        );
      }
      resourcesChanged();
      return {
        content: [{ type: "text", text: `Created note "${title}" (id: ${id}).` }],
        structuredContent: note,
      };
    }
  );

  // ---- delete_note ----
  server.registerTool(
    "delete_note",
    {
      title: "Delete note",
      description:
        "Permanently delete a saved note by id. Use list_notes first to " +
        "find the note's id. This cannot be undone. Does not return note " +
        "contents.",
      inputSchema: z.object({ id: z.string().min(1).max(128).describe("The id of the note to delete.") }),
      outputSchema: z.object({ id: z.string().describe("The id of the deleted note.") }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ id }) => {
      let existing;
      try {
        existing = await getNote(tenant, id);
      } catch (error) {
        return toolError(`Failed to read note ${id}: ${errorMessage(error)}. Try again, or contact support if it keeps failing.`);
      }
      if (!existing) {
        return toolError(`Note ${id} not found. Use list_notes to find valid note ids.`);
      }
      try {
        await deleteNote(tenant, id);
      } catch (error) {
        return toolError(`Failed to delete note ${id}: ${errorMessage(error)}. Try again, or contact support if it keeps failing.`);
      }
      resourcesChanged();
      return { content: [{ type: "text", text: `Deleted note ${id}.` }], structuredContent: { id } };
    }
  );

  // ---- list_company_members (admin only) ----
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
