/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { beforeAll, describe, expect, it } from "vitest";
import { SELF, applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { Env } from "../src/auth/index";
import { BUSINESS_QUESTIONS, COMPARISON_QUESTIONS } from "../src/sales/queries";

const testEnv = env as unknown as Env & { TEST_MIGRATIONS: any[] };

let signingKey: CryptoKey | null = null;
let keyId = "";

function parseBody(body: string): any {
  const trimmed = body.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return JSON.parse(trimmed);
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  if (!dataLine) throw new Error(`No JSON or SSE data line in: ${body}`);
  return JSON.parse(dataLine.slice("data: ".length));
}

async function seedAuthUser(): Promise<string> {
  if (!signingKey) {
    const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
    const publicJwk = await exportJWK(publicKey);
    const privateJwk = await exportJWK(privateKey);
    keyId = `sales-kid-${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();

    await testEnv.DB.prepare(
      'INSERT INTO "jwks" ("id", "publicKey", "privateKey", "createdAt", "alg", "crv") VALUES (?, ?, ?, ?, ?, ?)'
    )
      .bind(keyId, JSON.stringify(publicJwk), JSON.stringify(privateJwk), now, "EdDSA", "Ed25519")
      .run();
    signingKey = privateKey;
  }

  const suffix = crypto.randomUUID().slice(0, 8);
  const userId = `sales-user-${suffix}`;
  const orgId = `sales-org-${suffix}`;
  const now = new Date().toISOString();

  await testEnv.DB.prepare(
    'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(userId, "Sales Tester", `sales-${suffix}@example.com`, 1, now, now)
    .run();
  await testEnv.DB.prepare(
    'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)'
  )
    .bind(orgId, "Sales Org", `sales-org-${suffix}`, now)
    .run();
  await testEnv.DB.prepare(
    'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)'
  )
    .bind(`mem-${suffix}`, orgId, userId, "member", now)
    .run();

  return new SignJWT({
    sub: userId,
    org_id: orgId,
    azp: "test-client",
    scope: "openid profile email offline_access",
  })
    .setProtectedHeader({ alg: "EdDSA", kid: keyId, typ: "JWT" })
    .setIssuer("http://localhost/api/auth")
    .setAudience("http://localhost/mcp")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(signingKey);
}

async function mcpRequest(
  method: string,
  params: Record<string, unknown>,
  token?: string
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Host: "localhost",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  return SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe("Sales MCP tools registration and input safety", () => {
  it("registers describe_schema, answer_business_question, and compare_designs as read-only tools without SQL input", async () => {
    const token = await seedAuthUser();
    const res = await mcpRequest("tools/list", {}, token);
    expect(res.status).toBe(200);

    const payload = parseBody(await res.text());
    const tools: any[] = payload.result?.tools ?? [];
    const byName = new Map(tools.map((t) => [t.name, t]));

    for (const name of ["describe_schema", "answer_business_question", "compare_designs"]) {
      const tool = byName.get(name);
      expect(tool, `expected tool ${name} to be registered`).toBeDefined();
      expect(tool.annotations?.readOnlyHint).toBe(true);

      const props = Object.keys(tool.inputSchema?.properties ?? {});
      expect(props).not.toContain("sql");
      expect(props).not.toContain("query");
      expect(props).not.toContain("orgId");
      expect(props).not.toContain("org_id");
    }

    const answerTool = byName.get("answer_business_question");
    expect(answerTool.inputSchema.properties.question.enum).toEqual([...BUSINESS_QUESTIONS]);

    const compareTool = byName.get("compare_designs");
    expect(compareTool.inputSchema.properties.question.enum).toEqual([...COMPARISON_QUESTIONS]);
  });

  it("rejects arbitrary SQL or unknown question names on answer_business_question", async () => {
    const token = await seedAuthUser();
    const res = await mcpRequest(
      "tools/call",
      {
        name: "answer_business_question",
        arguments: { question: "SELECT * FROM public.customers" },
      },
      token
    );
    expect(res.status).toBe(200);
    const payload = parseBody(await res.text());
    const isRejected = Boolean(payload.error) || Boolean(payload.result?.isError);
    expect(isRejected).toBe(true);
  });
});
