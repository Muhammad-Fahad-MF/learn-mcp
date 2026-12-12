import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate";
import { seedOrgFromDemo } from "../db/seed-org";
import { withDb } from "../src/db/client";
import {
  BUSINESS_QUESTIONS,
  COMPARISON_QUESTIONS,
  compareDesigns,
  describeCompanySchema,
  formatBusinessQuestionAsText,
  formatComparisonAsText,
  formatSchemaAsText,
  runBusinessQuestion,
} from "../src/sales/queries";
import { createDisposableTestDb, type DisposableTestDb } from "./db-helper";

const REAL_MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "db", "migrations");

let testDb: DisposableTestDb | null = null;

beforeAll(async () => {
  testDb = await createDisposableTestDb();
  await runMigrations(testDb.connectionString, REAL_MIGRATIONS_DIR);
  await seedOrgFromDemo(testDb.connectionString, "org-alpha");
});

afterAll(async () => {
  if (testDb) {
    await testDb.drop();
  }
});

describe("Sales read-only queries against real local Postgres", () => {
  it("describeCompanySchema returns all 5 normalized tables with keys and tenant-scoped counts", async () => {
    const schema = await withDb(testDb!.connectionString, (client) =>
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
    const schema = await withDb(testDb!.connectionString, (client) =>
      describeCompanySchema(client, "org-empty")
    );
    for (const table of schema.tables) {
      expect(table.rowCount).toBe(0);
    }
    expect(formatSchemaAsText(schema)).toContain("npm run db:seed -- org-empty");

    const rev = await withDb(testDb!.connectionString, (client) =>
      runBusinessQuestion(client, "org-empty", "monthly_revenue")
    );
    expect(rev.rowCount).toBe(0);
    expect(formatBusinessQuestionAsText(rev)).toContain("No matching rows found for company org-empty");
  });

  it("runs all 10 fixed business questions and formats readable text tables", async () => {
    expect(BUSINESS_QUESTIONS).toHaveLength(10);

    for (const question of BUSINESS_QUESTIONS) {
      const result = await withDb(testDb!.connectionString, (client) =>
        runBusinessQuestion(client, "org-alpha", question, 5)
      );

      expect(result.question).toBe(question);
      expect(result.orgId).toBe("org-alpha");
      expect(result.rowCount).toBeGreaterThan(0);

      const text = formatBusinessQuestionAsText(result);
      expect(text).toContain(`Question: ${question}`);
      expect(text).toContain("|");
    }

    const monthly = await withDb(testDb!.connectionString, (client) =>
      runBusinessQuestion(client, "org-alpha", "monthly_revenue")
    );
    expect(monthly.rowCount).toBe(12);
    const totalNonCancelled = monthly.rows.reduce(
      (sum, r) => sum + Number(r.revenue),
      0
    );
    expect(totalNonCancelled).toBeCloseTo(19673, 2);

    const priceImpact = await withDb(testDb!.connectionString, (client) =>
      runBusinessQuestion(client, "org-alpha", "price_change_impact")
    );
    expect(priceImpact.rows.some((r) => r.product_id === "PROD-01")).toBe(true);
  });

  it("compareDesigns surfaces exact 1NF, update, and delete anomalies across all 4 comparisons", async () => {
    for (const question of COMPARISON_QUESTIONS) {
      const comparison = await withDb(testDb!.connectionString, (client) =>
        compareDesigns(client, "org-alpha", question)
      );

      expect(comparison.flatSummary.rowCount).toBeGreaterThan(0);
      expect(comparison.normalizedSummary.rowCount).toBeGreaterThan(0);
      expect(comparison.anomalies.length).toBeGreaterThan(0);

      const text = formatComparisonAsText(comparison);
      expect(text).toContain("Differences & Anomalies");
      expect(text).toContain("staging.flat_sales");
    }

    const byProduct = await withDb(testDb!.connectionString, (client) =>
      compareDesigns(client, "org-alpha", "revenue_by_product")
    );
    expect(byProduct.flatSummary.rowCount).toBeGreaterThan(byProduct.normalizedSummary.rowCount);
    expect(byProduct.normalizedSummary.rowCount).toBe(11);
    expect(
      byProduct.normalizedSummary.rows.every((r) => !String(r.product_id).includes(","))
    ).toBe(true);

    const byCategory = await withDb(testDb!.connectionString, (client) =>
      compareDesigns(client, "org-alpha", "revenue_by_category")
    );
    expect(byCategory.flatSummary.rowCount).toBeGreaterThan(4);
    expect(byCategory.normalizedSummary.rowCount).toBe(4);

    const cities = await withDb(testDb!.connectionString, (client) =>
      compareDesigns(client, "org-alpha", "customer_cities")
    );
    const ayeshaFlat = cities.flatSummary.rows.find((r) => r.customer_id === "CUST-01");
    expect(Number(ayeshaFlat?.distinct_cities)).toBe(2);
    const ayeshaNorm = cities.normalizedSummary.rows.find((r) => r.customer_id === "CUST-01");
    expect(ayeshaNorm?.cities).toBe("Islamabad");
  });
});
