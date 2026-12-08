import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { z } from "zod";

interface Note {
  id: string;
  title: string;
  body: string;
  created_at: string;
  updated_at: string;
}

/**
 * Notes are stored in the Workers KV namespace bound as `NOTES`, keyed
 * `note:<id>`. KV is shared across every Worker isolate and persists across
 * deployments, unlike in-memory state.
 *
 * Why memory would fail once online: a remote Worker is stateless and can be
 * scaled to zero, evicted, or handled by a different isolate on each request.
 * A note created in one request's in-memory map would be invisible to the
 * next request (and lost on eviction), so notes would appear and disappear
 * unpredictably. KV is the durable, shared store for this.
 *
 * The SDK's WebStandardStreamableHTTPServerTransport is used directly
 * (instead of agents' createMcpHandler) so that `env.NOTES` is available in
 * the fetch handler and can be closed over by each tool handler.
 *
 * Each tool returns `structuredContent` (typed, machine-readable) alongside a
 * short `content` text summary (human-readable fallback). Clients that don't
 * read `structuredContent` still get the text.
 *
 * Every KV call is wrapped in try/catch. A KV failure (network, timeout,
 * quota) returns an MCP tool error (`isError: true`) with a clear, recoverable
 * message instead of throwing and crashing the transport. Invalid input is
 * rejected before the handler runs by the Zod input schema.
 */

/** Wrap a KV operation so failures surface as recoverable MCP tool errors. */
async function kv<T>(op: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`KV ${op} failed: ${message}. Try again, or contact support if it keeps failing.`);
  }
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") {
      return new Response("Not Found", { status: 404 });
    }

    const server = new McpServer({ name: "learn-mcp-step-02-imperial-king42", version: "0.1.0" });
    const store = env.NOTES;

    server.registerTool(
      "list_notes",
      {
        title: "List notes",
        description:
          "List saved notes. Returns each note's id, title and created-at " +
          "timestamp (not the body). Use this to discover note ids before " +
          "calling get_note or delete_note. Does not return note bodies.",
        inputSchema: z.object({
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .default(20)
            .optional()
            .describe("Maximum number of notes to return, 1-100 (default 20)."),
        }),
        outputSchema: z.object({
          count: z.number().int().describe("Number of notes returned."),
          notes: z
            .array(
              z.object({
                id: z.string(),
                title: z.string(),
                created_at: z.string(),
              })
            )
            .describe("Array of saved notes (id, title, created-at only)."),
        }),
        annotations: { readOnlyHint: true },
      },
      async ({ limit }) => {
        const n = limit ?? 20;
        let list;
        try {
          list = await kv("list", () => store.list({ prefix: "note:", limit: n }));
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Failed to list notes: ${error instanceof Error ? error.message : String(error)}. Try again, or contact support if it keeps failing.`,
              },
            ],
          };
        }
        const fetched = await Promise.all(
          list.keys.map(async (key: { name: string }) => {
            let value;
            try {
              value = await kv("get", () => store.get<Note>(key.name, "json"));
            } catch (error) {
              return null; // skip a single note that can't be read
            }
            if (!value) return null;
            return { id: value.id, title: value.title, created_at: value.created_at };
          })
        );
        const results = fetched.filter((x): x is NonNullable<typeof x> => x !== null);
        const text =
          results.length === 0
            ? "No notes found."
            : results
                .map(
                  (note) =>
                    `- ${note.title} (id: ${note.id}, created_at: ${note.created_at})`
                )
                .join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: { count: results.length, notes: results },
        };
      }
    );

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
        outputSchema: z.object({
          id: z.string(),
          title: z.string(),
          body: z.string(),
          created_at: z.string(),
          updated_at: z.string(),
        }),
        annotations: { readOnlyHint: true },
      },
      async ({ id }) => {
        let value;
        try {
          value = await kv("get", () => store.get<Note>(`note:${id}`, "json"));
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Failed to read note ${id}: ${error instanceof Error ? error.message : String(error)}. Try again, or contact support if it keeps failing.`,
              },
            ],
          };
        }
        if (!value) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Note ${id} not found. Use list_notes to find valid note ids.`,
              },
            ],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: [
                `Note: ${value.title}`,
                `ID: ${value.id}`,
                `Created: ${value.created_at}`,
                `Updated: ${value.updated_at}`,
                `Body: ${value.body}`,
              ].join("\n"),
            },
          ],
          structuredContent: value,
        };
      }
    );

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
        outputSchema: z.object({
          id: z.string(),
          title: z.string(),
          body: z.string(),
          created_at: z.string(),
          updated_at: z.string(),
        }),
        annotations: { readOnlyHint: false },
      },
      async ({ title, body }) => {
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const note: Note = { id, title, body, created_at: now, updated_at: now };
        try {
          await kv("put", () => store.put(`note:${id}`, JSON.stringify(note)));
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Failed to save note "${title}": ${error instanceof Error ? error.message : String(error)}. Try again, or contact support if it keeps failing.`,
              },
            ],
          };
        }
        return {
          content: [{ type: "text", text: `Created note "${title}" (id: ${id}).` }],
          structuredContent: note,
        };
      }
    );

    server.registerTool(
      "delete_note",
      {
        title: "Delete note",
        description:
          "Permanently delete a saved note by id. Use list_notes first to " +
          "find the note's id. This cannot be undone. Does not return note " +
          "contents.",
        inputSchema: z.object({
          id: z.string().min(1).max(128).describe("The id of the note to delete."),
        }),
        outputSchema: z.object({
          id: z.string().describe("The id of the deleted note."),
        }),
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      async ({ id }) => {
        let existing;
        try {
          existing = await kv("get", () => store.get(`note:${id}`, "json"));
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Failed to read note ${id}: ${error instanceof Error ? error.message : String(error)}. Try again, or contact support if it keeps failing.`,
              },
            ],
          };
        }
        if (!existing) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Note ${id} not found. Use list_notes to find valid note ids.`,
              },
            ],
          };
        }
        try {
          await kv("delete", () => store.delete(`note:${id}`));
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Failed to delete note ${id}: ${error instanceof Error ? error.message : String(error)}. Try again, or contact support if it keeps failing.`,
              },
            ],
          };
        }
        return {
          content: [{ type: "text", text: `Deleted note ${id}.` }],
          structuredContent: { id },
        };
      }
    );

    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    return transport.handleRequest(request);
  }
};
