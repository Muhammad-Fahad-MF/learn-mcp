/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { beforeAll, describe, it, expect } from "vitest";
import { SELF, applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { Env } from "../src/auth/index";
import { withDb } from "../src/db/client";
import { forTenant } from "../src/db/worker";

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
    structuredContent?: { members?: Array<{ userId: string; role: string }> };
    tools?: Array<{ name: string }>;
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

describe("stateless MCP server (Hyperdrive + D1 auth, no KV notes)", () => {
  it("exposes list_company_members, binds HYPERDRIVE, and removes all KV notes tools and binding", async () => {
    expect((testEnv as unknown as Record<string, unknown>).NOTES).toBeUndefined();
    expect(testEnv.HYPERDRIVE).toBeDefined();

    const listed = await mcpRequest("tools/list");
    expect(listed.error).toBeUndefined();
    const names = listed.result?.tools?.map((t) => t.name) ?? [];
    expect(names).toContain("list_company_members");
    for (const removed of ["list_notes", "get_note", "create_note", "delete_note"]) {
      expect(names).not.toContain(removed);
    }
  });

  it("handles 20 concurrent list_company_members calls cleanly", async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        mcpRequest("tools/call", { name: "list_company_members", arguments: {} }, `concurrent-${i + 1}`)
      )
    );
    for (const r of responses) {
      expect(r.result?.isError).toBeFalsy();
      expect(r.result?.structuredContent?.members).toHaveLength(1);
      expect(r.result?.structuredContent?.members?.[0]?.userId).toBe("stateless-user-1");
    }
  });
});

describe("Worker Postgres client via Hyperdrive + forTenant (pg inside workerd)", () => {
  it("connects through HYPERDRIVE and sets transaction-local app.tenant_id", async () => {
    const seenTenant = await forTenant({ orgId: "stateless-org-1" }, async (client) => {
      const res = await client.query<{ tenant: string }>(
        "SELECT current_setting('app.tenant_id', true) AS tenant"
      );
      return res.rows[0]?.tenant;
    });
    expect(seenTenant).toBe("stateless-org-1");
  });

  it("attaches an error listener so client error events do not crash the request", async () => {
    const handled = await forTenant({ orgId: "stateless-org-1" }, async (client) => {
      expect(client.listenerCount("error")).toBeGreaterThan(0);
      return client.emit("error", new Error("simulated dropped connection"));
    });
    expect(handled).toBe(true);
  });

  it("throws a clear error when the Hyperdrive/Postgres connection string is missing", async () => {
    await expect(withDb(undefined, async () => "ok")).rejects.toThrow(/HYPERDRIVE/i);
  });
});
