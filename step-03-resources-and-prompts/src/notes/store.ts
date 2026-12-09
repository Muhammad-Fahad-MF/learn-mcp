import { env } from "cloudflare:workers";
import { NOTE_PREFIX, noteKey, type Note } from "./model";

/**
 * Notes live in the Workers KV namespace bound as `NOTES`, keyed `note:<id>`.
 * KV is shared across every Worker isolate and persists across deployments,
 * unlike in-memory state.
 *
 * Why memory would fail once online: a remote Worker is stateless and can be
 * scaled to zero, evicted, or handled by a different isolate on each request.
 * A note created in one request's in-memory map would be invisible to the
 * next request (and lost on eviction), so notes would appear and disappear
 * unpredictably. KV is the durable, shared store for this.
 *
 * `env` is imported from `cloudflare:workers`, so it is the bindings for the
 * current request even though the handler is created once at module level.
 *
 * These functions hide KV from callers: tools ask for notes, not keys or JSON.
 * A KV failure throws a readable error; a missing note returns `null`, because
 * absence is normal and not an infrastructure failure.
 */

/** A note without its body, for list views. */
export interface NoteSummary {
  id: string;
  title: string;
  created_at: string;
}

function notesKv(): KVNamespace {
  return env.NOTES;
}

/** Wrap a KV operation so failures surface with a recoverable message. */
async function kv<T>(op: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`KV ${op} failed: ${message}. Try again, or contact support if it keeps failing.`);
  }
}

/** List up to `limit` notes. One unreadable note is skipped rather than
 *  failing the whole list. */
export async function listNotes(limit: number): Promise<NoteSummary[]> {
  const list = await kv("list", () => notesKv().list({ prefix: NOTE_PREFIX, limit }));
  const fetched = await Promise.all(
    list.keys.map(async (key: { name: string }) => {
      try {
        const note = await notesKv().get<Note>(key.name, "json");
        if (!note) return null;
        return { id: note.id, title: note.title, created_at: note.created_at };
      } catch {
        return null; // skip a single note that can't be read
      }
    })
  );
  return fetched.filter((note): note is NoteSummary => note !== null);
}

/** Return a full note, or `null` if it does not exist. */
export async function getNote(id: string): Promise<Note | null> {
  return kv("get", () => notesKv().get<Note>(noteKey(id), "json"));
}

/** Save a note. The id is the key, so saving the same id overwrites it. */
export async function putNote(note: Note): Promise<void> {
  await kv("put", () => notesKv().put(noteKey(note.id), JSON.stringify(note)));
}

/** Delete a note by id. Deleting a missing key is a no-op in KV. */
export async function deleteNote(id: string): Promise<void> {
  await kv("delete", () => notesKv().delete(noteKey(id)));
}
