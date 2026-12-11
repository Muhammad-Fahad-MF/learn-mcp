import { ResourceNotFoundError, ResourceTemplate, type McpServer } from "@modelcontextprotocol/server";
import { type Note, noteUri } from "./model";
import { getNote, listNotes } from "./store";
import type { TenantContext } from "../auth/tenant";

/**
 * Notes as resources: host- or user-controlled.
 *
 * A resource is fixed data at a stable address. Unlike a tool, the model does
 * not choose to read it: the host app or the person attaches it deliberately.
 *
 * `list` and `read` scope to the tenant resolved for this request — never a
 * global, never a tool-supplied org/user id. A note://<id> from another user's
 * company resolves to "not found" (no existence leak).
 */

export function registerNotesResources(server: McpServer, tenant: TenantContext | null): void {
  if (!tenant) {
    server.registerResource(
      "note",
      new ResourceTemplate("note://{id}", { list: undefined as any }),
      { title: "Note" },
      async () => {
        throw new ResourceNotFoundError("No signed-in company context.");
      }
    );
    return;
  }

  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const notes = await listNotes(tenant, 100);
        return {
          resources: notes.map((note) => ({
            uri: noteUri(note.id),
            name: note.title,
            title: note.title,
            description: `Saved note ${note.id}`,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    { title: "Note" },
    async (_uri: URL, variables: Record<string, string | string[]>) => {
      const id = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      if (!id) throw new ResourceNotFoundError("Note not found");
      const note = await getNote(tenant, id);
      if (!note) throw new ResourceNotFoundError(`Note ${id} not found`);
      return { contents: [{ uri: noteUri(id), mimeType: "text/plain", text: note.body }] };
    }
  );
}
