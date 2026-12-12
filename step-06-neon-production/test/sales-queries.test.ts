import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate";
import { seedOrgFromDemo } from "../db/seed-org";
import { forTenantDb, withDb } from "../src/db/client";
import {
  BUSINESS_QUESTIONS,
  COMPARISON_QUESTIONS,
  compareDesigns,
  createOrder,
  describeCompanySchema,
  formatBusinessQuestionAsText,
  formatComparisonAsText,
  formatOrderDetailAsText,
  formatOrderListAsText,
  formatSalesSummaryAsText,
  formatSchemaAsText,
  getOrderById,
  getSalesSummary,
  listOrders,
  runBusinessQuestion,
} from "../src/sales/queries";
import { ResourceNotFoundError, ToolValidationError } from "../src/shared/errors";
import { createDisposableTestDb, type DisposableTestDb } from "./db-helper";

const REAL_MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "db", "migrations");

let testDb: DisposableTestDb | null = null;
let connectorUrl = "";

beforeAll(async () => {
  testDb = await createDisposableTestDb();
  await runMigrations(testDb.connectionString, REAL_MIGRATIONS_DIR);
  connectorUrl = await testDb.connectorConnectionString();
  await seedOrgFromDemo(testDb.connectionString, "org-alpha");
});

afterAll(async () => {
  if (testDb) {
    await testDb.drop();
  }
});

describe("Sales read & write queries as least-privilege stockroom_connector (real Postgres + RLS)", () => {
  it("describeCompanySchema returns all 5 normalized tables with keys and tenant-scoped counts", async () => {
    const schema = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      describeCompanySchema(client, "org-alpha")
    );

    expect(schema.orgId).toBe("org-alpha");
    expect(schema.tables.map((t) => t.table)).toEqual([
      "categories",
      "customers",
      "products",
      "orders",
      "order_items",
    ]);

    const byName = new Map(schema.tables.map((t) => [t.table, t]));
    expect(byName.get("categories")?.rowCount).toBe(4);
    expect(byName.get("customers")?.rowCount).toBe(10);
    expect(byName.get("products")?.rowCount).toBe(12);
    expect(byName.get("orders")?.rowCount).toBe(49);
    expect(byName.get("order_items")?.rowCount).toBe(69);

    for (const table of schema.tables) {
      expect(table.primaryKey[0]).toBe("org_id");
      for (const fk of table.foreignKeys) {
        expect(fk.columns[0]).toBe("org_id");
        expect(fk.referencesColumns[0]).toBe("org_id");
      }
    }

    const text = formatSchemaAsText(schema);
    expect(text).toContain("public.order_items (69 rows)");
    expect(text).toContain("Primary key: (org_id, order_id, product_id)");
  });

  it("isolates tenants: an unseeded company sees 0 rows across all tables and queries", async () => {
    const schema = await forTenantDb(connectorUrl, { orgId: "org-empty" }, (client) =>
      describeCompanySchema(client, "org-empty")
    );
    for (const table of schema.tables) {
      expect(table.rowCount).toBe(0);
    }
    expect(formatSchemaAsText(schema)).toContain("npm run db:seed -- org-empty");

    const rev = await forTenantDb(connectorUrl, { orgId: "org-empty" }, (client) =>
      runBusinessQuestion(client, "org-empty", "monthly_revenue")
    );
    expect(rev.rowCount).toBe(0);
    expect(formatBusinessQuestionAsText(rev)).toContain("No matching rows found for company org-empty");
  });

  it("runs all 10 fixed business questions and formats readable text tables", async () => {
    expect(BUSINESS_QUESTIONS).toHaveLength(10);

    for (const question of BUSINESS_QUESTIONS) {
      const result = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
        runBusinessQuestion(client, "org-alpha", question, 5)
      );

      expect(result.question).toBe(question);
      expect(result.orgId).toBe("org-alpha");
      expect(result.rowCount).toBeGreaterThan(0);

      const text = formatBusinessQuestionAsText(result);
      expect(text).toContain(`Question: ${question}`);
      expect(text).toContain("|");
    }

    const monthly = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      runBusinessQuestion(client, "org-alpha", "monthly_revenue")
    );
    expect(monthly.rowCount).toBe(12);
    const totalNonCancelled = monthly.rows.reduce((sum, r) => sum + Number(r.revenue), 0);
    expect(totalNonCancelled).toBeCloseTo(19673, 2);
  });

  it("compareDesigns surfaces exact 1NF, update, and delete anomalies through stockroom_connector", async () => {
    for (const question of COMPARISON_QUESTIONS) {
      const comparison = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
        compareDesigns(client, "org-alpha", question)
      );
      expect(comparison.flatSummary.rowCount).toBeGreaterThan(0);
      expect(comparison.normalizedSummary.rowCount).toBeGreaterThan(0);
      expect(comparison.anomalies.length).toBeGreaterThan(0);
      expect(formatComparisonAsText(comparison)).toContain("Differences & Anomalies");
    }
  });

  it("listOrders walks every order with keyset cursor pagination (no gaps or duplicates) and supports filters", async () => {
    const seenIds: string[] = [];
    let cursor: string | undefined;
    let pages = 0;

    do {
      const page = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
        listOrders(client, "org-alpha", { limit: 10, cursor })
      );
      pages += 1;
      for (const order of page.orders) {
        seenIds.push(order.orderId);
      }
      const text = formatOrderListAsText(page);
      expect(text).toContain("Orders for company org-alpha");
      if (page.hasMore) {
        expect(page.nextCursor).toBeTruthy();
        expect(text).toContain(page.nextCursor!);
        cursor = page.nextCursor ?? undefined;
      } else {
        expect(page.nextCursor).toBeNull();
        cursor = undefined;
      }
    } while (cursor);

    expect(pages).toBe(5);
    expect(seenIds).toHaveLength(49);
    expect(new Set(seenIds).size).toBe(49);

    // Date range + customer + product + status filters
    const filtered = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      listOrders(client, "org-alpha", {
        fromDate: "2025-07-01",
        toDate: "2025-12-31",
        customerId: "CUST-01",
        productId: "PROD-01",
      })
    );
    expect(filtered.orders.length).toBeGreaterThan(0);
    for (const o of filtered.orders) {
      expect(o.customerId).toBe("CUST-01");
      expect(o.orderDate >= "2025-07-01" && o.orderDate <= "2025-12-31").toBe(true);
    }

    const cancelled = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      listOrders(client, "org-alpha", { status: "cancelled" })
    );
    expect(cancelled.orders.length).toBeGreaterThan(0);
    expect(cancelled.orders.every((o) => o.status === "cancelled")).toBe(true);

    // Validation errors
    await expect(
      forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
        listOrders(client, "org-alpha", { fromDate: "2025-12-01", toDate: "2025-01-01" })
      )
    ).rejects.toThrow(ToolValidationError);

    await expect(
      forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
        listOrders(client, "org-alpha", { cursor: "not-valid-base64-json" })
      )
    ).rejects.toThrow(ToolValidationError);
  });

  it("getSalesSummary groups by month, product, and customer and matches business question totals", async () => {
    const byMonth = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      getSalesSummary(client, "org-alpha", { groupBy: "month" })
    );
    expect(byMonth.rowCount).toBe(12);
    expect(byMonth.totals.revenue).toBe("19673.00");
    expect(formatSalesSummaryAsText(byMonth)).toContain("$19673.00 revenue");

    const withCancelled = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      getSalesSummary(client, "org-alpha", { groupBy: "month", includeCancelled: true })
    );
    expect(withCancelled.totals.revenue).toBe("20378.00");

    const byProductH2 = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      getSalesSummary(client, "org-alpha", {
        groupBy: "product",
        fromDate: "2025-07-01",
        toDate: "2025-12-31",
        limit: 5,
      })
    );
    expect(byProductH2.rowCount).toBe(5);
    expect(Number(byProductH2.totals.revenue)).toBeGreaterThan(0);

    const byCustomer = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      getSalesSummary(client, "org-alpha", { groupBy: "customer", limit: 5 })
    );
    expect(byCustomer.rowCount).toBe(5);
    expect(byCustomer.totals.revenue).toBe("19673.00");
  });

  it("createOrder inserts header and items atomically, snapshots catalog_price, and validates strictly", async () => {
    const created = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      createOrder(client, "org-alpha", {
        customerId: "CUST-01",
        orderDate: "2026-01-15",
        status: "pending",
        items: [
          { productId: "PROD-01", quantity: 2 }, // catalog_price 159.00
          { productId: "PROD-02", quantity: 1 },
        ],
      })
    );

    expect(created.orderId).toMatch(/^ORD-2026-[A-F0-9]{8}$/);
    expect(created.customerId).toBe("CUST-01");
    expect(created.lineCount).toBe(2);
    expect(created.totalUnits).toBe(3);

    const prod01Line = created.items.find((i) => i.productId === "PROD-01");
    expect(prod01Line?.unitPrice).toBe("159.00");
    expect(prod01Line?.lineTotal).toBe("318.00");

    const text = formatOrderDetailAsText(created, "Created Order");
    expect(text).toContain(created.orderId);
    expect(text).toContain("PROD-01");

    // Verify getOrderById reads the newly created order cleanly
    const fetched = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      getOrderById(client, "org-alpha", created.orderId)
    );
    expect(fetched.orderTotal).toBe(created.orderTotal);
    expect(fetched.items).toHaveLength(2);

    // Raise catalog_price for PROD-01 later — existing order_items.unit_price must stay 159.00
    await forTenantDb(connectorUrl, { orgId: "org-alpha" }, async (client) => {
      await client.query(
        "UPDATE public.products SET catalog_price = 199.00 WHERE org_id = $1 AND product_id = 'PROD-01'",
        ["org-alpha"]
      );
    });
    const afterReprice = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      getOrderById(client, "org-alpha", created.orderId)
    );
    expect(afterReprice.items.find((i) => i.productId === "PROD-01")?.unitPrice).toBe("159.00");

    // Validation errors: duplicate productId, impossible date, missing customer, missing product
    await expect(
      forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
        createOrder(client, "org-alpha", {
          customerId: "CUST-01",
          items: [
            { productId: "PROD-01", quantity: 1 },
            { productId: "PROD-01", quantity: 2 },
          ],
        })
      )
    ).rejects.toThrow(ToolValidationError);

    await expect(
      forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
        createOrder(client, "org-alpha", {
          customerId: "CUST-01",
          orderDate: "2026-02-31",
          items: [{ productId: "PROD-01", quantity: 1 }],
        })
      )
    ).rejects.toThrow(ToolValidationError);

    await expect(
      forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
        createOrder(client, "org-alpha", {
          customerId: "CUST-DOES-NOT-EXIST",
          items: [{ productId: "PROD-01", quantity: 1 }],
        })
      )
    ).rejects.toThrow(ResourceNotFoundError);

    await expect(
      forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
        createOrder(client, "org-alpha", {
          customerId: "CUST-01",
          items: [{ productId: "PROD-DOES-NOT-EXIST", quantity: 1 }],
        })
      )
    ).rejects.toThrow(ResourceNotFoundError);
  });

  it("createOrder rolls back the order header atomically if a line item insert fails", async () => {
    const countBefore = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, async (client) => {
      const r = await client.query<{ c: number }>(
        "SELECT COUNT(*)::int AS c FROM public.orders WHERE org_id = $1",
        ["org-alpha"]
      );
      return r.rows[0]!.c;
    });

    // Install a temporary trigger that aborts inserting PROD-02 into order_items
    await withDb(testDb!.connectionString, async (owner) => {
      await owner.query(`
        CREATE OR REPLACE FUNCTION public.test_fail_prod02()
        RETURNS TRIGGER LANGUAGE plpgsql SECURITY INVOKER AS $$
        BEGIN
          IF NEW.product_id = 'PROD-02' THEN
            RAISE EXCEPTION 'simulated line item failure' USING ERRCODE = '23514';
          END IF;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER trg_test_fail_prod02
          BEFORE INSERT ON public.order_items
          FOR EACH ROW EXECUTE FUNCTION public.test_fail_prod02();
      `);
    });

    try {
      await expect(
        forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
          createOrder(client, "org-alpha", {
            customerId: "CUST-01",
            orderDate: "2026-01-20",
            items: [
              { productId: "PROD-01", quantity: 1 },
              { productId: "PROD-02", quantity: 1 },
            ],
          })
        )
      ).rejects.toThrow(/simulated line item failure/i);

      // No orphaned order header may remain in public.orders
      const countAfter = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, async (client) => {
        const r = await client.query<{ c: number }>(
          "SELECT COUNT(*)::int AS c FROM public.orders WHERE org_id = $1",
          ["org-alpha"]
        );
        return r.rows[0]!.c;
      });
      expect(countAfter).toBe(countBefore);
    } finally {
      await withDb(testDb!.connectionString, async (owner) => {
        await owner.query("DROP TRIGGER IF EXISTS trg_test_fail_prod02 ON public.order_items");
        await owner.query("DROP FUNCTION IF EXISTS public.test_fail_prod02()");
      });
    }
  });
});
