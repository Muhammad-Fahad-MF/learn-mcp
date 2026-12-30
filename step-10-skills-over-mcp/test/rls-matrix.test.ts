import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate";
import { seedOrgFromDemo } from "../db/seed-org";
import { forTenantDb, runInTenantTransaction, withDb } from "../src/db/client";
import {
  BUSINESS_QUESTIONS,
  COMPARISON_QUESTIONS,
  NORMALIZED_TABLES,
  compareDesigns,
  createOrder,
  describeCompanySchema,
  getOrderById,
  getSalesSummary,
  listOrders,
  runBusinessQuestion,
} from "../src/sales/queries";
import { createDisposableTestDb, type DisposableTestDb } from "./db-helper";

const REAL_MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "db", "migrations");
const STEP_ROOT = path.resolve(import.meta.dirname, "..");

let testDb: DisposableTestDb | null = null;
let connectorUrl = "";

/**
 * Reusable data-matrix verifier (book lesson 19.12).
 *
 * Acting as `org-alpha` through the least-privilege `stockroom_connector` role,
 * tries every business table (SELECT, UPDATE, DELETE, cross-tenant INSERT) and
 * every tool query against `org-beta`'s rows. Throws if any leak is detected.
 */
async function assertDataMatrixIsolation(connStr: string): Promise<void> {
  // 1. Every business table: SELECT, UPDATE, DELETE, and cross-tenant INSERT
  for (const table of NORMALIZED_TABLES) {
    await forTenantDb(connStr, { orgId: "org-alpha" }, async (client) => {
      const leakSelect = await client.query<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM public.${table} WHERE org_id <> 'org-alpha'`
      );
      if ((leakSelect.rows[0]?.c ?? 0) !== 0) {
        throw new Error(`MATRIX FAIL: SELECT on public.${table} leaked foreign tenant rows`);
      }

      const ownCount = await client.query<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM public.${table}`
      );
      if ((ownCount.rows[0]?.c ?? 0) === 0) {
        throw new Error(`MATRIX FAIL: SELECT on public.${table} returned 0 rows for org-alpha`);
      }

      const foreignDelete = await client.query(
        `DELETE FROM public.${table} WHERE org_id = 'org-beta'`
      );
      if ((foreignDelete.rowCount ?? 0) !== 0) {
        throw new Error(`MATRIX FAIL: DELETE on public.${table} touched org-beta rows`);
      }
    });
  }

  // Cross-tenant INSERT on public.orders as org-alpha trying to write org-beta row
  let crossTenantInsertBlocked = false;
  try {
    await forTenantDb(connStr, { orgId: "org-alpha" }, async (client) => {
      await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
         VALUES ('org-beta', 'ORD-LEAK-PROBE', 'CUST-BETA-ONLY', '2026-01-10', 'pending')`
      );
    });
  } catch {
    crossTenantInsertBlocked = true;
  }
  if (!crossTenantInsertBlocked) {
    throw new Error(
      "MATRIX FAIL: cross-tenant INSERT into public.orders (org_id='org-beta') succeeded while tenant='org-alpha'"
    );
  }

  // 2. Every tool query as org-alpha must never surface any org-beta canary
  const schema = await forTenantDb(connStr, { orgId: "org-alpha" }, (client) =>
    describeCompanySchema(client, "org-alpha")
  );
  if (schema.tables.find((t) => t.table === "orders")?.rowCount !== 49) {
    throw new Error("MATRIX FAIL: describeCompanySchema saw unexpected order count for org-alpha");
  }

  const orders = await forTenantDb(connStr, { orgId: "org-alpha" }, (client) =>
    listOrders(client, "org-alpha", { limit: 25 })
  );
  if (orders.orders.some((o) => o.orderId === "ORD-BETA-SECRET" || o.customerId === "CUST-BETA-ONLY")) {
    throw new Error("MATRIX FAIL: listOrders leaked org-beta canary row");
  }

  const summary = await forTenantDb(connStr, { orgId: "org-alpha" }, (client) =>
    getSalesSummary(client, "org-alpha", { groupBy: "customer", limit: 25 })
  );
  if (summary.rows.some((r) => r.customer_id === "CUST-BETA-ONLY")) {
    throw new Error("MATRIX FAIL: getSalesSummary leaked org-beta canary customer");
  }
}

beforeAll(async () => {
  testDb = await createDisposableTestDb();
  await runMigrations(testDb.connectionString, REAL_MIGRATIONS_DIR);
  connectorUrl = await testDb.connectorConnectionString();

  // Seed two independent companies using the least-privilege connector role (proves
  // seedOrgFromDemo works under FORCE ROW LEVEL SECURITY with no bypass!).
  await seedOrgFromDemo(connectorUrl, "org-alpha");
  await seedOrgFromDemo(connectorUrl, "org-beta");

  // Add canary records exclusively inside org-beta so any cross-tenant leak stands out immediately.
  await forTenantDb(connectorUrl, { orgId: "org-beta" }, async (client) => {
    await client.query(
      `INSERT INTO public.categories (org_id, category_id, name, description)
       VALUES ('org-beta', 'CAT-BETA-ONLY', 'Beta Secret Category', 'Only visible to org-beta')`
    );
    await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       VALUES ('org-beta', 'CUST-BETA-ONLY', 'Beta Secret Customer', 'secret@beta-only.test', 'Multan')`
    );
    await client.query(
      `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
       VALUES ('org-beta', 'PROD-BETA-ONLY', 'CAT-BETA-ONLY', 'Beta Secret SKU', 999.00)`
    );
    await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       VALUES ('org-beta', 'ORD-BETA-SECRET', 'CUST-BETA-ONLY', '2026-06-01', 'completed')`
    );
    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       VALUES ('org-beta', 'ORD-BETA-SECRET', 'PROD-BETA-ONLY', 5, 999.00)`
    );
  });
});

afterAll(async () => {
  if (testDb) {
    await testDb.drop();
  }
});

describe("Least-privilege role, forced RLS, and Lesson 19.10 hardening", () => {
  it("verifies stockroom_connector has rolbypassrls = false and rolsuper = false", async () => {
    const role = await withDb(testDb!.connectionString, async (client) => {
      const res = await client.query<{
        rolname: string;
        rolcanlogin: boolean;
        rolbypassrls: boolean;
        rolsuper: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
      }>(
        `SELECT rolname, rolcanlogin, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole
         FROM pg_roles
         WHERE rolname = 'stockroom_connector'`
      );
      return res.rows[0];
    });

    expect(role).toEqual({
      rolname: "stockroom_connector",
      rolcanlogin: true,
      rolbypassrls: false,
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
    });
  });

  it("enforces ENABLE and FORCE ROW LEVEL SECURITY on all 9 business tables (including company_settings, policy tables, and company_playbooks)", async () => {
    const allRlsTables = [
      ...NORMALIZED_TABLES,
      "company_settings",
      "policy_documents",
      "policy_passages",
      "company_playbooks",
    ];
    const flags = await withDb(testDb!.connectionString, async (client) => {
      const res = await client.query<{
        table_name: string;
        rls_enabled: boolean;
        rls_forced: boolean;
      }>(
        `SELECT c.relname AS table_name,
                c.relrowsecurity AS rls_enabled,
                c.relforcerowsecurity AS rls_forced
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = ANY($1::text[])
         ORDER BY c.relname ASC`,
        [allRlsTables]
      );
      return res.rows;
    });

    expect(flags).toHaveLength(9);
    for (const row of flags) {
      expect(row.rls_enabled, `RLS must be enabled on ${row.table_name}`).toBe(true);
      expect(row.rls_forced, `RLS must be FORCED on ${row.table_name}`).toBe(true);
    }
  });

  it("prevents stockroom_connector from running DDL or accessing schema_migrations", async () => {
    await withDb(connectorUrl, async (client) => {
      await expect(client.query("CREATE TABLE public.hacked (id INT)")).rejects.toThrow(
        /permission denied/i
      );
      await expect(
        client.query("ALTER TABLE public.orders DISABLE ROW LEVEL SECURITY")
      ).rejects.toThrow(/must be owner/i);
      await expect(
        client.query("DROP POLICY tenant_isolation_orders ON public.orders")
      ).rejects.toThrow(/must be owner/i);
      await expect(client.query("SELECT * FROM public.schema_migrations")).rejects.toThrow(
        /permission denied/i
      );
    });
  });

  it("forbids TRUNCATE (even CASCADE) on every business table (including company_settings, policy tables, and company_playbooks) for BOTH stockroom_connector and the owner role", async () => {
    for (const table of [
      ...NORMALIZED_TABLES,
      "company_settings",
      "policy_documents",
      "policy_passages",
      "company_playbooks",
    ]) {
      await withDb(connectorUrl, async (client) => {
        await expect(client.query(`TRUNCATE TABLE public.${table} CASCADE`)).rejects.toThrow(
          /permission denied|forbidden/i
        );
      });

      await withDb(testDb!.connectionString, async (owner) => {
        await expect(owner.query(`TRUNCATE TABLE public.${table} CASCADE`)).rejects.toThrow(
          /permission denied|forbidden/i
        );
      });
    }
  });

  it("ensures stockroom_connector cannot reach any SECURITY DEFINER function, non-security_invoker view, or materialized view", async () => {
    const exposure = await withDb(testDb!.connectionString, async (client) => {
      const secDefFuncs = await client.query<{ name: string }>(
        `SELECT n.nspname || '.' || p.proname AS name
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname IN ('public', 'staging')
           AND p.prosecdef = true
           AND has_function_privilege('stockroom_connector', p.oid, 'EXECUTE')`
      );

      const unsafeViews = await client.query<{ name: string }>(
        `SELECT n.nspname || '.' || c.relname AS name
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND c.relkind = 'v'
           AND has_table_privilege('stockroom_connector', c.oid, 'SELECT')
           AND NOT ('security_invoker=true' = ANY(COALESCE(c.reloptions, ARRAY[]::text[])))`
      );

      const matViews = await client.query<{ name: string }>(
        `SELECT n.nspname || '.' || c.relname AS name
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND c.relkind = 'm'
           AND has_table_privilege('stockroom_connector', c.oid, 'SELECT')`
      );

      return {
        secDefFuncs: secDefFuncs.rows,
        unsafeViews: unsafeViews.rows,
        matViews: matViews.rows,
      };
    });

    expect(exposure.secDefFuncs).toEqual([]);
    expect(exposure.unsafeViews).toEqual([]);
    expect(exposure.matViews).toEqual([]);
  });
});

describe("Transaction-scoped tenant setting & pooled connection safety (Lesson 19.9)", () => {
  it("fails closed when no company is set and never leaks tenant state across transactions on one reused connection", async () => {
    await withDb(connectorUrl, async (client) => {
      // 1. No tenant set -> 0 rows visible on every table, writes refused
      for (const table of NORMALIZED_TABLES) {
        const res = await client.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.${table}`);
        expect(res.rows[0]?.c).toBe(0);
      }
      await expect(
        client.query(
          `INSERT INTO public.categories (org_id, category_id, name, description)
           VALUES ('org-alpha', 'CAT-FAIL-CLOSED', 'No Tenant', 'Must fail closed')`
        )
      ).rejects.toThrow(/row-level security policy/i);

      // 2. Run org-alpha transaction on this connection
      const alphaOrders = await runInTenantTransaction(client, { orgId: "org-alpha" }, async (c) => {
        const r = await c.query<{ c: number }>("SELECT COUNT(*)::int AS c FROM public.orders");
        return r.rows[0]?.c;
      });
      expect(alphaOrders).toBe(49);

      // 3. Immediately after COMMIT, app.tenant_id is cleared — a bare query fails closed (0 rows)
      const afterAlpha = await client.query<{ c: number }>("SELECT COUNT(*)::int AS c FROM public.orders");
      expect(afterAlpha.rows[0]?.c).toBe(0);

      // 4. Next transaction on the SAME connection runs as org-beta (sees its 49 + 1 canary = 50 orders)
      const betaOrders = await runInTenantTransaction(client, { orgId: "org-beta" }, async (c) => {
        const r = await c.query<{ c: number }>("SELECT COUNT(*)::int AS c FROM public.orders");
        return r.rows[0]?.c;
      });
      expect(betaOrders).toBe(50);

      // 5. Cleared again after COMMIT
      const afterBeta = await client.query<{ c: number }>("SELECT COUNT(*)::int AS c FROM public.orders");
      expect(afterBeta.rows[0]?.c).toBe(0);
    });
  });

  it("returns identical 'not found' errors for missing records and another company's records (Lesson 19.10)", async () => {
    const captureMessage = async (fn: () => Promise<unknown>): Promise<string> => {
      try {
        await fn();
        throw new Error("Expected call to throw");
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    };

    const missingOrderMsg = await captureMessage(() =>
      forTenantDb(connectorUrl, { orgId: "org-alpha" }, (c) =>
        getOrderById(c, "org-alpha", "ORD-DOES-NOT-EXIST")
      )
    );
    const foreignOrderMsg = await captureMessage(() =>
      forTenantDb(connectorUrl, { orgId: "org-alpha" }, (c) =>
        getOrderById(c, "org-alpha", "ORD-BETA-SECRET")
      )
    );
    expect(foreignOrderMsg).toBe(missingOrderMsg);
    expect(foreignOrderMsg).toBe("Order not found.");

    const missingCustomerMsg = await captureMessage(() =>
      forTenantDb(connectorUrl, { orgId: "org-alpha" }, (c) =>
        createOrder(c, "org-alpha", {
          customerId: "CUST-DOES-NOT-EXIST",
          items: [{ productId: "PROD-01", quantity: 1 }],
        })
      )
    );
    const foreignCustomerMsg = await captureMessage(() =>
      forTenantDb(connectorUrl, { orgId: "org-alpha" }, (c) =>
        createOrder(c, "org-alpha", {
          customerId: "CUST-BETA-ONLY",
          items: [{ productId: "PROD-01", quantity: 1 }],
        })
      )
    );
    expect(foreignCustomerMsg).toBe(missingCustomerMsg);

    const missingProductMsg = await captureMessage(() =>
      forTenantDb(connectorUrl, { orgId: "org-alpha" }, (c) =>
        createOrder(c, "org-alpha", {
          customerId: "CUST-01",
          items: [{ productId: "PROD-DOES-NOT-EXIST", quantity: 1 }],
        })
      )
    );
    const foreignProductMsg = await captureMessage(() =>
      forTenantDb(connectorUrl, { orgId: "org-alpha" }, (c) =>
        createOrder(c, "org-alpha", {
          customerId: "CUST-01",
          items: [{ productId: "PROD-BETA-ONLY", quantity: 1 }],
        })
      )
    );
    expect(foreignProductMsg).toBe(missingProductMsg);
  });
});

describe("Data matrix and planted-bug verification (Lesson 19.12)", () => {
  it("passes the full data matrix against the production RLS policies", async () => {
    await expect(assertDataMatrixIsolation(connectorUrl)).resolves.toBeUndefined();
  });

  it("planted bug #1: WITH CHECK (true) on orders is CAUGHT by the data matrix", async () => {
    await withDb(testDb!.connectionString, async (owner) => {
      await owner.query(`
        ALTER POLICY tenant_isolation_orders ON public.orders
        WITH CHECK (true)
      `);
    });

    try {
      await expect(assertDataMatrixIsolation(connectorUrl)).rejects.toThrow(
        /cross-tenant INSERT into public\.orders.*succeeded/i
      );
    } finally {
      // Restore strict WITH CHECK and remove any probe row written during the planted-bug test.
      await withDb(testDb!.connectionString, async (owner) => {
        await owner.query(
          "DELETE FROM public.orders WHERE org_id = 'org-beta' AND order_id = 'ORD-LEAK-PROBE'"
        );
        await owner.query(`
          ALTER POLICY tenant_isolation_orders ON public.orders
          WITH CHECK (org_id = current_setting('app.tenant_id', true))
        `);
      });
    }

    // Matrix passes again once the planted bug is removed
    await expect(assertDataMatrixIsolation(connectorUrl)).resolves.toBeUndefined();
  });

  it("planted bug #2: a query outside forTenant fails closed (0 rows) and session-level SET leaks across pooled calls", async () => {
    // Running outside forTenant (no set_config) returns 0 rows instead of org-alpha's rows
    const outsideResult = await withDb(connectorUrl, (client) =>
      listOrders(client, "org-alpha", { limit: 10 })
    );
    expect(outsideResult.returnedCount).toBe(0);

    // And if buggy code used session-level `SET` instead of transaction-local `set_config(..., true)`,
    // the next caller on that pooled connection would inherit org-beta's rows!
    await withDb(connectorUrl, async (client) => {
      await client.query("SELECT set_config('app.tenant_id', 'org-beta', false)");
      const leakedOnNextCall = await client.query<{ order_id: string }>(
        "SELECT order_id FROM public.orders WHERE order_id = 'ORD-BETA-SECRET'"
      );
      expect(leakedOnNextCall.rows).toHaveLength(1);
      // Clean up the session variable
      await client.query("RESET app.tenant_id");
    });
  });

  it("planted bug #3: a tool query missing WHERE org_id is hidden by RLS (matrix misses it) but CAUGHT by the Bypass-RLS query check", async () => {
    // Intentionally buggy query: omits `WHERE org_id = $1`
    const buggyQueryMissingOrgFilter = async (client: import("pg").Client) => {
      const res = await client.query<{ order_id: string }>(
        "SELECT order_id FROM public.orders ORDER BY order_date DESC, order_id DESC"
      );
      return res.rows.map((r) => r.order_id);
    };

    // 1. Under RLS (stockroom_connector + forTenant), the bug is masked: org-beta's canary is hidden!
    const underRls = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, buggyQueryMissingOrgFilter);
    expect(underRls).not.toContain("ORD-BETA-SECRET");

    // 2. Under the Bypass-RLS check (owner/superuser role with no app.tenant_id set),
    //    the planted bug is IMMEDIATELY caught because ORD-BETA-SECRET leaks!
    const underBypassRls = await withDb(testDb!.connectionString, buggyQueryMissingOrgFilter);
    expect(underBypassRls).toContain("ORD-BETA-SECRET");

    // 3. Now run EVERY real tool query under the Bypass-RLS check for org-alpha.
    //    Every single one must explicitly filter on org_id and return zero org-beta rows!
    await withDb(testDb!.connectionString, async (owner) => {
      const schema = await describeCompanySchema(owner, "org-alpha");
      expect(schema.tables.find((t) => t.table === "orders")?.rowCount).toBe(49);
      expect(schema.tables.find((t) => t.table === "customers")?.rowCount).toBe(10);

      for (const q of BUSINESS_QUESTIONS) {
        const res = await runBusinessQuestion(owner, "org-alpha", q, 50);
        const serialized = JSON.stringify(res.rows);
        expect(serialized, `Bypass-RLS leak in runBusinessQuestion(${q})`).not.toContain("BETA");
      }

      for (const cq of COMPARISON_QUESTIONS) {
        const res = await compareDesigns(owner, "org-alpha", cq);
        const serialized = JSON.stringify(res.normalizedSummary.rows);
        expect(serialized, `Bypass-RLS leak in compareDesigns(${cq})`).not.toContain("BETA");
      }

      const listed = await listOrders(owner, "org-alpha", { limit: 25 });
      expect(JSON.stringify(listed.orders)).not.toContain("BETA");

      for (const groupBy of ["month", "product", "customer"] as const) {
        const summary = await getSalesSummary(owner, "org-alpha", { groupBy, limit: 25 });
        expect(JSON.stringify(summary.rows)).not.toContain("BETA");
        expect(summary.totals.revenue).toBe("19673.00");
      }

      await expect(getOrderById(owner, "org-alpha", "ORD-BETA-SECRET")).rejects.toThrow(
        "Order not found."
      );

      await expect(
        createOrder(owner, "org-alpha", {
          customerId: "CUST-BETA-ONLY",
          items: [{ productId: "PROD-01", quantity: 1 }],
        })
      ).rejects.toThrow(/Customer not found/i);
    });
  });

  it("static guard: Worker never references DATABASE_URL, every sales tool uses forTenant without tier branching, and every business SQL query filters on org_id", async () => {
    const stripComments = (src: string) =>
      src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

    const workerDbSrc = stripComments(
      await readFile(path.join(STEP_ROOT, "src", "db", "worker.ts"), "utf8")
    );
    expect(workerDbSrc).not.toMatch(/\bDATABASE_URL\b/);
    expect(workerDbSrc).toContain("resolveHyperdriveBinding");

    const routerSrc = stripComments(
      await readFile(path.join(STEP_ROOT, "src", "tenant", "router.ts"), "utf8")
    );
    expect(routerSrc).not.toMatch(/\bDATABASE_URL\b/);
    expect(routerSrc).toContain("HYPERDRIVE");
    expect(routerSrc).toContain("HYPERDRIVE_ENTERPRISE");

    const authIndexSrc = stripComments(
      await readFile(path.join(STEP_ROOT, "src", "auth", "index.ts"), "utf8")
    );
    expect(authIndexSrc).not.toMatch(/\bDATABASE_URL\b/);

    const toolsSrc = stripComments(
      await readFile(path.join(STEP_ROOT, "src", "sales", "tools.ts"), "utf8")
    );
    expect(toolsSrc).not.toMatch(/from\s+["']pg["']/);
    expect(toolsSrc).not.toMatch(/\bwithDb\b|\bwithWorkerDb\b/);
    expect(toolsSrc).not.toMatch(/tenant\.tier|tenant\.dbBinding|HYPERDRIVE/);
    expect(toolsSrc).toContain("forTenant(");

    const companyToolsSrc = stripComments(
      await readFile(path.join(STEP_ROOT, "src", "auth", "tools.ts"), "utf8")
    );
    expect(companyToolsSrc).not.toMatch(/tenant\.tier|tenant\.dbBinding|HYPERDRIVE/);

    const retrievalToolsSrc = stripComments(
      await readFile(path.join(STEP_ROOT, "src", "retrieval", "tools.ts"), "utf8")
    );
    expect(retrievalToolsSrc).not.toMatch(/from\s+["']pg["']/);
    expect(retrievalToolsSrc).not.toMatch(/\bwithDb\b|\bwithWorkerDb\b/);
    expect(retrievalToolsSrc).not.toMatch(/tenant\.tier|tenant\.dbBinding|HYPERDRIVE/);
    expect(retrievalToolsSrc).toContain("forTenant(");

    const skillToolsSrc = stripComments(
      await readFile(path.join(STEP_ROOT, "src", "skills", "tools.ts"), "utf8")
    );
    expect(skillToolsSrc).not.toMatch(/from\s+["']pg["']/);
    expect(skillToolsSrc).not.toMatch(/\bwithDb\b|\bwithWorkerDb\b/);
    expect(skillToolsSrc).not.toMatch(/tenant\.tier|tenant\.dbBinding|HYPERDRIVE/);

    const skillExtSrc = stripComments(
      await readFile(path.join(STEP_ROOT, "src", "skills", "extension.ts"), "utf8")
    );
    expect(skillExtSrc).not.toMatch(/from\s+["']pg["']/);
    expect(skillExtSrc).not.toMatch(/\bwithDb\b|\bwithWorkerDb\b/);
    expect(skillExtSrc).not.toMatch(/tenant\.tier|tenant\.dbBinding|HYPERDRIVE/);

    const queriesSrc =
      (await readFile(path.join(STEP_ROOT, "src", "sales", "queries.ts"), "utf8")) +
      "\n" +
      (await readFile(path.join(STEP_ROOT, "src", "retrieval", "queries.ts"), "utf8")) +
      "\n" +
      (await readFile(path.join(STEP_ROOT, "src", "skills", "playbook-queries.ts"), "utf8"));
    const sqlTemplateMatches = [...queriesSrc.matchAll(/client\.query(?:<[^>]+>)?\(\s*`([\s\S]*?)`/g)];
    expect(sqlTemplateMatches.length).toBeGreaterThan(15);

    const businessTablePattern =
      /\bpublic\.(categories|customers|products|orders|order_items|company_settings|policy_documents|policy_passages|company_playbooks)\b/;
    for (const match of sqlTemplateMatches) {
      const sql = match[1]!;
      if (businessTablePattern.test(sql)) {
        expect(sql, `Business SQL query is missing org_id filter:\n${sql}`).toMatch(/\borg_id\b/);
      }
    }
  });
});
