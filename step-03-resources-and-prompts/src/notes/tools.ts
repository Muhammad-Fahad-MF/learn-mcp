import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { errorMessage, toolError } from "../shared/errors";
import { resourcesChanged } from "../shared/notifications";
import type { Note } from "./model";
import { deleteNote, getNote, listNotes, putNote } from "./store";

/**
 * The notes tools: model-controlled.
 *
 * A tool's name, description, input schema, output schema and annotations are
 * prompts. They teach the model when to call the tool and what it will get
 * back, so they stay together with the handler they describe.
 */
export function registerNotesTools(server: McpServer): void {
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
      let notes;
      try {
        notes = await listNotes(limit ?? 20);
      } catch (error) {
        return toolError(
          `Failed to list notes: ${errorMessage(error)}. Try again, or contact support if it keeps failing.`
        );
      }
      const text =
        notes.length === 0
          ? "No notes found."
          : notes
              .map((note) => `- ${note.title} (id: ${note.id}, created_at: ${note.created_at})`)
              .join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { count: notes.length, notes },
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
      let note;
      try {
        note = await getNote(id);
      } catch (error) {
        return toolError(
          `Failed to read note ${id}: ${errorMessage(error)}. Try again, or contact support if it keeps failing.`
        );
      }
      if (!note) {
        return toolError(`Note ${id} not found. Use list_notes to find valid note ids.`);
      }
      return {
        content: [
          {
            type: "text",
            text: [
              `Note: ${note.title}`,
              `ID: ${note.id}`,
              `Created: ${note.created_at}`,
              `Updated: ${note.updated_at}`,
              `Body: ${note.body}`,
            ].join("\n"),
          },
        ],
        structuredContent: note,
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
        await putNote(note);
      } catch (error) {
        return toolError(
          `Failed to save note "${title}": ${errorMessage(error)}. Try again, or contact support if it keeps failing.`
        );
      }
      // The note is now readable at note://<id>, so tell listening clients the
      // resource list changed.
      resourcesChanged();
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
        existing = await getNote(id);
      } catch (error) {
        return toolError(
          `Failed to read note ${id}: ${errorMessage(error)}. Try again, or contact support if it keeps failing.`
        );
      }
      if (!existing) {
        return toolError(`Note ${id} not found. Use list_notes to find valid note ids.`);
      }
      try {
        await deleteNote(id);
      } catch (error) {
        return toolError(
          `Failed to delete note ${id}: ${errorMessage(error)}. Try again, or contact support if it keeps failing.`
        );
      }
      resourcesChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id },
      };
    }
  );
}
