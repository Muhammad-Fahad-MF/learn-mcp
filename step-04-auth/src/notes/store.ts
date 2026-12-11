import { env } from "cloudflare:workers";
import { type Note, noteKey, NOTE_PREFIX } from "./model";
import type { TenantContext } from "../auth/tenant";

/**
 * Notes live in the Workers KV namespace bound as `NOTES`, keyed
 * `org:<orgId>:user:<userId>:note:<id>`. Keys are built only from the
 * verified tenant context — never from tool input — so one user can never
 * reach another user's notes by guessing an id.
 *
 * KV is shared across every Worker isolate and persists across deployments,
 * unlike in-memory state. `env` is imported from `cloudflare:workers`, so it
 * is the bindings for the current request even though the handler is created
 * once at module level.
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

/** KV prefix for a tenant: org:<orgId>:user:<userId>: */
function tenantPrefix(ctx: TenantContext): string {
  return `org:${ctx.orgId}:user:${ctx.userId}:`;
}

/** List up to `limit` notes for this tenant. */
export async function listNotes(ctx: TenantContext, limit = 50): Promise<NoteSummary[]> {
  const prefix = tenantPrefix(ctx) + NOTE_PREFIX;
  const list = await kv("list", () => notesKv().list({ prefix, limit }));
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

/** Return a full note for this tenant, or `null` if it does not exist. */
export async function getNote(ctx: TenantContext, id: string): Promise<Note | null> {
  return kv("get", () => notesKv().get<Note>(noteKey(ctx.orgId, ctx.userId, id), "json"));
}

/** Save a note for this tenant. The id is the key, so saving the same id overwrites it. */
export async function putNote(ctx: TenantContext, note: Omit<Note, "created_at" | "updated_at"> & Partial<Pick<Note, "created_at" | "updated_at">>): Promise<Note> {
  const now = new Date().toISOString();
  const record: Note = {
    ...note,
    created_at: note.created_at ?? now,
    updated_at: now,
  };
  await kv("put", () => notesKv().put(noteKey(ctx.orgId, ctx.userId, record.id), JSON.stringify(record)));
  return record;
}

/** Delete a note for this tenant by id. Deleting a missing key is a no-op in KV. */
export async function deleteNote(ctx: TenantContext, id: string): Promise<void> {
  await kv("delete", () => notesKv().delete(noteKey(ctx.orgId, ctx.userId, id)));
}
