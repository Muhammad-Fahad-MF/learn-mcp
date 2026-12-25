/// <reference path="../../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
/**
 * Full end-to-end cross-tenant isolation suite inside the Cloudflare Workers runtime.
 *
 * Exercises two companies — one shared-tier (`org-shared-a` on `HYPERDRIVE`) and one
 * dedicated enterprise-tier (`org-enterprise-b` on `HYPERDRIVE_ENTERPRISE`), plus a
 * second shared-tier peer (`org-shared-c` on `HYPERDRIVE`) — through the real `/mcp`
 * endpoint, D1 auth + `tenants` table, Workers KV (`SETTINGS_KV`), and real PostgreSQL
 * 18.4 with `stockroom_connector` (`NOBYPASSRLS`) and forced RLS.
 *
 * Every attempt by Company A to reach Company B or Company C must fail:
 *   - Every tool in `tools/list` (and schema audit forbidding `org_id` / `user_id`)
 *   - Injected foreign `org_id` / `user_id` arguments on tool calls
 *   - Guessed order IDs (`get_order`)
 *   - Guessed resource URIs (`stockroom://orders/{orderId}`, `stockroom://company/settings`, `stockroom://notes/...`)
 *   - Tenant-scoped prompts (`sales_review`)
 *   - KV cache isolation (`org:<orgId>:settings` keys + cache invalidation)
 *   - Admin-only tools (`update_company_settings`, `invite_member`, `remove_member`, `list_company_members`)
 *     refused for plain members AND for demoted admins on their very next call
 *   - Switching to a company the user does not belong to (no `switch_company` tool, `/select-company` 403, forged token 403)
 *   - Access after member removal via `remove_member` (unexpired token immediately returns 403)
 *   - Cross-company SSO registration refusal
 */

import { beforeAll, describe, expect, it } from "vitest";
import { SELF, applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { Env } from "../../src/auth/index";
import { tenantKey } from "../../src/tenant/index";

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
  keyId = `tenancy-kid-${crypto.randomUUID().slice(0, 8)}`;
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
    azp: "tenancy-suite-client",
    scope: "openid profile email",
  })
    .setProtectedHeader({ alg: "EdDSA", kid, typ: "JWT" })
    .setIssuedAt(now)
    .setIssuer("http://localhost/api/auth")
    .setAudience("http://localhost/mcp")
    .setExpirationTime(now + 3600)
    .sign(privateKey);
}

async function mcpFetch(
  method: string,
  params: Record<string, unknown>,
  token: string
): Promise<Response> {
  return SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Host: "localhost",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: "tenancy-1", method, params }),
  });
}

async function mcpCall(
  method: string,
  params: Record<string, unknown>,
  token: string
): Promise<any> {
  const res = await mcpFetch(method, params, token);
  expect(res.status, `expected 200 for ${method}, got ${res.status}`).toBe(200);
  return parseBody(await res.text());
}

// Tenant fixture IDs matching `test/global-setup.ts`
const ORG_SHARED_A = "org-shared-a";
const ORG_SHARED_C = "org-shared-c";
const ORG_ENTERPRISE_B = "org-enterprise-b";

const USER_A_ADMIN = "tenancy-user-a-admin";
const USER_A_MEMBER = "tenancy-user-a-member";
const USER_B_ADMIN = "tenancy-user-b-admin";
const USER_C_ADMIN = "tenancy-user-c-admin";

let tokenAAdmin = "";
let tokenAMember = "";
let tokenBAdmin = "";
let tokenCAdmin = "";

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  const nowIso = new Date().toISOString();

  // Seed organizations
  const orgs = [
    [ORG_SHARED_A, "Alpha Distributors (Shared)", "alpha-shared"],
    [ORG_SHARED_C, "Gamma Wholesale (Shared)", "gamma-shared"],
    [ORG_ENTERPRISE_B, "MegaRetail Corp (Enterprise)", "megaretail-ent"],
  ] as const;
  for (const [id, name, slug] of orgs) {
    await testEnv.DB.prepare(
      'INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)'
    )
      .bind(id, name, slug, nowIso)
      .run();
  }

  // Seed tenants routing table (shared -> HYPERDRIVE, enterprise -> HYPERDRIVE_ENTERPRISE)
  await testEnv.DB.prepare(
    'INSERT OR REPLACE INTO "tenants" ("org_id", "tier", "db_binding", "created_at", "updated_at") VALUES (?, ?, ?, ?, ?)'
  )
    .bind(ORG_SHARED_A, "shared", "HYPERDRIVE", nowIso, nowIso)
    .run();
  await testEnv.DB.prepare(
    'INSERT OR REPLACE INTO "tenants" ("org_id", "tier", "db_binding", "created_at", "updated_at") VALUES (?, ?, ?, ?, ?)'
  )
    .bind(ORG_SHARED_C, "shared", "HYPERDRIVE", nowIso, nowIso)
    .run();
  await testEnv.DB.prepare(
    'INSERT OR REPLACE INTO "tenants" ("org_id", "tier", "db_binding", "created_at", "updated_at") VALUES (?, ?, ?, ?, ?)'
  )
    .bind(ORG_ENTERPRISE_B, "enterprise", "HYPERDRIVE_ENTERPRISE", nowIso, nowIso)
    .run();

  // Seed users
  const users = [
    [USER_A_ADMIN, "Alice Admin", "alice@alpha-shared.test"],
    [USER_A_MEMBER, "Aaron Member", "aaron@alpha-shared.test"],
    [USER_B_ADMIN, "Bina Enterprise", "bina@megaretail-ent.test"],
    [USER_C_ADMIN, "Carlos Gamma", "carlos@gamma-shared.test"],
  ] as const;
  for (const [id, name, email] of users) {
    await testEnv.DB.prepare(
      'INSERT OR IGNORE INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)'
    )
      .bind(id, name, email, nowIso, nowIso)
      .run();
  }

  // Seed memberships
  const members = [
    ["mem-tenancy-a-admin", ORG_SHARED_A, USER_A_ADMIN, "admin"],
    ["mem-tenancy-a-member", ORG_SHARED_A, USER_A_MEMBER, "member"],
    ["mem-tenancy-b-admin", ORG_ENTERPRISE_B, USER_B_ADMIN, "admin"],
    ["mem-tenancy-c-admin", ORG_SHARED_C, USER_C_ADMIN, "admin"],
  ] as const;
  for (const [id, orgId, userId, role] of members) {
    await testEnv.DB.prepare(
      'INSERT OR IGNORE INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)'
    )
      .bind(id, orgId, userId, role, nowIso)
      .run();
  }

  tokenAAdmin = await mintToken(USER_A_ADMIN, ORG_SHARED_A);
  tokenAMember = await mintToken(USER_A_MEMBER, ORG_SHARED_A);
  tokenBAdmin = await mintToken(USER_B_ADMIN, ORG_ENTERPRISE_B);
  tokenCAdmin = await mintToken(USER_C_ADMIN, ORG_SHARED_C);
});

describe("Cross-tenant isolation across tools, resources, prompts, KV, and routing", () => {
  it("forbids any tool, resource, or prompt from accepting org_id or user_id and exposes no switch_company tool", async () => {
    const toolsList = await mcpCall("tools/list", {}, tokenAAdmin);
    const tools: any[] = toolsList.result?.tools ?? [];
    expect(tools.length).toBe(17);

    const names = tools.map((t) => t.name);
    expect(names).not.toContain("switch_company");

    const forbidden = ["orgId", "org_id", "organizationId", "tenantId", "tenant_id", "userId", "user_id"];
    for (const tool of tools) {
      const propNames = Object.keys(tool.inputSchema?.properties ?? {});
      for (const bad of forbidden) {
        expect(propNames, `Tool "${tool.name}" must never accept "${bad}"`).not.toContain(bad);
      }
    }

    const promptsList = await mcpCall("prompts/list", {}, tokenAAdmin);
    for (const prompt of promptsList.result?.prompts ?? []) {
      const argNames = (prompt.arguments ?? []).map((a: any) => a.name);
      for (const bad of forbidden) {
        expect(argNames, `Prompt "${prompt.name}" must never accept "${bad}"`).not.toContain(bad);
      }
    }
  });

  it("isolates shared Company A from dedicated Enterprise Company B and shared peer Company C across every sales tool", async () => {
    // Company A (shared) sees its own canary order, never B's or C's
    const aOrders = await mcpCall(
      "tools/call",
      { name: "list_orders", arguments: { limit: 25 } },
      tokenAAdmin
    );
    expect(aOrders.result?.isError).toBeFalsy();
    const aOrderIds = (aOrders.result?.structuredContent?.orders ?? []).map((o: any) => o.orderId);
    expect(aOrderIds).toContain("ORD-SHARED-A-ONLY");
    expect(aOrderIds).not.toContain("ORD-ENT-B-SECRET");
    expect(aOrderIds).not.toContain("ORD-SHARED-C-SECRET");

    // Enterprise Company B routes transparently to HYPERDRIVE_ENTERPRISE and sees its own canary order
    const bOrders = await mcpCall(
      "tools/call",
      { name: "list_orders", arguments: { limit: 25 } },
      tokenBAdmin
    );
    expect(bOrders.result?.isError).toBeFalsy();
    const bOrderIds = (bOrders.result?.structuredContent?.orders ?? []).map((o: any) => o.orderId);
    expect(bOrderIds).toContain("ORD-ENT-B-SECRET");
    expect(bOrderIds).not.toContain("ORD-SHARED-A-ONLY");
    expect(bOrderIds).not.toContain("ORD-SHARED-C-SECRET");

    // Passing a forged org_id argument to list_orders is ignored — still returns ONLY Company A's data
    const injectedOrgCall = await mcpCall(
      "tools/call",
      {
        name: "list_orders",
        arguments: { limit: 25, org_id: ORG_ENTERPRISE_B, orgId: ORG_ENTERPRISE_B },
      },
      tokenAAdmin
    );
    expect(injectedOrgCall.result?.isError).toBeFalsy();
    expect(injectedOrgCall.result?.structuredContent?.orgId).toBe(ORG_SHARED_A);
    expect(JSON.stringify(injectedOrgCall.result)).not.toContain("ORD-ENT-B-SECRET");

    // Guessed order IDs from both Enterprise B and Shared C return identical "Order not found."
    const guessedEntOrder = await mcpCall(
      "tools/call",
      { name: "get_order", arguments: { orderId: "ORD-ENT-B-SECRET" } },
      tokenAAdmin
    );
    const guessedSharedCOrder = await mcpCall(
      "tools/call",
      { name: "get_order", arguments: { orderId: "ORD-SHARED-C-SECRET" } },
      tokenAAdmin
    );
    const nonexistentOrder = await mcpCall(
      "tools/call",
      { name: "get_order", arguments: { orderId: "ORD-NEVER-EXISTED" } },
      tokenAAdmin
    );
    expect(guessedEntOrder.result?.isError).toBe(true);
    expect(guessedSharedCOrder.result?.isError).toBe(true);
    expect(guessedEntOrder.result?.content?.[0]?.text).toBe("Order not found.");
    expect(guessedSharedCOrder.result?.content?.[0]?.text).toBe(
      nonexistentOrder.result?.content?.[0]?.text
    );

    // create_order as Company A using Enterprise B's customer ID is refused
    const foreignCreate = await mcpCall(
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "CUST-ENT-B-ONLY",
          items: [{ productId: "PROD-01", quantity: 1 }],
        },
      },
      tokenAAdmin
    );
    expect(foreignCreate.result?.isError).toBe(true);
    expect(foreignCreate.result?.content?.[0]?.text).toMatch(/Customer not found/i);

    // answer_business_question, get_sales_summary, describe_schema, compare_designs never leak B or C
    const aSummary = await mcpCall(
      "tools/call",
      { name: "get_sales_summary", arguments: { groupBy: "customer", limit: 25 } },
      tokenAAdmin
    );
    expect(JSON.stringify(aSummary.result)).not.toContain("SECRET");
    expect(JSON.stringify(aSummary.result)).not.toContain("Enterprise Secret");

    const aQuestion = await mcpCall(
      "tools/call",
      { name: "answer_business_question", arguments: { question: "recent_orders", limit: 25 } },
      tokenAAdmin
    );
    expect(JSON.stringify(aQuestion.result)).not.toContain("ORD-ENT-B-SECRET");
    expect(JSON.stringify(aQuestion.result)).not.toContain("ORD-SHARED-C-SECRET");

    const aSchema = await mcpCall(
      "tools/call",
      { name: "describe_schema", arguments: {} },
      tokenAAdmin
    );
    expect(aSchema.result?.structuredContent?.orgId).toBe(ORG_SHARED_A);

    const aCompare = await mcpCall(
      "tools/call",
      { name: "compare_designs", arguments: { question: "customer_cities" } },
      tokenAAdmin
    );
    expect(JSON.stringify(aCompare.result)).not.toContain("Enterprise Secret");

    // open_order_form (OrderForm widget catalog) never leaks Enterprise B or Shared C customers/products
    const aOrderForm = await mcpCall(
      "tools/call",
      { name: "open_order_form", arguments: { org_id: ORG_ENTERPRISE_B } },
      tokenAAdmin
    );
    expect(aOrderForm.result?.isError).toBeFalsy();
    expect(aOrderForm.result?.structuredContent?.orgId).toBe(ORG_SHARED_A);
    expect(JSON.stringify(aOrderForm.result)).not.toContain("CUST-ENT-B-ONLY");
    expect(JSON.stringify(aOrderForm.result)).not.toContain("PROD-ENT-B-ONLY");
    expect(JSON.stringify(aOrderForm.result)).not.toContain("PROD-C-SECRET");
  });

  it("blocks guessed resource URIs (foreign orders, notes, and cross-tenant paths) and scopes prompts to the caller's company", async () => {
    // 1. Company A can read its own order resource
    const ownResource = await mcpCall(
      "resources/read",
      { uri: "stockroom://orders/ORD-SHARED-A-ONLY" },
      tokenAAdmin
    );
    expect(ownResource.error).toBeUndefined();
    expect(ownResource.result?.contents?.[0]?.text).toContain("ORD-SHARED-A-ONLY");

    // 2. Company A trying guessed foreign order resource URIs (enterprise B & shared C) MUST fail
    const foreignEntUri = await mcpCall(
      "resources/read",
      { uri: "stockroom://orders/ORD-ENT-B-SECRET" },
      tokenAAdmin
    );
    expect(foreignEntUri.error).toBeDefined();
    expect(JSON.stringify(foreignEntUri)).not.toContain("Enterprise Secret");

    const foreignSharedCUri = await mcpCall(
      "resources/read",
      { uri: "stockroom://orders/ORD-SHARED-C-SECRET" },
      tokenAAdmin
    );
    expect(foreignSharedCUri.error).toBeDefined();
    expect(JSON.stringify(foreignSharedCUri)).not.toContain("Gamma Secret");

    // 3. Guessed legacy note URI or forged org path URI MUST fail
    const guessedNoteUri = await mcpCall(
      "resources/read",
      { uri: "note://secret-enterprise-note" },
      tokenAAdmin
    );
    expect(guessedNoteUri.error).toBeDefined();

    const forgedOrgUri = await mcpCall(
      "resources/read",
      { uri: `stockroom://org/${ORG_ENTERPRISE_B}/settings` },
      tokenAAdmin
    );
    expect(forgedOrgUri.error).toBeDefined();

    // 4. Static settings resource returns ONLY the caller's own settings
    const settingsResA = await mcpCall(
      "resources/read",
      { uri: "stockroom://company/settings" },
      tokenAAdmin
    );
    expect(settingsResA.result?.contents?.[0]?.text).toContain("Currency: USD");
    expect(settingsResA.result?.contents?.[0]?.text).not.toContain("Currency: EUR");

    const settingsResB = await mcpCall(
      "resources/read",
      { uri: "stockroom://company/settings" },
      tokenBAdmin
    );
    expect(settingsResB.result?.contents?.[0]?.text).toContain("Currency: EUR");

    // 5. Tenant-scoped prompt reflects only the caller's company settings (never another company's)
    const promptA = await mcpCall(
      "prompts/get",
      { name: "sales_review", arguments: { focus: "revenue" } },
      tokenAAdmin
    );
    expect(promptA.result?.messages?.[0]?.content?.text).toContain("Reporting currency: USD");

    const promptB = await mcpCall(
      "prompts/get",
      { name: "sales_review", arguments: { focus: "revenue" } },
      tokenBAdmin
    );
    expect(promptB.result?.messages?.[0]?.content?.text).toContain("Reporting currency: EUR");
  });

  it("isolates per-company settings in Neon + Workers KV under tenantKey(ctx, 'settings'), clears cache on update, and enforces admin role", async () => {
    const keyA = tenantKey({ orgId: ORG_SHARED_A }, "settings");
    const keyB = tenantKey({ orgId: ORG_ENTERPRISE_B }, "settings");
    expect(keyA).toBe(`org:${ORG_SHARED_A}:settings`);
    expect(keyB).toBe(`org:${ORG_ENTERPRISE_B}:settings`);

    // Clear KV first so we observe cold DB read -> warm KV hit -> cache invalidation
    await testEnv.SETTINGS_KV.delete(keyA);
    await testEnv.SETTINGS_KV.delete(keyB);

    // 1. Plain member can read settings (cold DB read, populates org:<orgA>:settings)
    const coldReadA = await mcpCall(
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      tokenAMember
    );
    expect(coldReadA.result?.isError).toBeFalsy();
    expect(coldReadA.result?.structuredContent?.source).toBe("database");
    expect(coldReadA.result?.structuredContent?.currency).toBe("USD");
    expect(coldReadA.result?.structuredContent?.cacheKey).toBe(keyA);

    // 2. Second read hits KV cache under company A's scoped key
    const warmReadA = await mcpCall(
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      tokenAMember
    );
    expect(warmReadA.result?.structuredContent?.source).toBe("cache");
    expect(warmReadA.result?.structuredContent?.currency).toBe("USD");

    // 3. Enterprise B reads its own settings (EUR) into its own KV key (org:<orgB>:settings)
    const coldReadB = await mcpCall(
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      tokenBAdmin
    );
    expect(coldReadB.result?.structuredContent?.currency).toBe("EUR");
    expect(coldReadB.result?.structuredContent?.cacheKey).toBe(keyB);
    expect(await testEnv.SETTINGS_KV.get("settings")).toBeNull();

    // 4. Plain member CANNOT update company settings (403 Forbidden)
    const memberUpdate = await mcpCall(
      "tools/call",
      {
        name: "update_company_settings",
        arguments: { currency: "GBP", salesThreshold: 2500 },
      },
      tokenAMember
    );
    expect(memberUpdate.result?.isError).toBe(true);
    expect(memberUpdate.result?.content?.[0]?.text).toContain("403 Forbidden");

    // 5. Admin of Company A updates settings -> Neon updated, Company A KV cleared, Company B KV untouched!
    const adminUpdateA = await mcpCall(
      "tools/call",
      {
        name: "update_company_settings",
        arguments: { currency: "GBP", fiscalYearStartMonth: 7, salesThreshold: 3200 },
      },
      tokenAAdmin
    );
    expect(adminUpdateA.result?.isError).toBeFalsy();
    expect(adminUpdateA.result?.structuredContent?.currency).toBe("GBP");
    expect(await testEnv.SETTINGS_KV.get(keyA)).toBeNull();
    expect(await testEnv.SETTINGS_KV.get(keyB)).not.toBeNull();

    // 6. Next read for Company A sees GBP from DB; Company B still sees EUR from its own KV cache
    const afterUpdateA = await mcpCall(
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      tokenAMember
    );
    expect(afterUpdateA.result?.structuredContent?.currency).toBe("GBP");
    expect(afterUpdateA.result?.structuredContent?.source).toBe("database");

    const stillB = await mcpCall(
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      tokenBAdmin
    );
    expect(stillB.result?.structuredContent?.currency).toBe("EUR");
    expect(stillB.result?.structuredContent?.source).toBe("cache");

    // Restore Company A's seeded defaults so test remains idempotent across reruns.
    await mcpCall(
      "tools/call",
      {
        name: "update_company_settings",
        arguments: { currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 1500 },
      },
      tokenAAdmin
    );
  });

  it("refuses switching to a company the user does not belong to (forged token & /select-company)", async () => {
    // 1. Forged/stale token where User A claims Enterprise B's org_id -> 403 immediately
    const forgedToken = await mintToken(USER_A_ADMIN, ORG_ENTERPRISE_B);
    const forgedRes = await mcpFetch("tools/list", {}, forgedToken);
    expect(forgedRes.status).toBe(403);
    const body = (await forgedRes.json()) as { error: string };
    expect(body.error).toContain("not a member");

    // 2. list_my_companies shows only the user's own companies and instructs to reconnect to switch
    const myCompanies = await mcpCall(
      "tools/call",
      { name: "list_my_companies", arguments: {} },
      tokenAAdmin
    );
    expect(myCompanies.result?.isError).toBeFalsy();
    expect(myCompanies.result?.structuredContent?.currentOrgId).toBe(ORG_SHARED_A);
    expect(myCompanies.result?.structuredContent?.switchInstructions).toContain("reconnect");
    const ids = (myCompanies.result?.structuredContent?.companies ?? []).map((c: any) => c.orgId);
    expect(ids).toEqual([ORG_SHARED_A]);
    expect(ids).not.toContain(ORG_ENTERPRISE_B);

    // 3. Browser /select-company POST attempting to pick a company the user does NOT belong to -> 403
    const signupForm = new FormData();
    signupForm.set("action", "signup");
    signupForm.set("name", "Picker Attacker");
    signupForm.set("email", "picker-attacker@example.com");
    signupForm.set("password", "PickerPass123!");
    const signupRes = await SELF.fetch("http://localhost/login?action=signup", {
      method: "POST",
      body: signupForm,
      redirect: "manual",
    });
    const cookie = (signupRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect(cookie).toBeTruthy();

    // Give the attacker a 2nd legitimate org so /select-company reaches the multi-company POST handler
    const attackerRow = await testEnv.DB.prepare('SELECT "id" FROM "user" WHERE "email" = ?')
      .bind("picker-attacker@example.com")
      .first<{ id: string }>();
    await testEnv.DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)'
    )
      .bind(`mem-att-${crypto.randomUUID().slice(0, 6)}`, ORG_SHARED_C, attackerRow!.id, "member", new Date().toISOString())
      .run();

    const pickForm = new FormData();
    pickForm.set("oauth_query", "sig=fake-match");
    pickForm.set("organizationId", ORG_ENTERPRISE_B); // Attacker is NOT a member of Enterprise B!
    const pickRes = await SELF.fetch("http://localhost/select-company?sig=fake-match", {
      method: "POST",
      headers: { Cookie: cookie },
      body: pickForm,
    });
    expect(pickRes.status).toBe(403);
    expect(await pickRes.text()).toContain("not a member");
  });

  it("enforces admin-only invite_member and remove_member, refuses cross-company removal, and revokes removed/demoted users on the very next call", async () => {
    // 1. Plain member cannot call invite_member or remove_member (403 Forbidden)
    const memberInvite = await mcpCall(
      "tools/call",
      { name: "invite_member", arguments: { email: "colleague@alpha-shared.test", role: "member" } },
      tokenAMember
    );
    expect(memberInvite.result?.isError).toBe(true);
    expect(memberInvite.result?.content?.[0]?.text).toContain("403 Forbidden");

    const memberRemove = await mcpCall(
      "tools/call",
      { name: "remove_member", arguments: { email: "alice@alpha-shared.test" } },
      tokenAMember
    );
    expect(memberRemove.result?.isError).toBe(true);
    expect(memberRemove.result?.content?.[0]?.text).toContain("403 Forbidden");

    // 2. Admin of Company A creates an invitation for a new colleague
    const adminInvite = await mcpCall(
      "tools/call",
      { name: "invite_member", arguments: { email: "newhire@alpha-shared.test", role: "member" } },
      tokenAAdmin
    );
    expect(adminInvite.result?.isError).toBeFalsy();
    expect(adminInvite.result?.structuredContent?.acceptUrl).toContain("/accept-invitation?code=");

    // 3. Admin of Company A tries to remove Enterprise Company B's admin -> refused with identical "Member not found"
    const crossRemove = await mcpCall(
      "tools/call",
      { name: "remove_member", arguments: { email: "bina@megaretail-ent.test" } },
      tokenAAdmin
    );
    expect(crossRemove.result?.isError).toBe(true);
    expect(crossRemove.result?.content?.[0]?.text).toBe("Member not found in your company.");
    // Enterprise B's admin is completely unaffected
    expect((await mcpFetch("tools/list", {}, tokenBAdmin)).status).toBe(200);

    // 4. Demoted admin loses access to admin tools on their very next call with the SAME unexpired token
    const tempAdminId = "tenancy-temp-admin";
    const tempAdminEmail = "temp-admin@alpha-shared.test";
    const nowIso = new Date().toISOString();
    await testEnv.DB.prepare(
      'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)'
    )
      .bind(tempAdminId, "Temp Admin", tempAdminEmail, nowIso, nowIso)
      .run();
    await testEnv.DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)'
    )
      .bind("mem-temp-admin", ORG_SHARED_A, tempAdminId, "admin", nowIso)
      .run();
    const tempAdminToken = await mintToken(tempAdminId, ORG_SHARED_A);

    // Works while admin
    const beforeDemote = await mcpCall(
      "tools/call",
      { name: "list_company_members", arguments: {} },
      tempAdminToken
    );
    expect(beforeDemote.result?.isError).toBeFalsy();

    // Demote to member in D1 -> SAME unexpired token is immediately refused on admin tools
    await testEnv.DB.prepare('UPDATE "member" SET "role" = ? WHERE "id" = ?')
      .bind("member", "mem-temp-admin")
      .run();
    const afterDemote = await mcpCall(
      "tools/call",
      { name: "update_company_settings", arguments: { salesThreshold: 1 } },
      tempAdminToken
    );
    expect(afterDemote.result?.isError).toBe(true);
    expect(afterDemote.result?.content?.[0]?.text).toContain("403 Forbidden");

    // 5. Admin of Company A removes tempAdmin via `remove_member` -> SAME unexpired token returns HTTP 403 on next call!
    const removedRes = await mcpCall(
      "tools/call",
      { name: "remove_member", arguments: { email: tempAdminEmail } },
      tokenAAdmin
    );
    expect(removedRes.result?.isError).toBeFalsy();
    expect(removedRes.result?.structuredContent?.removed).toBe(true);

    const afterRemoval = await mcpFetch("tools/list", {}, tempAdminToken);
    expect(afterRemoval.status).toBe(403);
    const removalBody = (await afterRemoval.json()) as { error: string };
    expect(removalBody.error).toContain("not a member");
  });

  it("isolates policy passages and product searches across shared peers and dedicated enterprise tenants", async () => {
    // Company A asks about new customer discounts -> gets its own 5% cap, NEVER Gamma's 42% secret rule or Enterprise B's 15% rule
    const policyA = await mcpCall(
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: { question: "Can I give a 15% discount to a new customer on their first purchase order?" },
      },
      tokenAAdmin
    );
    expect(policyA.result?.isError).toBeFalsy();
    expect(policyA.result?.structuredContent?.abstained).toBe(false);
    const passagesA = JSON.stringify(policyA.result?.structuredContent?.passages ?? []);
    expect(passagesA).toContain("5% introductory discount");
    expect(passagesA).not.toContain("GAMMA-SECRET-RULE");
    expect(passagesA).not.toContain("15% introductory discount");

    // Enterprise B asks the exact same question -> gets its own 15% introductory discount rule
    const policyB = await mcpCall(
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: { question: "Can I give a 15% discount to a new customer on their first purchase order?" },
      },
      tokenBAdmin
    );
    expect(policyB.result?.isError).toBeFalsy();
    expect(policyB.result?.structuredContent?.abstained).toBe(false);
    const passagesB = JSON.stringify(policyB.result?.structuredContent?.passages ?? []);
    expect(passagesB).toContain("15% introductory discount");
    expect(passagesB).not.toContain("GAMMA-SECRET-RULE");

    // Company A searching for Gamma's secret product abstains and NEVER returns PROD-C-SECRET or PROD-ENT-B-ONLY
    const prodSearchA = await mcpCall(
      "tools/call",
      { name: "find_products", arguments: { search: "PROD-C-SECRET" } },
      tokenAAdmin
    );
    expect(prodSearchA.result?.isError).toBeFalsy();
    expect(prodSearchA.result?.structuredContent?.abstained).toBe(true);
    expect(prodSearchA.result?.structuredContent?.products).toEqual([]);
    expect(JSON.stringify(prodSearchA.result)).not.toContain("Gamma Secret");
    expect(JSON.stringify(prodSearchA.result)).not.toContain("cryo freezer");
    expect(JSON.stringify(prodSearchA.result)).not.toContain("PROD-ENT-B-ONLY");

    // Plain member cannot add a policy document (403 Forbidden)
    const memberAdd = await mcpCall(
      "tools/call",
      {
        name: "add_policy_document",
        arguments: {
          documentId: "unauthorized.md",
          title: "Unauthorized Policy",
          content: "1. Members must not be able to add policy documents.",
        },
      },
      tokenAMember
    );
    expect(memberAdd.result?.isError).toBe(true);
    expect(memberAdd.result?.content?.[0]?.text).toContain("403 Forbidden");

    // Forged org_id / orgId arguments on search_sales_policy are ignored (still bound to Company A)
    const injectedPolicySearch = await mcpCall(
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: {
          question: "GAMMA-SECRET-RULE 42% secret VIP discount on first purchase orders",
          org_id: ORG_SHARED_C,
          orgId: ORG_ENTERPRISE_B,
        },
      },
      tokenAAdmin
    );
    expect(injectedPolicySearch.result?.isError).toBeFalsy();
    expect(injectedPolicySearch.result?.structuredContent?.orgId).toBe(ORG_SHARED_A);
    const injectedPassages = JSON.stringify(injectedPolicySearch.result?.structuredContent?.passages ?? []);
    expect(injectedPassages).not.toContain("GAMMA-SECRET-RULE");
    expect(injectedPassages).not.toContain("gamma-secret-discounts.md");
    expect(injectedPassages).not.toContain("15% introductory discount");

    // Admin of Company A writing a doc with the SAME documentId as Gamma's secret doc
    // ONLY writes inside Company A — Gamma's doc on the same shared DB is untouched!
    const sameNameWrite = await mcpCall(
      "tools/call",
      {
        name: "add_policy_document",
        arguments: {
          documentId: "gamma-secret-discounts.md",
          title: "Alpha Same-Name Doc",
          content: "# Alpha Same-Name Doc\n\n1. Alpha-only rule with zero impact on Gamma.",
          org_id: ORG_SHARED_C,
        },
      },
      tokenAAdmin
    );
    expect(sameNameWrite.result?.isError).toBeFalsy();
    expect(sameNameWrite.result?.structuredContent?.orgId).toBe(ORG_SHARED_A);
    expect(sameNameWrite.result?.structuredContent?.version).toBe(1);

    // Company C still reads its own original GAMMA-SECRET-RULE, completely unaffected by Company A's write
    const gammaStillSeesOwn = await mcpCall(
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: { question: "GAMMA-SECRET-RULE 42% secret VIP discount" },
      },
      tokenCAdmin
    );
    expect(gammaStillSeesOwn.result?.isError).toBeFalsy();
    const gammaPassages = JSON.stringify(gammaStillSeesOwn.result?.structuredContent?.passages ?? []);
    expect(gammaPassages).toContain("GAMMA-SECRET-RULE");
    expect(gammaPassages).toContain("gamma-secret-discounts.md");
    expect(gammaPassages).not.toContain("Alpha-only rule");
  });
});
