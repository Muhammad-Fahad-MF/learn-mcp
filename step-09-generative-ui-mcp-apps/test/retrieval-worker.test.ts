/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
/**
 * End-to-end Workers runtime tests for Step 08 semantic retrieval MCP tools:
 *   - `search_sales_policy` (read-only, cites doc + line, abstains below threshold)
 *   - `find_products` (read-only, hybrid meaning + SKU code search)
 *   - `add_policy_document` (admin only, splits + embeds + replaces atomically)
 *
 * Runs completely offline (`remoteBindings: false`, `EMBEDDING_PROVIDER: "test"`).
 */

import { beforeAll, describe, expect, it } from "vitest";
import { SELF, applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { Env } from "../src/auth/index";
import { MAX_POLICY_DOCUMENT_CHARS } from "../src/retrieval/chunker";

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

async function ensureSigningKey(): Promise<{ privateKey: CryptoKey; kid: string }> {
  if (signingKey && keyId) return { privateKey: signingKey, kid: keyId };
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
  const publicJwk = await exportJWK(publicKey);
  const privateJwk = await exportJWK(privateKey);
  keyId = `retrieval-kid-${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();

  await testEnv.DB.prepare(
    'INSERT INTO "jwks" ("id", "publicKey", "privateKey", "createdAt", "alg", "crv") VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(keyId, JSON.stringify(publicJwk), JSON.stringify(privateJwk), nowIso, "EdDSA", "Ed25519")
    .run();

  signingKey = privateKey;
  return { privateKey, kid: keyId };
}

async function mintToken(sub: string, orgId: string): Promise<string> {
  const { privateKey, kid } = await ensureSigningKey();
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    sub,
    org_id: orgId,
    azp: "retrieval-worker-test",
    scope: "openid profile email",
  })
    .setProtectedHeader({ alg: "EdDSA", kid, typ: "JWT" })
    .setIssuedAt(now)
    .setIssuer("http://localhost/api/auth")
    .setAudience("http://localhost/mcp")
    .setExpirationTime(now + 3600)
    .sign(privateKey);
}

async function mcpCall(
  method: string,
  params: Record<string, unknown>,
  token: string
): Promise<any> {
  const res = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Host: "localhost",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: "ret-1", method, params }),
  });
  expect(res.status, `expected 200 for ${method}, got ${res.status}`).toBe(200);
  return parseBody(await res.text());
}

const ORG_SHARED_A = "org-shared-a";
const ORG_ENTERPRISE_B = "org-enterprise-b";

let tokenAAdmin = "";
let tokenAMember = "";
let tokenBAdmin = "";

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  const nowIso = new Date().toISOString();

  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)'
  )
    .bind(ORG_SHARED_A, "Alpha Distributors", "alpha-dist", nowIso)
    .run();
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)'
  )
    .bind(ORG_ENTERPRISE_B, "MegaRetail Corp", "megaretail-corp", nowIso)
    .run();

  await testEnv.DB.prepare(
    'INSERT OR REPLACE INTO "tenants" ("org_id", "tier", "db_binding", "created_at", "updated_at") VALUES (?, ?, ?, ?, ?)'
  )
    .bind(ORG_SHARED_A, "shared", "HYPERDRIVE", nowIso, nowIso)
    .run();
  await testEnv.DB.prepare(
    'INSERT OR REPLACE INTO "tenants" ("org_id", "tier", "db_binding", "created_at", "updated_at") VALUES (?, ?, ?, ?, ?)'
  )
    .bind(ORG_ENTERPRISE_B, "enterprise", "HYPERDRIVE_ENTERPRISE", nowIso, nowIso)
    .run();

  const users = [
    ["ret-a-admin", "Alice RetAdmin", "alice.ret@alpha.test"],
    ["ret-a-member", "Aaron RetMember", "aaron.ret@alpha.test"],
    ["ret-b-admin", "Bina RetAdmin", "bina.ret@megaretail.test"],
  ] as const;
  for (const [id, name, email] of users) {
    await testEnv.DB.prepare(
      'INSERT OR IGNORE INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)'
    )
      .bind(id, name, email, nowIso, nowIso)
      .run();
  }

  const memberships = [
    ["mem-ret-a-admin", ORG_SHARED_A, "ret-a-admin", "admin"],
    ["mem-ret-a-member", ORG_SHARED_A, "ret-a-member", "member"],
    ["mem-ret-b-admin", ORG_ENTERPRISE_B, "ret-b-admin", "admin"],
  ] as const;
  for (const [id, orgId, userId, role] of memberships) {
    await testEnv.DB.prepare(
      'INSERT OR IGNORE INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)'
    )
      .bind(id, orgId, userId, role, nowIso)
      .run();
  }

  tokenAAdmin = await mintToken("ret-a-admin", ORG_SHARED_A);
  tokenAMember = await mintToken("ret-a-member", ORG_SHARED_A);
  tokenBAdmin = await mintToken("ret-b-admin", ORG_ENTERPRISE_B);
});

describe("Step 08 MCP retrieval tools inside Cloudflare Workers runtime", () => {
  it("registers search_sales_policy, find_products, and add_policy_document with exact annotations and descriptions", async () => {
    const listed = await mcpCall("tools/list", {}, tokenAAdmin);
    const tools: any[] = listed.result?.tools ?? [];
    const byName = new Map(tools.map((t) => [t.name, t]));

    const searchPolicy = byName.get("search_sales_policy");
    expect(searchPolicy).toBeDefined();
    expect(searchPolicy.annotations?.readOnlyHint).toBe(true);
    expect(searchPolicy.description).toMatch(/cite/i);

    const findProducts = byName.get("find_products");
    expect(findProducts).toBeDefined();
    expect(findProducts.annotations?.readOnlyHint).toBe(true);
    expect(findProducts.description).toMatch(/cite/i);

    const addPolicy = byName.get("add_policy_document");
    expect(addPolicy).toBeDefined();
    expect(addPolicy.annotations?.readOnlyHint).toBe(false);
    expect(addPolicy.annotations?.destructiveHint).toBe(false);
    expect(addPolicy.annotations?.idempotentHint).toBe(true);
  });

  it("returns company-specific cited passages and abstains on uncovered questions", async () => {
    const q = "Can I give a 15% discount to a new customer on their first purchase order?";

    const resA = await mcpCall(
      "tools/call",
      { name: "search_sales_policy", arguments: { question: q } },
      tokenAMember
    );
    expect(resA.result?.isError).toBeFalsy();
    expect(resA.result?.structuredContent?.abstained).toBe(false);
    expect(resA.result?.structuredContent?.passages?.[0]?.citation).toBe("discounts.md:4");
    expect(resA.result?.content?.[0]?.text).toContain("discounts.md line 4");
    expect(resA.result?.content?.[0]?.text).toContain("5% introductory discount");

    const resB = await mcpCall(
      "tools/call",
      { name: "search_sales_policy", arguments: { question: q } },
      tokenBAdmin
    );
    expect(resB.result?.isError).toBeFalsy();
    expect(resB.result?.structuredContent?.abstained).toBe(false);
    expect(resB.result?.structuredContent?.passages?.[0]?.citation).toBe("discounts.md:4");
    expect(resB.result?.content?.[0]?.text).toContain("15% introductory discount");

    // Off-topic question must abstain with zero passages
    const offTopic = await mcpCall(
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: { question: "What is our dress code and employee parking policy?" },
      },
      tokenAMember
    );
    expect(offTopic.result?.isError).toBeFalsy();
    expect(offTopic.result?.structuredContent?.abstained).toBe(true);
    expect(offTopic.result?.structuredContent?.passages).toEqual([]);
    expect(offTopic.result?.content?.[0]?.text).toMatch(/do not cover/i);
  });

  it("finds products by meaning ('something for keeping vaccines cold') and by exact code ('PROD-09')", async () => {
    const byMeaning = await mcpCall(
      "tools/call",
      {
        name: "find_products",
        arguments: { search: "something for keeping vaccines cold", limit: 3 },
      },
      tokenAMember
    );
    expect(byMeaning.result?.isError).toBeFalsy();
    expect(byMeaning.result?.structuredContent?.abstained).toBe(false);
    expect(byMeaning.result?.structuredContent?.products?.[0]?.productId).toBe("PROD-09");
    expect(byMeaning.result?.content?.[0]?.text).toContain("PROD-09");

    const byCode = await mcpCall(
      "tools/call",
      { name: "find_products", arguments: { search: "PROD-12", limit: 3 } },
      tokenBAdmin
    );
    expect(byCode.result?.isError).toBeFalsy();
    expect(byCode.result?.structuredContent?.products?.[0]?.productId).toBe("PROD-12");
    expect(byCode.result?.structuredContent?.products?.[0]?.matchType).toBe("code");
  });

  it("enforces admin-only + size validation on add_policy_document and atomically replaces versions for that company only", async () => {
    // 1. Plain member is rejected with 403 Forbidden
    const asMember = await mcpCall(
      "tools/call",
      {
        name: "add_policy_document",
        arguments: {
          documentId: "warranty.md",
          title: "Warranty Policy",
          content: "# Warranty\n\n1. Hardware carries a 12-month warranty.",
        },
      },
      tokenAMember
    );
    expect(asMember.result?.isError).toBe(true);
    expect(asMember.result?.content?.[0]?.text).toContain("403 Forbidden");

    // 2. Oversized document is rejected cleanly before writing
    const oversized = await mcpCall(
      "tools/call",
      {
        name: "add_policy_document",
        arguments: {
          documentId: "huge.md",
          title: "Huge Policy",
          content: "1. " + "a".repeat(MAX_POLICY_DOCUMENT_CHARS + 50),
        },
      },
      tokenAAdmin
    );
    expect(Boolean(oversized.error) || Boolean(oversized.result?.isError)).toBe(true);

    // 3. Admin adds a new document (v1) -> searchable by Company A, invisible to Enterprise B
    const addV1 = await mcpCall(
      "tools/call",
      {
        name: "add_policy_document",
        arguments: {
          documentId: "warranty.md",
          title: "Alpha Warranty Policy",
          content: [
            "# Alpha Warranty Policy",
            "",
            "1. Barcode scanners include a 24-month rapid swap warranty for Alpha Distributors.",
          ].join("\n"),
        },
      },
      tokenAAdmin
    );
    expect(addV1.result?.isError).toBeFalsy();
    expect(addV1.result?.structuredContent?.version).toBe(1);
    expect(addV1.result?.structuredContent?.lines).toEqual([3]);

    const searchA1 = await mcpCall(
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: { question: "What is our barcode scanner rapid swap warranty?" },
      },
      tokenAMember
    );
    expect(searchA1.result?.structuredContent?.passages?.[0]?.citation).toBe("warranty.md:3");
    expect(searchA1.result?.structuredContent?.passages?.[0]?.content).toContain("24-month");

    // Enterprise B must NEVER see Company A's warranty.md
    const searchB = await mcpCall(
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: { question: "What is our barcode scanner rapid swap warranty?" },
      },
      tokenBAdmin
    );
    expect(JSON.stringify(searchB.result)).not.toContain("warranty.md");
    expect(JSON.stringify(searchB.result)).not.toContain("24-month");

    // 4. Admin replaces warranty.md (v2) -> version becomes 2 and old text is gone
    const addV2 = await mcpCall(
      "tools/call",
      {
        name: "add_policy_document",
        arguments: {
          documentId: "warranty.md",
          title: "Alpha Warranty Policy (Updated)",
          content: [
            "# Alpha Warranty Policy",
            "",
            "1. Barcode scanners now include a 36-month extended depot warranty.",
          ].join("\n"),
        },
      },
      tokenAAdmin
    );
    expect(addV2.result?.isError).toBeFalsy();
    expect(addV2.result?.structuredContent?.version).toBe(2);

    const searchA2 = await mcpCall(
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: { question: "What is our barcode scanner extended depot warranty?" },
      },
      tokenAMember
    );
    expect(searchA2.result?.structuredContent?.passages?.[0]?.content).toContain("36-month");
    expect(JSON.stringify(searchA2.result)).not.toContain("24-month");
  });
});
