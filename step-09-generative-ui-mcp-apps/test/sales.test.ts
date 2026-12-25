/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { beforeAll, describe, expect, it } from "vitest";
import { SELF, applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { Env } from "../src/auth/index";
import {
  BUSINESS_QUESTIONS,
  COMPARISON_QUESTIONS,
  SUMMARY_GROUP_BY,
} from "../src/sales/queries";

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

describe("Sales MCP tools registration, annotations, and input safety", () => {
  it("registers all 8 sales tools with strict schemas, right annotations, and no SQL/orgId/unitPrice inputs", async () => {
    const token = await seedAuthUser();
    const res = await mcpRequest("tools/list", {}, token);
    expect(res.status).toBe(200);

    const payload = parseBody(await res.text());
    const tools: any[] = payload.result?.tools ?? [];
    const byName = new Map(tools.map((t) => [t.name, t]));

    const readTools = [
      "describe_schema",
      "answer_business_question",
      "compare_designs",
      "list_orders",
      "get_sales_summary",
      "open_order_form",
      "get_order",
    ];

    for (const name of readTools) {
      const tool = byName.get(name);
      expect(tool, `expected tool ${name} to be registered`).toBeDefined();
      expect(tool.annotations?.readOnlyHint).toBe(true);

      const props = Object.keys(tool.inputSchema?.properties ?? {});
      expect(props).not.toContain("sql");
      expect(props).not.toContain("query");
      expect(props).not.toContain("orgId");
      expect(props).not.toContain("org_id");
    }

    const createOrderTool = byName.get("create_order");
    expect(createOrderTool).toBeDefined();
    expect(createOrderTool.annotations?.readOnlyHint).toBe(false);
    expect(createOrderTool.annotations?.destructiveHint).toBe(false);
    expect(createOrderTool.annotations?.idempotentHint).toBe(false);
    const createProps = Object.keys(createOrderTool.inputSchema?.properties ?? {});
    expect(createProps).not.toContain("orgId");
    expect(createProps).not.toContain("org_id");
    expect(createProps).not.toContain("unitPrice");
    expect(createProps).not.toContain("unit_price");

    const forbiddenInputs = ["orgId", "org_id", "organizationId", "tenantId", "tenant_id", "userId", "user_id"];
    for (const tool of tools) {
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      for (const bad of forbiddenInputs) {
        expect(props, `tool ${tool.name} must never accept ${bad}`).not.toContain(bad);
      }
    }

    const answerTool = byName.get("answer_business_question");
    expect(answerTool.inputSchema.properties.question.enum).toEqual([...BUSINESS_QUESTIONS]);

    const compareTool = byName.get("compare_designs");
    expect(compareTool.inputSchema.properties.question.enum).toEqual([...COMPARISON_QUESTIONS]);

    const summaryTool = byName.get("get_sales_summary");
    expect(summaryTool.inputSchema.properties.groupBy.enum).toEqual([...SUMMARY_GROUP_BY]);
  });

  it("rejects arbitrary SQL, oversized list limits, and invalid create_order payloads", async () => {
    const token = await seedAuthUser();

    const badQuestion = await mcpRequest(
      "tools/call",
      {
        name: "answer_business_question",
        arguments: { question: "SELECT * FROM public.customers" },
      },
      token
    );
    expect(badQuestion.status).toBe(200);
    const badQPayload = parseBody(await badQuestion.text());
    expect(Boolean(badQPayload.error) || Boolean(badQPayload.result?.isError)).toBe(true);

    const hugePage = await mcpRequest(
      "tools/call",
      {
        name: "list_orders",
        arguments: { limit: 5000 },
      },
      token
    );
    expect(hugePage.status).toBe(200);
    const hugePagePayload = parseBody(await hugePage.text());
    expect(Boolean(hugePagePayload.error) || Boolean(hugePagePayload.result?.isError)).toBe(true);

    const emptyOrder = await mcpRequest(
      "tools/call",
      {
        name: "create_order",
        arguments: { customerId: "CUST-01", items: [] },
      },
      token
    );
    expect(emptyOrder.status).toBe(200);
    const emptyOrderPayload = parseBody(await emptyOrder.text());
    expect(Boolean(emptyOrderPayload.error) || Boolean(emptyOrderPayload.result?.isError)).toBe(
      true
    );
  });
});
