/**
 * Shared error helpers.
 *
 * Tools never throw at the transport. A failed validation or database call becomes
 * a normal tool result with `isError: true` and a safe, recoverable message.
 *
 * Book lesson 19.10 ("Where the guarantee stops"):
 *   - Never include raw database row contents (`err.detail`), query parameters, or
 *     tenant IDs from other companies in tool errors or logs.
 *   - Return identical "not found" messages whether a record is missing or belongs
 *     to another company, so callers cannot probe foreign IDs.
 */

/** Recoverable validation error whose message is safe to return to the model/user. */
export class ToolValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolValidationError";
  }
}

/**
 * Safe "not found" error. Always use the same wording whether a row is missing
 * or belongs to another company.
 */
export class ResourceNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResourceNotFoundError";
  }
}

/** Turn an unknown thrown value into a readable message (for non-DB helpers). */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Convert an unknown database/tool error into a safe, recoverable message that
 * never leaks raw Postgres row details (`detail`, `hint`, constraint values).
 */
export function safeDbErrorMessage(error: unknown, fallbackAction: string): string {
  if (error instanceof ToolValidationError || error instanceof ResourceNotFoundError) {
    return error.message;
  }

  const pgCode =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";

  switch (pgCode) {
    case "23505":
      return `${fallbackAction} failed because a duplicate record already exists. Try again with a distinct value.`;
    case "23503":
      return `${fallbackAction} failed because a referenced record was not found in your company.`;
    case "23514":
      return `${fallbackAction} failed a data validation check. Verify the input values and try again.`;
    case "22P02":
    case "22007":
    case "22008":
      return `${fallbackAction} failed because one of the input values has an invalid format.`;
    case "42501":
      return `${fallbackAction} was denied by database security policy.`;
    case "08000":
    case "08003":
    case "08006":
    case "57P01":
      return `${fallbackAction} failed because the database connection was interrupted. Please try again.`;
    default:
      return `${fallbackAction} failed due to an unexpected database error. Try again, or contact support if it keeps failing.`;
  }
}

/**
 * Log only safe metadata (operation name and SQLSTATE code if present) —
 * never row values, query parameters, or raw Postgres `detail` strings.
 */
export function logSafeDbError(operation: string, error: unknown): void {
  const pgCode =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "unknown")
      : "none";
  const name = error instanceof Error ? error.name : "UnknownError";
  console.error(`[db] ${operation} failed (type=${name}, code=${pgCode})`);
}

/** A short, recoverable MCP tool error. */
export function toolError(message: string) {
  return { isError: true as const, content: [{ type: "text" as const, text: message }] };
}
