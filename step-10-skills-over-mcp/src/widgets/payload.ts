/**
 * Payload budgeting helper for MCP Apps tools (see `.claude/skills/build-mcp-app/references/payload-budgeting.md`).
 *
 * Hosts cap tool-result payloads (e.g. ~150 KB in claude.ai and Claude Desktop).
 * Exceeding the cap causes the host to replace the payload with a file pointer,
 * breaking widgets that expect structured JSON. We stay safely below 130 KB by
 * measuring serialized UTF-8 byte length and trimming list rows with an explicit
 * `{ truncated, omittedCount }` marker if a response ever approaches the limit.
 */

export const MAX_WIDGET_PAYLOAD_BYTES = 130_000;

const encoder = new TextEncoder();

export function utf8ByteLength(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

export interface BudgetedResult<T> {
  payload: T & { truncated?: boolean; omittedCount?: number };
  byteLength: number;
  truncated: boolean;
  omittedCount: number;
}

export function applyPayloadBudget<
  T extends Record<string, unknown>,
  K extends keyof T,
>(
  payload: T,
  rowsKey: K,
  maxBytes: number = MAX_WIDGET_PAYLOAD_BYTES
): BudgetedResult<T> {
  const initialBytes = utf8ByteLength(payload);
  if (initialBytes <= maxBytes) {
    return {
      payload: { ...payload },
      byteLength: initialBytes,
      truncated: false,
      omittedCount: 0,
    };
  }

  const rawRows = payload[rowsKey];
  if (!Array.isArray(rawRows) || rawRows.length === 0) {
    return {
      payload: { ...payload, truncated: true, omittedCount: 0 },
      byteLength: initialBytes,
      truncated: true,
      omittedCount: 0,
    };
  }

  // Binary search the largest prefix of rows that fits within `maxBytes`.
  let low = 0;
  let high = rawRows.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = {
      ...payload,
      [rowsKey]: rawRows.slice(0, mid),
      truncated: true,
      omittedCount: rawRows.length - mid,
    };
    if (utf8ByteLength(candidate) <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  const kept = rawRows.slice(0, low);
  const omittedCount = rawRows.length - kept.length;
  const trimmed = {
    ...payload,
    [rowsKey]: kept,
    truncated: true,
    omittedCount,
  };

  return {
    payload: trimmed,
    byteLength: utf8ByteLength(trimmed),
    truncated: true,
    omittedCount,
  };
}
