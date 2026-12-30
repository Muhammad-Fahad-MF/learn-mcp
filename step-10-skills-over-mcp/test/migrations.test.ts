import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate";
import { seedOrgFromDemo } from "../db/seed-org";
import { withDb } from "../src/db/client";
import { createDisposableTestDb, type DisposableTestDb } from "./db-helper";

let testDb: DisposableTestDb | null = null;
let tempMigrationsDir = "";

beforeAll(async () => {
  testDb = await createDisposableTestDb();
  tempMigrationsDir = await mkdtemp(path.join(os.tmpdir(), "learn-mcp-step10-mig-"));
});

afterAll(async () => {
  if (tempMigrationsDir) {
    await rm(tempMigrationsDir, { recursive: true, force: true });
  }
  if (testDb) {
    await testDb.drop();
  }
});

describe("Postgres connection and migration runner (real local Postgres)", () => {
  it("withDb runs a parameterized query against the test-owned database", async () => {
    const sum = await withDb(testDb!.connectionString, async (client) => {
      const res = await client.query<{ total: number }>("SELECT $1::int + $2::int AS total", [2, 3]);
      return res.rows[0]?.total;
    });
    expect(sum).toBe(5);
  });

  it("applies numbered migrations in order, records them, and stays idempotent", async () => {
    await writeFile(
      path.join(tempMigrationsDir, "001_init.sql"),
      "CREATE TABLE items (id INT PRIMARY KEY, label TEXT NOT NULL);",
      "utf8"
    );
    await writeFile(
      path.join(tempMigrationsDir, "002_seed.sql"),
      "INSERT INTO items (id, label) VALUES (1, 'first'), (2, 'second');",
      "utf8"
    );

    const firstRun = await runMigrations(testDb!.connectionString, tempMigrationsDir);
    expect(firstRun.applied).toEqual(["001_init.sql", "002_seed.sql"]);
    expect(firstRun.skipped).toEqual([]);

    const secondRun = await runMigrations(testDb!.connectionString, tempMigrationsDir);
    expect(secondRun.applied).toEqual([]);
    expect(secondRun.skipped).toEqual(["001_init.sql", "002_seed.sql"]);

    const rows = await withDb(testDb!.connectionString, async (client) => {
      const res = await client.query<{ id: number; label: string }>(
        "SELECT id, label FROM items ORDER BY id ASC"
      );
      return res.rows;
    });
    expect(rows).toEqual([
      { id: 1, label: "first" },
      { id: 2, label: "second" },
    ]);
  });

  it("rejects edits to an already-applied migration (checksum drift)", async () => {
    await writeFile(
      path.join(tempMigrationsDir, "001_init.sql"),
      "CREATE TABLE items (id INT PRIMARY KEY, label TEXT NOT NULL, extra INT);",
      "utf8"
    );

    await expect(runMigrations(testDb!.connectionString, tempMigrationsDir)).rejects.toThrow(
      /modified after being applied/i
    );

    // Restore original file so later tests can run cleanly
    await writeFile(
      path.join(tempMigrationsDir, "001_init.sql"),
      "CREATE TABLE items (id INT PRIMARY KEY, label TEXT NOT NULL);",
      "utf8"
    );
  });

  it("rolls back a failing migration cleanly without recording it in schema_migrations", async () => {
    await writeFile(
      path.join(tempMigrationsDir, "003_broken.sql"),
      "INSERT INTO items (id, label) VALUES (3, 'partial');\nSELECT * FROM table_that_does_not_exist;",
      "utf8"
    );

    await expect(runMigrations(testDb!.connectionString, tempMigrationsDir)).rejects.toThrow(
      /003_broken\.sql failed/i
    );

    const state = await withDb(testDb!.connectionString, async (client) => {
      const itemCount = await client.query<{ count: string }>("SELECT COUNT(*) AS count FROM items");
      const recorded = await client.query<{ filename: string }>(
        "SELECT filename FROM public.schema_migrations ORDER BY filename ASC"
      );
      return {
        itemCount: Number(itemCount.rows[0]?.count ?? 0),
        recorded: recorded.rows.map((r) => r.filename),
      };
    });

    expect(state.itemCount).toBe(2);
    expect(state.recorded).toEqual(["001_init.sql", "002_seed.sql"]);
  });
});

describe("project db/migrations/ (001_staging_flat_sales.sql)", () => {
  let projectDb: DisposableTestDb | null = null;

  beforeAll(async () => {
    projectDb = await createDisposableTestDb();
  });

  afterAll(async () => {
    if (projectDb) {
      await projectDb.drop();
    }
  });

  it("applies 001..010 migrations cleanly, stays idempotent, and loads 12 months of sales with multi-product rows", async () => {
    const first = await runMigrations(projectDb!.connectionString);
    expect(first.applied).toEqual([
      "001_staging_flat_sales.sql",
      "002_normalize_1nf.sql",
      "003_normalize_2nf.sql",
      "004_normalize_3nf.sql",
      "005_connector_role_and_grants.sql",
      "006_row_level_security.sql",
      "007_company_settings.sql",
      "008_pgvector_and_policies.sql",
      "009_vector_indexes.sql",
      "010_company_playbooks.sql",
    ]);

    const second = await runMigrations(projectDb!.connectionString);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(first.applied);

    const stats = await withDb(projectDb!.connectionString, async (client) => {
      const summary = await client.query<{
        rows: number;
        months: number;
        bad_totals: number;
        multi_product_rows: number;
      }>(`
        SELECT
          COUNT(*)::int AS rows,
          COUNT(DISTINCT DATE_TRUNC('month', order_date))::int AS months,
          COUNT(*) FILTER (WHERE line_total <> unit_price * quantity)::int AS bad_totals,
          COUNT(*) FILTER (WHERE product_id LIKE '%,%')::int AS multi_product_rows
        FROM staging.flat_sales
      `);
      return summary.rows[0];
    });

    expect(stats?.rows).toBe(64);
    expect(stats?.months).toBe(12);
    expect(stats?.bad_totals).toBe(0);
    expect(stats?.multi_product_rows).toBe(4);
  });

  it("exhibits update, insert, and delete anomalies in staging.flat_sales", async () => {
    await withDb(projectDb!.connectionString, async (client) => {
      // Update anomaly: CUST-01 has conflicting cities across rows
      const split = await client.query<{ cities: string[] }>(
        `SELECT ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS cities
         FROM staging.flat_sales WHERE customer_id = 'CUST-01'`
      );
      expect(split.rows[0]?.cities).toEqual(["Islamabad", "Lahore"]);

      // Insert anomaly: cannot add a new product without an order/customer
      await client.query("BEGIN");
      await expect(
        client.query(
          `INSERT INTO staging.flat_sales (product_id, product_name, category_name, category_description, unit_price)
           VALUES ('PROD-13', 'Digital Warehouse Scale', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 310.00)`
        )
      ).rejects.toThrow(/null value in column "order_id".*violates not-null constraint/i);
      await client.query("ROLLBACK");

      // Delete anomaly: deleting ORD-2025-048 erases CUST-10 and PROD-12 entirely
      await client.query("BEGIN");
      await client.query("DELETE FROM staging.flat_sales WHERE order_id = 'ORD-2025-048'");
      const afterDelete = await client.query<{ cust10: number; prod12: number }>(
        `SELECT
           COUNT(*) FILTER (WHERE customer_id = 'CUST-10')::int AS cust10,
           COUNT(*) FILTER (WHERE product_id = 'PROD-12')::int AS prod12
         FROM staging.flat_sales`
      );
      expect(afterDelete.rows[0]).toEqual({ cust10: 0, prod12: 0 });
      await client.query("ROLLBACK");
    });
  });

  it("normalizes 1NF -> 2NF -> 3NF with exact revenue parity, single city per customer, and historical unit_price preserved", async () => {
    const summary = await withDb(projectDb!.connectionString, async (client) => {
      const counts = await client.query<{
        flat_rows: number;
        nf1_rows: number;
        categories: number;
        customers: number;
        products: number;
        orders: number;
        order_items: number;
      }>(`
        SELECT
          (SELECT COUNT(*)::int FROM staging.flat_sales) AS flat_rows,
          (SELECT COUNT(*)::int FROM staging.sales_1nf) AS nf1_rows,
          (SELECT COUNT(*)::int FROM public.categories WHERE org_id = 'demo') AS categories,
          (SELECT COUNT(*)::int FROM public.customers WHERE org_id = 'demo') AS customers,
          (SELECT COUNT(*)::int FROM public.products WHERE org_id = 'demo') AS products,
          (SELECT COUNT(*)::int FROM public.orders WHERE org_id = 'demo') AS orders,
          (SELECT COUNT(*)::int FROM public.order_items WHERE org_id = 'demo') AS order_items
      `);

      const totals = await client.query<{
        flat_total: string;
        nf1_total: string;
        nf3_total: string;
      }>(`
        SELECT
          (SELECT SUM(line_total)::text FROM staging.flat_sales) AS flat_total,
          (SELECT SUM(unit_price * quantity)::text FROM staging.sales_1nf) AS nf1_total,
          (SELECT SUM(unit_price * quantity)::text FROM public.order_items WHERE org_id = 'demo') AS nf3_total
      `);

      const cust01 = await client.query<{ city: string }>(
        "SELECT city FROM public.customers WHERE org_id = 'demo' AND customer_id = 'CUST-01'"
      );

      const prod01Catalog = await client.query<{ catalog_price: string }>(
        "SELECT catalog_price::text FROM public.products WHERE org_id = 'demo' AND product_id = 'PROD-01'"
      );

      const prod01History = await client.query<{ half: string; prices: string[] }>(`
        SELECT
          CASE WHEN o.order_date < '2025-07-01' THEN 'H1' ELSE 'H2' END AS half,
          ARRAY_AGG(DISTINCT oi.unit_price::text ORDER BY oi.unit_price::text) AS prices
        FROM public.order_items oi
        JOIN public.orders o
          ON o.org_id = oi.org_id AND o.order_id = oi.order_id
        WHERE oi.org_id = 'demo' AND oi.product_id = 'PROD-01'
        GROUP BY half
        ORDER BY half
      `);

      return {
        counts: counts.rows[0],
        totals: totals.rows[0],
        cust01City: cust01.rows[0]?.city,
        prod01Catalog: prod01Catalog.rows[0]?.catalog_price,
        prod01History: prod01History.rows,
      };
    });

    expect(summary.counts).toEqual({
      flat_rows: 64,
      nf1_rows: 69,
      categories: 4,
      customers: 10,
      products: 12,
      orders: 49,
      order_items: 69,
    });
    expect(summary.totals?.nf1_total).toBe(summary.totals?.flat_total);
    expect(summary.totals?.nf3_total).toBe(summary.totals?.flat_total);
    expect(summary.cust01City).toBe("Islamabad");
    expect(summary.prod01Catalog).toBe("159.00");
    expect(summary.prod01History).toEqual([
      { half: "H1", prices: ["149.00"] },
      { half: "H2", prices: ["159.00"] },
    ]);
  });

  it("enforces CHECK, UNIQUE, ON DELETE RESTRICT, and multi-tenant composite foreign keys", async () => {
    await withDb(projectDb!.connectionString, async (client) => {
      // CHECK (quantity > 0)
      await client.query("BEGIN");
      await expect(
        client.query(
          `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ('demo', 'ORD-2025-003', 'PROD-01', 0, 149.00)`
        )
      ).rejects.toThrow(/check constraint/i);
      await client.query("ROLLBACK");

      // CHECK (unit_price >= 0)
      await client.query("BEGIN");
      await expect(
        client.query(
          `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ('demo', 'ORD-2025-003', 'PROD-01', 1, -10.00)`
        )
      ).rejects.toThrow(/check constraint/i);
      await client.query("ROLLBACK");

      // CHECK (status IN (...))
      await client.query("BEGIN");
      await expect(
        client.query(
          `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
           VALUES ('demo', 'ORD-BAD-STATUS', 'CUST-01', '2025-12-30', 'bogus')`
        )
      ).rejects.toThrow(/check constraint/i);
      await client.query("ROLLBACK");

      // UNIQUE (org_id, email) refuses duplicate within same org, allows same email in another org
      await client.query("BEGIN");
      await expect(
        client.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           VALUES ('demo', 'CUST-DUP', 'Duplicate Email', 'ayesha@crescentgoods.pk', 'Lahore')`
        )
      ).rejects.toThrow(/unique constraint/i);
      await client.query("ROLLBACK");

      await client.query("BEGIN");
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ('org-other', 'CUST-01', 'Ayesha Other Co', 'ayesha@crescentgoods.pk', 'Lahore')`
      );
      await client.query("ROLLBACK");

      // Multi-tenant composite FK: org-other cannot create an order pointing at demo's customer
      await client.query("BEGIN");
      await expect(
        client.query(
          `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
           VALUES ('org-other', 'ORD-CROSS-TENANT', 'CUST-01', '2025-12-30', 'pending')`
        )
      ).rejects.toThrow(/foreign key constraint/i);
      await client.query("ROLLBACK");

      // ON DELETE RESTRICT: deleting a customer who has orders is refused
      await client.query("BEGIN");
      await expect(
        client.query("DELETE FROM public.customers WHERE org_id = 'demo' AND customer_id = 'CUST-01'")
      ).rejects.toThrow(/foreign key constraint/i);
      await client.query("ROLLBACK");
    });
  });

  it("seedOrgFromDemo copies demo sales data into a target company idempotently", async () => {
    const first = await seedOrgFromDemo(projectDb!.connectionString, "org-acme");
    expect(first.inserted).toEqual({
      categories: 4,
      customers: 10,
      products: 12,
      orders: 49,
      order_items: 69,
    });

    const second = await seedOrgFromDemo(projectDb!.connectionString, "org-acme");
    expect(second.inserted).toEqual({
      categories: 0,
      customers: 0,
      products: 0,
      orders: 0,
      order_items: 0,
    });
  });
});
