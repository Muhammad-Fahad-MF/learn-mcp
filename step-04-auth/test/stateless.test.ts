/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { beforeAll, describe, it, expect } from "vitest";
import { SELF, applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { Env } from "../src/auth/index";

const testEnv = env as unknown as Env & { TEST_MIGRATIONS: any[] };
let bearerToken = "";

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);

  const nowIso = new Date().toISOString();
  const userId = "stateless-user-1";
  const orgId = "stateless-org-1";
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)'
  )
    .bind(userId, "Stateless User", "stateless@example.com", nowIso, nowIso)
    .run();
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)'
  )
    .bind(orgId, "Stateless Co", "stateless-co", nowIso)
    .run();
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)'
  )
    .bind("stateless-mem-1", orgId, userId, "admin", nowIso)
    .run();

  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
  const publicJwk = await exportJWK(publicKey);
  const privateJwk = await exportJWK(privateKey);
  const kid = `stateless-kid-${crypto.randomUUID().slice(0, 8)}`;
  await testEnv.DB.prepare(
    'INSERT INTO "jwks" ("id", "publicKey", "privateKey", "createdAt", "alg", "crv") VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(kid, JSON.stringify(publicJwk), JSON.stringify(privateJwk), nowIso, "EdDSA", "Ed25519")
    .run();

  const now = Math.floor(Date.now() / 1000);
  bearerToken = await new SignJWT({
    sub: userId,
    org_id: orgId,
    azp: "stateless-test-client",
    scope: "openid profile email",
  })
    .setProtectedHeader({ alg: "EdDSA", kid, typ: "JWT" })
    .setIssuedAt(now)
    .setIssuer("http://localhost/api/auth")
    .setAudience("http://localhost/mcp")
    .setExpirationTime(now + 3600)
    .sign(privateKey);
});

/** The handler answers with a single JSON body by default, and upgrades to an
 *  SSE stream when it emits related messages first. Accept either. */
function parseBody(body: string): unknown {
  const trimmed = body.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return JSON.parse(trimmed);
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  if (!dataLine) throw new Error(`No JSON or SSE data line in: ${body}`);
  return JSON.parse(dataLine.slice("data: ".length));
}

interface McpResponse {
  id?: string;
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: { id?: string; title?: string; body?: string };
    resources?: Array<{ uri: string; name: string }>;
    contents?: Array<{ uri: string; mimeType?: string; text?: string }>;
    prompts?: Array<{ name: string }>;
    messages?: Array<{ role: string; content: { type: string; text?: string } }>;
  };
  error?: { code: number; message: string };
}

async function mcpRequest(
  method: string,
  params: Record<string, unknown> = {},
  id: string = "test"
): Promise<McpResponse> {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Host: "localhost",
      Authorization: `Bearer ${bearerToken}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  expect(response.status).toBe(200);
  const body = await response.text();
  return parseBody(body) as McpResponse;
}

async function callTool(
  name: string,
  args: Record<string, unknown> = {},
  id: string = "test"
): Promise<McpResponse> {
  return mcpRequest("tools/call", { name, arguments: args }, id);
}

function resultText(parsed: McpResponse): string {
  return parsed.result?.content?.[0]?.text ?? "";
}

function resultStructured(parsed: McpResponse): unknown {
  return parsed.result?.structuredContent;
}


describe("notes toolset", () => {
  it("create_note, list_notes, get_note, delete_note round-trip", async () => {
    // Create a note — structured content carries id + title
    const created = await callTool("create_note", {
      title: "Shopping list",
      body: "Milk, eggs, bread",
    });
    expect(resultText(created)).toContain("Created note");
    const createdStructured = resultStructured(created) as
      | { id: string; title: string; body: string }
      | undefined;
    expect(createdStructured?.id).toBeDefined();
    expect(createdStructured?.title).toBe("Shopping list");
    const noteId = createdStructured!.id;
    expect(resultText(created)).toContain(noteId);
    expect(resultText(created)).toContain("Shopping list");

    // List notes — text summary lists each note's id and title (never body),
    // and structured content mirrors id, title, created_at only
    const listed = await callTool("list_notes", { limit: 10 });
    expect(resultText(listed)).toContain(noteId);
    expect(resultText(listed)).toContain("Shopping list");
    expect(resultText(listed)).not.toContain("Milk, eggs, bread");
    const listedStructured = resultStructured(listed) as
      | { count: number; notes: Array<{ id: string; title: string; created_at: string }> }
      | undefined;
    expect(listedStructured?.notes.some((n) => n.id === noteId)).toBe(true);
    expect(listedStructured?.notes.some((n) => n.title === "Shopping list")).toBe(true);

    // Get the note — text summary and structured content both carry title + body
    const fetched = await callTool("get_note", { id: noteId });
    expect(resultText(fetched)).toContain("Shopping list");
    expect(resultText(fetched)).toContain("Milk, eggs, bread");
    expect(resultText(fetched)).toContain(noteId);
    const fetchedStructured = resultStructured(fetched) as
      | { id: string; title: string; body: string }
      | undefined;
    expect(fetchedStructured?.title).toBe("Shopping list");
    expect(fetchedStructured?.body).toBe("Milk, eggs, bread");

    // Delete the note
    const deleted = await callTool("delete_note", { id: noteId });
    expect(resultText(deleted)).toContain(`Deleted note ${noteId}`);

    // Verify it's gone — get_note returns an isError result
    const gone = await callTool("get_note", { id: noteId });
    expect(gone.result?.isError).toBe(true);
    expect(resultText(gone)).toContain(`Note ${noteId} not found`);
  });

  it("handles 20 concurrent create_note calls correctly", async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        callTool("create_note", { title: `Note ${i + 1}`, body: `Body ${i + 1}` }, `concurrent-${i + 1}`)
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
    const result = await callTool("get_note", { id: "does-not-exist" });
    expect(result.result?.isError).toBe(true);
    expect(resultText(result)).toContain("not found");
  });
});

describe("notes as resources", () => {
  it("lists each note as a note:// resource and reads its text", async () => {
    const created = await callTool("create_note", {
      title: "Resource note",
      body: "Read me back as a resource",
    });
    const noteId = (resultStructured(created) as { id: string } | undefined)?.id;
    expect(noteId).toBeDefined();

    // resources/list includes the template-generated resource for this note
    const listed = await mcpRequest("resources/list");
    expect(listed.error).toBeUndefined();
    const match = listed.result?.resources?.find((r) => r.uri === `note://${noteId}`);
    expect(match?.name).toBe("Resource note");

    // resources/read returns the note's body as text
    const read = await mcpRequest("resources/read", { uri: `note://${noteId}` });
    expect(read.error).toBeUndefined();
    expect(read.result?.contents?.[0]?.mimeType).toBe("text/plain");
    expect(read.result?.contents?.[0]?.text).toContain("Read me back as a resource");
  });

  it("returns an error for an unknown note URI", async () => {
    const read = await mcpRequest("resources/read", { uri: "note://does-not-exist" });
    expect(read.result).toBeUndefined();
    expect(read.error?.message).toContain("not found");
  });
});

describe("summarize_notes prompt", () => {
  it("is listed and renders messages that mention the tag argument", async () => {
    const listed = await mcpRequest("prompts/list");
    expect(listed.error).toBeUndefined();
    expect(listed.result?.prompts?.some((p) => p.name === "summarize_notes")).toBe(true);

    const got = await mcpRequest("prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "urgent" },
    });
    expect(got.error).toBeUndefined();
    expect(got.result?.messages?.[0]?.role).toBe("user");
    expect(got.result?.messages?.[0]?.content?.text).toContain("urgent");
    expect(got.result?.messages?.[0]?.content?.text).toContain("list_notes");
  });

  it("works without the optional tag argument", async () => {
    const got = await mcpRequest("prompts/get", { name: "summarize_notes", arguments: {} });
    expect(got.error).toBeUndefined();
    expect(got.result?.messages?.[0]?.content?.text).toContain("Include all saved notes");
  });
});

// The list-changed notice is verified with two curl commands against
// `npm run dev` (see NOTES.md), not here: a Worker forbids reading one
// request's stream while another request runs, so an open
// `subscriptions/listen` stream cannot be read from inside a test.
