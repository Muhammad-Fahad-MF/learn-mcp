/**
 * Cross-tenant database & helper isolation suite (Node project, real PostgreSQL 18.4).
 *
 * Covers:
 *   1. Unit tests for tenant helpers: `tenantKey`, `tenantObjectName`, `createTenantEnvelope`,
 *      `TenantEnvelopeSchema`, and `resolveHyperdriveBinding` (shared vs. dedicated + fail-closed).
 *   2. Multi-database migration script (`runMigrationsAcrossDatabases`) applying all numbered
 *      migrations (`001`..`007`) identically to BOTH a shared database and a dedicated enterprise DB.
 *   3. Cross-tenant isolation across shared-tier (`org-shared-a`, `org-shared-c`) and dedicated-tier
 *      (`org-enterprise-b`) companies through every sales & settings query.
 *   4. Planted-bug proof: a query with its `WHERE org_id = $1` clause removed is STILL blocked
 *      by forced RLS under `stockroom_connector` (on both `orders` and `company_settings`), while
 *      the Bypass-RLS check catches the planted bug.
 */

import path from "node:path";
import type { Hyperdrive } from "@cloudflare/workers-types";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  collectTenantDatabaseTargets,
  describeSafeTarget,
  runMigrationsAcrossDatabases,
} from "../../db/migrate-all";
import { seedOrgFromDemo } from "../../db/seed-org";
import {
  readCompanySettingsFromDb,
  upsertCompanySettingsInDb,
} from "../../src/company/settings-queries";
import { forTenantDb, withDb } from "../../src/db/client";
import {
  BUSINESS_QUESTIONS,
  COMPARISON_QUESTIONS,
  compareDesigns,
  createOrder,
  describeCompanySchema,
  getOrderById,
  getSalesSummary,
  listOrders,
  runBusinessQuestion,
} from "../../src/sales/queries";
import {
  TenantEnvelopeSchema,
  createTenantEnvelope,
  resolveHyperdriveBinding,
  tenantKey,
  tenantObjectName,
} from "../../src/tenant/index";
import { createDisposableTestDb, type DisposableTestDb } from "../db-helper";

const REAL_MIGRATIONS_DIR = path.resolve(import.meta.dirname, "..", "..", "db", "migrations");

describe("Tenant helpers unit tests (tenantKey, tenantObjectName, TenantEnvelope, router)", () => {
  const ctxA = {
    orgId: "org_alpha_01",
    userId: "user_alice_01",
    role: "admin" as const,
    tier: "shared" as const,
    dbBinding: "HYPERDRIVE" as const,
    requestId: "req-1234-abcd",
  };

  const ctxB = {
    orgId: "org_beta_02",
    userId: "user_bob_02",
    role: "member" as const,
    tier: "enterprise" as const,
    dbBinding: "HYPERDRIVE_ENTERPRISE" as const,
    requestId: "req-5678-efgh",
  };

  it("builds distinct company-scoped KV keys with tenantKey and rejects injection/empty parts", () => {
    expect(tenantKey(ctxA, "settings")).toBe("org:org_alpha_01:settings");
    expect(tenantKey(ctxA, "cache", "summary", "2026")).toBe("org:org_alpha_01:cache:summary:2026");
    expect(tenantKey(ctxB, "settings")).toBe("org:org_beta_02:settings");
    expect(tenantKey(ctxA, "settings")).not.toBe(tenantKey(ctxB, "settings"));

    expect(() => tenantKey(ctxA)).toThrow(/at least one key part/i);
    expect(() => tenantKey(ctxA, "")).toThrow(/Invalid/i);
    expect(() => tenantKey(ctxA, "settings:extra")).toThrow(/Invalid/i);
    expect(() => tenantKey(ctxA, "../org:org_beta_02:settings")).toThrow(/Invalid/i);
    expect(() => tenantKey({ orgId: "a:b" }, "settings")).toThrow(/Invalid/i);
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow(/Invalid/i);
  });

  it("builds per-user and per-company Durable Object names with tenantObjectName", () => {
    expect(tenantObjectName(ctxA)).toBe("org:org_alpha_01:user:user_alice_01");
    expect(tenantObjectName(ctxA, "user")).toBe("org:org_alpha_01:user:user_alice_01");
    expect(tenantObjectName(ctxA, "company")).toBe("org:org_alpha_01");
    expect(tenantObjectName(ctxB)).toBe("org:org_beta_02:user:user_bob_02");
    expect(tenantObjectName(ctxA)).not.toBe(tenantObjectName(ctxB));

    expect(() => tenantObjectName({ orgId: "org_a", userId: "bad:id" })).toThrow(/Invalid/i);
  });

  it("creates and validates a portable TenantEnvelope for queues, Workflows, tasks, and events", () => {
    const envelope = createTenantEnvelope(ctxA);
    expect(envelope).toEqual({
      orgId: "org_alpha_01",
      userId: "user_alice_01",
      requestId: "req-1234-abcd",
    });
    expect(TenantEnvelopeSchema.parse(envelope)).toEqual(envelope);
    expect(() => TenantEnvelopeSchema.parse({ orgId: "", userId: "u", requestId: "r" })).toThrow();
  });

  it("routes shared tier to HYPERDRIVE, enterprise tier to HYPERDRIVE_ENTERPRISE, and fails closed when dedicated binding is missing", () => {
    const fakeShared = { connectionString: "postgresql://shared-host/neondb" } as Hyperdrive;
    const fakeEnterprise = {
      connectionString: "postgresql://enterprise-host/stockroom_enterprise",
    } as Hyperdrive;

    expect(
      resolveHyperdriveBinding({ HYPERDRIVE: fakeShared, HYPERDRIVE_ENTERPRISE: fakeEnterprise }, ctxA)
    ).toEqual({
      bindingName: "HYPERDRIVE",
      connectionString: "postgresql://shared-host/neondb",
    });

    expect(
      resolveHyperdriveBinding({ HYPERDRIVE: fakeShared, HYPERDRIVE_ENTERPRISE: fakeEnterprise }, ctxB)
    ).toEqual({
      bindingName: "HYPERDRIVE_ENTERPRISE",
      connectionString: "postgresql://enterprise-host/stockroom_enterprise",
    });

    // Enterprise tenant MUST fail closed if HYPERDRIVE_ENTERPRISE is unconfigured (never fall back to shared!)
    expect(() =>
      resolveHyperdriveBinding({ HYPERDRIVE: fakeShared }, ctxB)
    ).toThrow(/Refusing to fall back to the shared database/i);

    // Misconfigured shared tenant pointing at enterprise binding fails closed
    expect(() =>
      resolveHyperdriveBinding(
        { HYPERDRIVE: fakeShared, HYPERDRIVE_ENTERPRISE: fakeEnterprise },
        { orgId: "org_x", tier: "shared", dbBinding: "HYPERDRIVE_ENTERPRISE" }
      )
    ).toThrow(/expected HYPERDRIVE/i);
  });

  it("collectTenantDatabaseTargets gathers shared + enterprise + extra URLs and redacts credentials in logs", () => {
    const targets = collectTenantDatabaseTargets({
      DATABASE_URL: "postgresql://owner:topsecret@shared.neon.tech/neondb?sslmode=require",
      ENTERPRISE_DATABASE_URL:
        "postgresql://owner:topsecret@shared.neon.tech/stockroom_enterprise?sslmode=require",
      TENANT_DATABASE_URLS:
        "retailer2=postgresql://owner:topsecret@other.neon.tech/retailer2?sslmode=require",
    });
    expect(targets.map((t) => t.name)).toEqual(["shared", "enterprise", "retailer2"]);
    expect(describeSafeTarget(targets[0]!.connectionString)).toBe("shared.neon.tech/neondb");
    expect(describeSafeTarget(targets[0]!.connectionString)).not.toContain("topsecret");
  });
});

describe("Shared vs. Dedicated tenant database isolation (real Postgres + forced RLS)", () => {
  let sharedDb: DisposableTestDb | null = null;
  let dedicatedDb: DisposableTestDb | null = null;
  let sharedConnUrl = "";
  let dedicatedConnUrl = "";

  beforeAll(async () => {
    sharedDb = await createDisposableTestDb();
    dedicatedDb = await createDisposableTestDb();

    // Apply all numbered migrations (001..010) across BOTH databases in one run
    const results = await runMigrationsAcrossDatabases(
      [
        { name: "shared", connectionString: sharedDb.connectionString },
        { name: "enterprise", connectionString: dedicatedDb.connectionString },
      ],
      REAL_MIGRATIONS_DIR
    );
    expect(results).toHaveLength(2);
    expect(results[0]!.applied).toHaveLength(10);
    expect(results[1]!.applied).toEqual(results[0]!.applied);

    // Re-running is idempotent across all databases
    const rerun = await runMigrationsAcrossDatabases(
      [
        { name: "shared", connectionString: sharedDb.connectionString },
        { name: "enterprise", connectionString: dedicatedDb.connectionString },
      ],
      REAL_MIGRATIONS_DIR
    );
    expect(rerun[0]!.applied).toEqual([]);
    expect(rerun[1]!.applied).toEqual([]);

    sharedConnUrl = await sharedDb.connectorConnectionString();
    dedicatedConnUrl = await dedicatedDb.connectorConnectionString();

    // Seed shared Company A and shared Company C on sharedDb, and Enterprise B on dedicatedDb
    await seedOrgFromDemo(sharedConnUrl, "org-shared-a");
    await seedOrgFromDemo(sharedConnUrl, "org-shared-c");
    await seedOrgFromDemo(dedicatedConnUrl, "org-enterprise-b");

    await forTenantDb(sharedConnUrl, { orgId: "org-shared-a" }, async (client) => {
      await upsertCompanySettingsInDb(client, "org-shared-a", {
        currency: "USD",
        fiscalYearStartMonth: 1,
        salesThreshold: 1200,
      });
    });

    await forTenantDb(sharedConnUrl, { orgId: "org-shared-c" }, async (client) => {
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, description)
         VALUES ('org-shared-c', 'CAT-C-SECRET', 'C Secret', 'Shared C only')`
      );
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ('org-shared-c', 'CUST-C-SECRET', 'C Secret Buyer', 'c@secret.test', 'Multan')`
      );
      await client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
         VALUES ('org-shared-c', 'PROD-C-SECRET', 'CAT-C-SECRET', 'C Secret SKU', 888.00)`
      );
      await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
         VALUES ('org-shared-c', 'ORD-SHARED-C-SECRET', 'CUST-C-SECRET', '2026-08-01', 'completed')`
      );
      await client.query(
        `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
         VALUES ('org-shared-c', 'ORD-SHARED-C-SECRET', 'PROD-C-SECRET', 2, 888.00)`
      );
      await upsertCompanySettingsInDb(client, "org-shared-c", {
        currency: "PKR",
        fiscalYearStartMonth: 7,
        salesThreshold: 25000,
      });
    });

    await forTenantDb(dedicatedConnUrl, { orgId: "org-enterprise-b" }, async (client) => {
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, description)
         VALUES ('org-enterprise-b', 'CAT-ENT-B-SECRET', 'Enterprise B Secret', 'Dedicated only')`
      );
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ('org-enterprise-b', 'CUST-ENT-B-SECRET', 'Enterprise VIP', 'vip@ent-b.test', 'Islamabad')`
      );
      await client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
         VALUES ('org-enterprise-b', 'PROD-ENT-B-SECRET', 'CAT-ENT-B-SECRET', 'Enterprise SKU', 1999.00)`
      );
      await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
         VALUES ('org-enterprise-b', 'ORD-ENT-B-SECRET', 'CUST-ENT-B-SECRET', '2026-08-02', 'completed')`
      );
      await client.query(
        `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
         VALUES ('org-enterprise-b', 'ORD-ENT-B-SECRET', 'PROD-ENT-B-SECRET', 3, 1999.00)`
      );
      await upsertCompanySettingsInDb(client, "org-enterprise-b", {
        currency: "EUR",
        fiscalYearStartMonth: 4,
        salesThreshold: 9999,
      });
    });
  });

  afterAll(async () => {
    if (sharedDb) await sharedDb.drop();
    if (dedicatedDb) await dedicatedDb.drop();
  });

  it("isolates shared Company A from both shared peer Company C and dedicated Company B across every query", async () => {
    const routerEnv = {
      HYPERDRIVE: { connectionString: sharedConnUrl } as Hyperdrive,
      HYPERDRIVE_ENTERPRISE: { connectionString: dedicatedConnUrl } as Hyperdrive,
    };

    const targetA = resolveHyperdriveBinding(routerEnv, {
      orgId: "org-shared-a",
      tier: "shared",
      dbBinding: "HYPERDRIVE",
    });
    const targetB = resolveHyperdriveBinding(routerEnv, {
      orgId: "org-enterprise-b",
      tier: "enterprise",
      dbBinding: "HYPERDRIVE_ENTERPRISE",
    });

    // Company A sees only its own 49 orders, never C's or B's secret rows
    await forTenantDb(targetA.connectionString, { orgId: "org-shared-a" }, async (client) => {
      const schema = await describeCompanySchema(client, "org-shared-a");
      expect(schema.tables.find((t) => t.table === "orders")?.rowCount).toBe(49);

      const listed = await listOrders(client, "org-shared-a", { limit: 25 });
      expect(JSON.stringify(listed.orders)).not.toContain("SECRET");

      for (const q of BUSINESS_QUESTIONS) {
        const res = await runBusinessQuestion(client, "org-shared-a", q, 50);
        expect(JSON.stringify(res.rows)).not.toContain("SECRET");
      }
      for (const cq of COMPARISON_QUESTIONS) {
        const res = await compareDesigns(client, "org-shared-a", cq);
        expect(JSON.stringify(res.normalizedSummary.rows)).not.toContain("SECRET");
      }

      const summary = await getSalesSummary(client, "org-shared-a", {
        groupBy: "customer",
        limit: 25,
      });
      expect(JSON.stringify(summary.rows)).not.toContain("SECRET");

      // Guessed foreign order IDs (from shared peer AND dedicated enterprise DB) return identical "Order not found."
      await expect(getOrderById(client, "org-shared-a", "ORD-SHARED-C-SECRET")).rejects.toThrow(
        "Order not found."
      );
      await expect(getOrderById(client, "org-shared-a", "ORD-ENT-B-SECRET")).rejects.toThrow(
        "Order not found."
      );

      // Creating an order referencing a foreign customer fails closed
      await expect(
        createOrder(client, "org-shared-a", {
          customerId: "CUST-C-SECRET",
          items: [{ productId: "PROD-01", quantity: 1 }],
        })
      ).rejects.toThrow(/Customer not found/i);

      // Company settings read only Company A's settings
      const settingsA = await readCompanySettingsFromDb(client, "org-shared-a");
      expect(settingsA.currency).toBe("USD");
      expect(settingsA.salesThreshold).toBe("1200.00");
    });

    // Dedicated Enterprise Company B hits ONLY dedicatedDb and sees its own canary order + EUR settings
    await forTenantDb(targetB.connectionString, { orgId: "org-enterprise-b" }, async (client) => {
      const ownOrder = await getOrderById(client, "org-enterprise-b", "ORD-ENT-B-SECRET");
      expect(ownOrder.customerName).toBe("Enterprise VIP");

      const settingsB = await readCompanySettingsFromDb(client, "org-enterprise-b");
      expect(settingsB.currency).toBe("EUR");
      expect(settingsB.fiscalYearStartMonth).toBe(4);

      // Cannot see shared peer's order either
      await expect(
        getOrderById(client, "org-enterprise-b", "ORD-SHARED-C-SECRET")
      ).rejects.toThrow("Order not found.");
    });

    // Verify dedicated Company B has ZERO rows in the shared database
    await withDb(sharedDb!.connectionString, async (owner) => {
      const check = await owner.query<{ c: number }>(
        "SELECT COUNT(*)::int AS c FROM public.orders WHERE org_id = 'org-enterprise-b'"
      );
      expect(check.rows[0]?.c).toBe(0);
    });
  });

  it("blocks a query with its WHERE clause removed via forced RLS on both orders and company_settings", async () => {
    // 1. Buggy query on public.orders with NO WHERE clause
    const ordersWithoutWhere = await forTenantDb(
      sharedConnUrl,
      { orgId: "org-shared-a" },
      async (client) => {
        const res = await client.query<{ org_id: string; order_id: string }>(
          "SELECT org_id, order_id FROM public.orders"
        );
        return res.rows;
      }
    );
    expect(ordersWithoutWhere.length).toBe(49);
    expect(ordersWithoutWhere.every((r) => r.org_id === "org-shared-a")).toBe(true);
    expect(ordersWithoutWhere.some((r) => r.order_id === "ORD-SHARED-C-SECRET")).toBe(false);

    // 2. Buggy query on public.company_settings with NO WHERE clause
    const settingsWithoutWhere = await forTenantDb(
      sharedConnUrl,
      { orgId: "org-shared-a" },
      async (client) => {
        const res = await client.query<{ org_id: string; currency: string }>(
          "SELECT org_id, currency FROM public.company_settings"
        );
        return res.rows;
      }
    );
    expect(settingsWithoutWhere).toEqual([{ org_id: "org-shared-a", currency: "USD" }]);

    // 3. Cross-tenant UPDATE/INSERT into company_settings while acting as org-shared-a is blocked by RLS WITH CHECK
    await expect(
      forTenantDb(sharedConnUrl, { orgId: "org-shared-a" }, async (client) => {
        await client.query(
          `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
           VALUES ('org-shared-c', 'JPY', 1, 0)`
        );
      })
    ).rejects.toThrow(/row-level security policy/i);

    // 4. Prove the test catches the planted bug when RLS is bypassed (owner connection without WHERE)
    const bypassOrders = await withDb(sharedDb!.connectionString, async (owner) => {
      const res = await owner.query<{ order_id: string }>(
        "SELECT order_id FROM public.orders"
      );
      return res.rows.map((r) => r.order_id);
    });
    expect(bypassOrders).toContain("ORD-SHARED-C-SECRET");
  });
});
