/**
 * The notes domain: the one record shape and the two key/URI conventions used
 * everywhere. Keeping them here means the store, the tools, the resource and
 * the prompt can never disagree about how a note is addressed.
 */

/** A saved note as stored in KV. */
export interface Note {
  id: string;
  title: string;
  body: string;
  created_at: string;
  updated_at: string;
}

/** KV keys are namespaced, so one namespace can later hold other kinds of
 *  data beside notes. */
export const NOTE_PREFIX = "note:";

/** Notes are also exposed as resources at note://{id}. */
export const NOTE_SCHEME = "note://";

/** The KV key for a note id. */
export function noteKey(id: string): string {
  return `${NOTE_PREFIX}${id}`;
}

/** The resource URI for a note id. */
export function noteUri(id: string): string {
  return `${NOTE_SCHEME}${id}`;
}
