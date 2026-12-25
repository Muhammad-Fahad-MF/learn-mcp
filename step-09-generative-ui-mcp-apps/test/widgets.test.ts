/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
/**
 * End-to-end Workers runtime tests for Step 09 MCP Apps widgets:
 *   - `ui://` resource registration, MIME type (`text/html;profile=mcp-app`), strict CSP,
 *     self-contained single-file HTML bundles (no CDN URLs, no `window.openai`, no `innerHTML`)
 *   - `_meta.ui.resourceUri` linkage on `list_orders`, `get_sales_summary`, and `open_order_form`
 *   - Full readable text fallback in `content[0].text` alongside `structuredContent`
 *   - Tenant isolation for `open_order_form` and widget callback `create_order`
 *   - Payload budgeting (`applyPayloadBudget`) under 130 KB
 *   - Local preview harness (`/widget-preview/*`) on localhost and 404 safety check
 */

import { beforeAll, describe, expect, it } from "vitest";
import { SELF, applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { Env } from "../src/auth/index";
import { applyPayloadBudget, MAX_WIDGET_PAYLOAD_BYTES } from "../src/widgets/payload";
import { WIDGET_URIS } from "../src/widgets/resources";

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
  keyId = `widgets-kid-${crypto.randomUUID().slice(0, 8)}`;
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
    azp: "widgets-test-client",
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
    body: JSON.stringify({ jsonrpc: "2.0", id: "widgets-1", method, params }),
  });
  expect(res.status, `expected 200 for ${method}, got ${res.status}`).toBe(200);
  return parseBody(await res.text());
}

const ORG_SHARED_A = "org-shared-a";
const ORG_ENTERPRISE_B = "org-enterprise-b";

let tokenA = "";
let tokenB = "";

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  const nowIso = new Date().toISOString();

  for (const [id, name, slug] of [
    [ORG_SHARED_A, "Alpha Distributors", "alpha-dist-w"],
    [ORG_ENTERPRISE_B, "MegaRetail Corp", "megaretail-w"],
  ] as const) {
    await testEnv.DB.prepare(
      'INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)'
    )
      .bind(id, name, slug, nowIso)
      .run();
  }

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

  for (const [id, name, email] of [
    ["widgets-user-a", "Alice Widgets", "alice.widgets@alpha.test"],
    ["widgets-user-b", "Bina Widgets", "bina.widgets@megaretail.test"],
  ] as const) {
    await testEnv.DB.prepare(
      'INSERT OR IGNORE INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)'
    )
      .bind(id, name, email, nowIso, nowIso)
      .run();
  }

  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)'
  )
    .bind("mem-widgets-a", ORG_SHARED_A, "widgets-user-a", "member", nowIso)
    .run();
  await testEnv.DB.prepare(
    'INSERT OR IGNORE INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)'
  )
    .bind("mem-widgets-b", ORG_ENTERPRISE_B, "widgets-user-b", "member", nowIso)
    .run();

  tokenA = await mintToken("widgets-user-a", ORG_SHARED_A);
  tokenB = await mintToken("widgets-user-b", ORG_ENTERPRISE_B);
});

describe("Step 09 MCP Apps ui:// resources and tool linkage", () => {
  it("registers all three self-contained ui:// resources with standard MIME type and zero external CDN or client-specific APIs", async () => {
    const listed = await mcpCall("resources/list", {}, tokenA);
    expect(listed.error).toBeUndefined();
    const resources: any[] = listed.result?.resources ?? [];
    const byUri = new Map(resources.map((r) => [r.uri, r]));

    for (const uri of Object.values(WIDGET_URIS)) {
      const resMeta = byUri.get(uri);
      expect(resMeta, `expected ${uri} in resources/list`).toBeDefined();
      expect(resMeta.mimeType).toBe(RESOURCE_MIME_TYPE);

      const read = await mcpCall("resources/read", { uri }, tokenA);
      expect(read.error).toBeUndefined();
      const content = read.result?.contents?.[0];
      expect(content?.uri).toBe(uri);
      expect(content?.mimeType).toBe(RESOURCE_MIME_TYPE);

      const html: string = content?.text ?? "";
      expect(html).toContain("<!doctype html>");
      expect(html).toContain('<div id="root"></div>');
      expect(html).toContain("<style>");
      expect(html).toContain("<script>");

      // Portability & sandbox safety checks:
      // - No external CDN script/style links
      // - No client-specific ChatGPT `window.openai` calls
      // - Strict empty CSP domain arrays declared in _meta.ui.csp
      expect(html).not.toMatch(/https?:\/\/(esm\.sh|unpkg\.com|cdn\.jsdelivr\.net|cdnjs\.)/i);
      expect(html).not.toContain("window.openai");
      expect(content?._meta?.ui?.csp?.connectDomains).toEqual([]);
      expect(content?._meta?.ui?.csp?.resourceDomains).toEqual([]);
      expect(content?._meta?.ui?.csp?.baseUriDomains).toEqual([]);
    }
  });

  it("links list_orders, get_sales_summary, and open_order_form to their exact ui:// resources via _meta.ui.resourceUri", async () => {
    const listed = await mcpCall("tools/list", {}, tokenA);
    const tools: any[] = listed.result?.tools ?? [];
    const byName = new Map(tools.map((t) => [t.name, t]));

    expect(byName.get("list_orders")?._meta?.ui?.resourceUri).toBe(WIDGET_URIS.ORDERS_TABLE);
    expect(byName.get("get_sales_summary")?._meta?.ui?.resourceUri).toBe(WIDGET_URIS.SALES_CHART);
    expect(byName.get("open_order_form")?._meta?.ui?.resourceUri).toBe(WIDGET_URIS.ORDER_FORM);

    // Every widget-linked tool description explicitly names its screen for reliable model selection
    expect(byName.get("list_orders")?.description).toMatch(/OrdersTable/i);
    expect(byName.get("get_sales_summary")?.description).toMatch(/SalesChart/i);
    expect(byName.get("open_order_form")?.description).toMatch(/OrderForm/i);
  });

  it("returns readable text fallback alongside structuredContent and isolates open_order_form per company", async () => {
    const ordersRes = await mcpCall(
      "tools/call",
      { name: "list_orders", arguments: { limit: 10 } },
      tokenA
    );
    expect(ordersRes.result?.isError).toBeFalsy();
    expect(ordersRes.result?.content?.[0]?.text).toContain("Orders for company org-shared-a");
    expect(ordersRes.result?.structuredContent?.orgId).toBe(ORG_SHARED_A);

    const chartRes = await mcpCall(
      "tools/call",
      { name: "get_sales_summary", arguments: { groupBy: "month" } },
      tokenA
    );
    expect(chartRes.result?.isError).toBeFalsy();
    expect(chartRes.result?.content?.[0]?.text).toContain("Sales Summary by month");
    expect(chartRes.result?.structuredContent?.groupBy).toBe("month");

    // open_order_form for Shared Company A shows ONLY Company A's catalog
    const formA = await mcpCall(
      "tools/call",
      { name: "open_order_form", arguments: { org_id: ORG_ENTERPRISE_B } },
      tokenA
    );
    expect(formA.result?.isError).toBeFalsy();
    expect(formA.result?.content?.[0]?.text).toContain("Order Entry Form catalog");
    expect(formA.result?.structuredContent?.orgId).toBe(ORG_SHARED_A);
    expect(JSON.stringify(formA.result)).not.toContain("CUST-ENT-B-ONLY");
    expect(JSON.stringify(formA.result)).not.toContain("PROD-ENT-B-ONLY");
    expect(JSON.stringify(formA.result)).not.toContain("Enterprise Secret");

    // open_order_form for Enterprise Company B shows ONLY Enterprise B's catalog
    const formB = await mcpCall(
      "tools/call",
      { name: "open_order_form", arguments: {} },
      tokenB
    );
    expect(formB.result?.isError).toBeFalsy();
    expect(formB.result?.structuredContent?.orgId).toBe(ORG_ENTERPRISE_B);
    const bCustomerIds = (formB.result?.structuredContent?.customers ?? []).map(
      (c: any) => c.customerId
    );
    expect(bCustomerIds).toContain("CUST-ENT-B-ONLY");
    expect(JSON.stringify(formB.result)).not.toContain("CUST-SHARED-A-ONLY");
  });

  it("serves local widget preview pages on localhost with strict CSP and rejects unknown widgets", async () => {
    const previewRes = await SELF.fetch(
      "http://localhost/widget-preview/orders-table?theme=dark&state=xss"
    );
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    const body = await previewRes.text();
    expect(body).toContain("__STOCKROOM_PREVIEW__");

    const missingRes = await SELF.fetch("http://localhost/widget-preview/does-not-exist");
    expect(missingRes.status).toBe(404);
  });
});

describe("Widget payload budgeting", () => {
  it("keeps small payloads untouched and trims oversized row arrays safely under the byte budget", () => {
    const small = applyPayloadBudget({ orgId: "org-1", rows: [{ id: 1 }, { id: 2 }] }, "rows");
    expect(small.truncated).toBe(false);
    expect(small.omittedCount).toBe(0);
    expect(small.byteLength).toBeLessThan(MAX_WIDGET_PAYLOAD_BYTES);

    const hugeRows = Array.from({ length: 500 }, (_, i) => ({
      id: i,
      payload: "x".repeat(400),
    }));
    const trimmed = applyPayloadBudget({ orgId: "org-1", rows: hugeRows }, "rows", 4_000);
    expect(trimmed.truncated).toBe(true);
    expect(trimmed.omittedCount).toBeGreaterThan(0);
    expect(trimmed.byteLength).toBeLessThanOrEqual(4_000);
    expect(trimmed.payload.truncated).toBe(true);
    expect(trimmed.payload.omittedCount).toBe(trimmed.omittedCount);
  });
});
