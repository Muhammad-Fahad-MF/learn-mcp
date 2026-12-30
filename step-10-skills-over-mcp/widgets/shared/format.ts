/**
 * Pure formatting and payload-extraction helpers for Stockroom widgets.
 * All dynamic strings are rendered as React text nodes (never HTML).
 */

import type { OrderStatus } from "./types";

export interface ToolResultLike {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

/**
 * Extract typed data from a tool result. Prefers `structuredContent`, with a
 * safe JSON fallback on `content[0].text` for hosts that stringify payloads.
 */
export function extractStructuredPayload<T>(result: ToolResultLike | null | undefined): T | null {
  if (!result || result.isError) return null;
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as unknown as T;
  }
  const firstText = result.content?.find((item) => item.type === "text")?.text;
  if (firstText) {
    const trimmed = firstText.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.parse(trimmed) as T;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function extractErrorMessage(result: ToolResultLike | null | undefined): string {
  const firstText = result?.content?.find((item) => item.type === "text")?.text;
  return firstText?.trim() || "The server returned an error for this request.";
}

export function toNumber(value: string | number | null | undefined): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function formatMoney(value: string | number | null | undefined): string {
  const n = toNumber(value);
  return n.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function formatInteger(value: string | number | null | undefined): string {
  return Math.trunc(toNumber(value)).toLocaleString();
}

export function formatStatusLabel(status: OrderStatus): string {
  switch (status) {
    case "completed":
      return "Completed";
    case "shipped":
      return "Shipped";
    case "pending":
      return "Pending";
    case "cancelled":
      return "Cancelled";
  }
}
