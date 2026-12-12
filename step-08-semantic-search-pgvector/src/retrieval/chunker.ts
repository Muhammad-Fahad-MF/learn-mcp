/**
 * Policy document splitting: one passage per rule, keeping its exact 1-based line number
 * in the source document so every citation points directly at the rule a manager can verify
 * (book lessons 19.13 and 19.15).
 */

import { ToolValidationError } from "../shared/errors";

export const MAX_POLICY_DOCUMENT_CHARS = 20_000;
export const MAX_POLICY_PASSAGES = 100;
export const MAX_PASSAGE_CHARS = 1_000;

export interface PolicyPassageDraft {
  readonly line: number;
  readonly content: string;
}

/**
 * Extract the leading Markdown H1 (`# Title`) if present, or derive a readable title
 * from the document filename.
 */
export function extractPolicyTitle(rawContent: string, documentId: string): string {
  for (const rawLine of rawContent.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const heading = trimmed.match(/^#{1,2}\s+(.+)$/);
    if (heading?.[1]) {
      return heading[1].trim();
    }
    break;
  }
  return documentId
    .replace(/\.[^.]+$/, "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Split a policy document into one passage per non-heading rule line, preserving each
 * line's exact 1-based line number for verifiable citations.
 */
export function splitPolicyIntoPassages(rawContent: string): PolicyPassageDraft[] {
  if (typeof rawContent !== "string" || rawContent.trim().length === 0) {
    throw new ToolValidationError("Policy document content cannot be empty.");
  }
  if (rawContent.length > MAX_POLICY_DOCUMENT_CHARS) {
    throw new ToolValidationError(
      `Policy document is too large (${rawContent.length.toLocaleString()} characters). ` +
        `Maximum allowed size is ${MAX_POLICY_DOCUMENT_CHARS.toLocaleString()} characters.`
    );
  }

  const lines = rawContent.split(/\r?\n/);
  const passages: PolicyPassageDraft[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed) continue;
    // Skip Markdown headings and horizontal rules; rules live on their own lines.
    if (/^#{1,6}\s+/.test(trimmed) || /^[-*_]{3,}$/.test(trimmed)) continue;

    if (trimmed.length > MAX_PASSAGE_CHARS) {
      throw new ToolValidationError(
        `Line ${i + 1} is too long (${trimmed.length} characters; max ${MAX_PASSAGE_CHARS} characters per rule). ` +
          "Split long paragraphs into one short rule per line so citations stay precise."
      );
    }

    passages.push({
      line: i + 1,
      content: trimmed,
    });
  }

  if (passages.length === 0) {
    throw new ToolValidationError(
      "Policy document contains no rule lines (headings and blank lines are skipped). Provide at least one rule."
    );
  }

  if (passages.length > MAX_POLICY_PASSAGES) {
    throw new ToolValidationError(
      `Policy document has too many rules (${passages.length}; maximum is ${MAX_POLICY_PASSAGES} rules per document). ` +
        "Split it into separate topic documents (for example discounts.md, returns.md, credit-terms.md)."
    );
  }

  return passages;
}
