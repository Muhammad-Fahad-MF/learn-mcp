/**
 * Shared error helpers.
 *
 * Tools never throw at the transport. A failed database or storage call becomes a normal tool
 * result with `isError: true` and a message the model can act on ("try again,
 * or contact support"), which keeps the connection alive and lets the model
 * recover or tell the user what happened.
 */

/** Turn an unknown thrown value into a readable message. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A short, recoverable MCP tool error. */
export function toolError(message: string) {
  return { isError: true as const, content: [{ type: "text" as const, text: message }] };
}
