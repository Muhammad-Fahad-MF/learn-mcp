/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { describe, it, expect } from "vitest";
import { SELF } from "cloudflare:test";

function parseSseJson(body: string) {
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  if (!dataLine) throw new Error(`No SSE data line in: ${body}`);
  return JSON.parse(dataLine.slice("data: ".length));
}

async function mcpCall(
  method: string,
  params: Record<string, unknown> = {},
  id: string = "test"
) {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Host: "localhost",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: method, arguments: params },
    }),
  });
  expect(response.status).toBe(200);
  const body = await response.text();
  return parseSseJson(body) as {
    id?: string;
    result?: {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
      structuredContent?: unknown;
    };
    error?: { code: number; message: string };
  };
}

function resultText(parsed: {
  result?: { content?: Array<{ type: string; text: string }> };
}): string {
  return parsed.result?.content?.[0]?.text ?? "";
}

function resultStructured(parsed: {
  result?: { structuredContent?: unknown };
}): unknown {
  return parsed.result?.structuredContent;
}

describe("notes toolset", () => {
  it("create_note, list_notes, get_note, delete_note round-trip", async () => {
    // Create a note — structured content carries id + title
    const created = await mcpCall("create_note", {
      title: "Shopping list",
      body: "Milk, eggs, bread",
    });
    expect(resultText(created)).toContain("Created note");
    const createdStructured = resultStructured(created) as {
      id: string;
      title: string;
      body: string;
    } | undefined;
    expect(createdStructured?.id).toBeDefined();
    expect(createdStructured?.title).toBe("Shopping list");
    const noteId = createdStructured!.id;
    expect(resultText(created)).toContain(noteId);
    expect(resultText(created)).toContain("Shopping list");

    // List notes — text summary lists each note's id and title (never body),
    // and structured content mirrors id, title, created_at only
    const listed = await mcpCall("list_notes", { limit: 10 });
    expect(resultText(listed)).toContain(noteId);
    expect(resultText(listed)).toContain("Shopping list");
    expect(resultText(listed)).not.toContain("Milk, eggs, bread");
    const listedStructured = resultStructured(listed) as {
      count: number;
      notes: Array<{ id: string; title: string; created_at: string }>;
    } | undefined;
    expect(listedStructured?.notes.some((n) => n.id === noteId)).toBe(true);
    expect(listedStructured?.notes.some((n) => n.title === "Shopping list")).toBe(true);

    // Get the note — text summary and structured content both carry title + body
    const fetched = await mcpCall("get_note", { id: noteId });
    expect(resultText(fetched)).toContain("Shopping list");
    expect(resultText(fetched)).toContain("Milk, eggs, bread");
    expect(resultText(fetched)).toContain(noteId);
    const fetchedStructured = resultStructured(fetched) as {
      id: string;
      title: string;
      body: string;
    } | undefined;
    expect(fetchedStructured?.title).toBe("Shopping list");
    expect(fetchedStructured?.body).toBe("Milk, eggs, bread");

    // Delete the note
    const deleted = await mcpCall("delete_note", { id: noteId });
    expect(resultText(deleted)).toContain(`Deleted note ${noteId}`);

    // Verify it's gone — get_note returns an isError result
    const gone = await mcpCall("get_note", { id: noteId });
    expect(gone.result?.isError).toBe(true);
    expect(resultText(gone)).toContain(`Note ${noteId} not found`);
  });

  it("handles 20 concurrent create_note calls correctly", async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        mcpCall("create_note", { title: `Note ${i + 1}`, body: `Body ${i + 1}` }, `concurrent-${i + 1}`)
      )
    );
    for (const r of responses) {
      expect(resultText(r)).toContain("Created note");
    }
    const ids = responses
      .map((r) => {
        const s = resultStructured(r) as { id: string } | undefined;
        return s?.id ?? null;
      })
      .filter((x): x is string => x !== null);
    expect(ids).toHaveLength(20);
    expect(new Set(ids).size).toBe(20); // all unique ids
  });

  it("get_note returns isError for unknown id", async () => {
    const result = await mcpCall("get_note", { id: "does-not-exist" });
    expect(result.result?.isError).toBe(true);
    expect(resultText(result)).toContain("not found");
  });
});
