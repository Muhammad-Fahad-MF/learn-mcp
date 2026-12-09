import {
  ResourceNotFoundError,
  ResourceTemplate,
  type McpServer,
} from "@modelcontextprotocol/server";
import { errorMessage } from "../shared/errors";
import { NOTE_SCHEME, noteUri } from "./model";
import { getNote, listNotes } from "./store";

/**
 * Notes as resources: host- or user-controlled.
 *
 * A resource is fixed data at a stable address. Unlike a tool, the model does
 * not choose to read it: the host app or the person attaches it deliberately.
 */
export function registerNotesResources(server: McpServer): void {
  server.registerResource(
    "note",
    new ResourceTemplate(`${NOTE_SCHEME}{id}`, {
      // resources/list asks this callback for every note that currently exists.
      list: async () => {
        const notes = await listNotes(100);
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
    {
      title: "Saved note",
      description:
        "The full text of a saved note, addressed as note://{id}. The host " +
        "app or the user decides when to attach it; the model does not read " +
        "resources on its own.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const id = String(variables.id);
      let note;
      try {
        note = await getNote(id);
      } catch (error) {
        throw new ResourceNotFoundError(
          uri.href,
          `Note ${id} could not be read right now: ${errorMessage(error)}. Try again, or contact support if it keeps failing.`
        );
      }
      if (!note) {
        throw new ResourceNotFoundError(uri.href, `Note ${id} not found.`);
      }
      return {
        contents: [{ uri: uri.href, mimeType: "text/plain", text: note.body }],
      };
    }
  );
}
