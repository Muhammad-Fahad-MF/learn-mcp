import path from "node:path";
import { Client } from "pg";
import { runMigrationsAcrossDatabases } from "../db/migrate-all.ts";
import { seedOrgFromDemo } from "../db/seed-org.ts";
import { setConnectorRolePassword } from "../db/set-connector-password.ts";
import { forTenantDb } from "../src/db/client.ts";
import { upsertCompanySettingsInDb } from "../src/company/settings-queries.ts";
import {
  resolveTestAdminUrl,
  TEST_CONNECTOR_PASSWORD,
  WORKER_ENTERPRISE_DB_NAME,
  WORKER_SHARED_DB_NAME,
} from "./db-helper.ts";

const REAL_MIGRATIONS_DIR = path.resolve(import.meta.dirname, "..", "db", "migrations");

async function dropDatabaseIfExists(admin: Client, dbName: string): Promise<void> {
  await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
}

function dbUrl(adminUrl: string, dbName: string, asConnector = false): string {
  const parsed = new URL(adminUrl);
  parsed.pathname = `/${dbName}`;
  if (asConnector) {
    parsed.username = "stockroom_connector";
    parsed.password = TEST_CONNECTOR_PASSWORD;
  }
  return parsed.toString();
}

/**
 * Vitest global setup for Step 07.
 *
 * Creates two disposable local Postgres databases before the Worker pool starts:
 *   1. `learn_mcp_step07_worker_shared`     -> bound to `env.HYPERDRIVE`
 *   2. `learn_mcp_step07_worker_enterprise` -> bound to `env.HYPERDRIVE_ENTERPRISE`
 *
 * Applies all numbered migrations (`001`..`007`) to BOTH databases in one run,
 * configures `stockroom_connector` (NOBYPASSRLS), and seeds distinct canary
 * records for two shared-tier companies (`org-shared-a`, `org-shared-c`) and one
 * dedicated enterprise company (`org-enterprise-b`).
 *
 * Tears both databases down cleanly after all tests complete.
 */
export default async function globalSetup() {
  const adminUrl = resolveTestAdminUrl();
  const admin = new Client({ connectionString: adminUrl });
  admin.on("error", (err) => {
    console.error("Global setup Postgres client error:", err.message);
  });

  await admin.connect();
  try {
    await dropDatabaseIfExists(admin, WORKER_SHARED_DB_NAME);
    await dropDatabaseIfExists(admin, WORKER_ENTERPRISE_DB_NAME);
    await admin.query(`CREATE DATABASE "${WORKER_SHARED_DB_NAME}"`);
    await admin.query(`CREATE DATABASE "${WORKER_ENTERPRISE_DB_NAME}"`);
  } finally {
    await admin.end().catch(() => {});
  }

  const sharedOwnerUrl = dbUrl(adminUrl, WORKER_SHARED_DB_NAME, false);
  const enterpriseOwnerUrl = dbUrl(adminUrl, WORKER_ENTERPRISE_DB_NAME, false);

  await runMigrationsAcrossDatabases(
    [
      { name: "worker-shared", connectionString: sharedOwnerUrl },
      { name: "worker-enterprise", connectionString: enterpriseOwnerUrl },
    ],
    REAL_MIGRATIONS_DIR
  );

  // Set cluster-wide password for the least-privilege `stockroom_connector` role.
  await setConnectorRolePassword(sharedOwnerUrl, TEST_CONNECTOR_PASSWORD);

  const sharedConnUrl = dbUrl(adminUrl, WORKER_SHARED_DB_NAME, true);
  const enterpriseConnUrl = dbUrl(adminUrl, WORKER_ENTERPRISE_DB_NAME, true);

  // Seed shared-tier Company A on the shared DB
  await seedOrgFromDemo(sharedConnUrl, "org-shared-a");
  await forTenantDb(sharedConnUrl, { orgId: "org-shared-a" }, async (client) => {
    await client.query(
      `INSERT INTO public.categories (org_id, category_id, name, description)
       VALUES ('org-shared-a', 'CAT-A-ONLY', 'Alpha Shared Category', 'Shared A only')`
    );
    await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       VALUES ('org-shared-a', 'CUST-A-ONLY', 'Alpha Shared Customer', 'alpha@shared-a.test', 'Lahore')`
    );
    await client.query(
      `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
       VALUES ('org-shared-a', 'PROD-A-ONLY', 'CAT-A-ONLY', 'Alpha Shared SKU', 125.00)`
    );
    await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       VALUES ('org-shared-a', 'ORD-SHARED-A-ONLY', 'CUST-A-ONLY', '2026-07-01', 'completed')`
    );
    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       VALUES ('org-shared-a', 'ORD-SHARED-A-ONLY', 'PROD-A-ONLY', 2, 125.00)`
    );
    await upsertCompanySettingsInDb(client, "org-shared-a", {
      currency: "USD",
      fiscalYearStartMonth: 1,
      salesThreshold: 1500,
    });
  });

  // Seed shared-tier Company C on the SAME shared DB (proves RLS isolates shared peers)
  await seedOrgFromDemo(sharedConnUrl, "org-shared-c");
  await forTenantDb(sharedConnUrl, { orgId: "org-shared-c" }, async (client) => {
    await client.query(
      `INSERT INTO public.categories (org_id, category_id, name, description)
       VALUES ('org-shared-c', 'CAT-C-SECRET', 'Gamma Secret Category', 'Shared C secret')`
    );
    await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       VALUES ('org-shared-c', 'CUST-C-SECRET', 'Gamma Secret Customer', 'secret@shared-c.test', 'Karachi')`
    );
    await client.query(
      `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
       VALUES ('org-shared-c', 'PROD-C-SECRET', 'CAT-C-SECRET', 'Gamma Secret SKU', 777.00)`
    );
    await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       VALUES ('org-shared-c', 'ORD-SHARED-C-SECRET', 'CUST-C-SECRET', '2026-07-02', 'completed')`
    );
    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       VALUES ('org-shared-c', 'ORD-SHARED-C-SECRET', 'PROD-C-SECRET', 3, 777.00)`
    );
    await upsertCompanySettingsInDb(client, "org-shared-c", {
      currency: "PKR",
      fiscalYearStartMonth: 7,
      salesThreshold: 50000,
    });
  });

  // Seed dedicated enterprise Company B ONLY on the dedicated enterprise DB
  await seedOrgFromDemo(enterpriseConnUrl, "org-enterprise-b");
  await forTenantDb(enterpriseConnUrl, { orgId: "org-enterprise-b" }, async (client) => {
    await client.query(
      `INSERT INTO public.categories (org_id, category_id, name, description)
       VALUES ('org-enterprise-b', 'CAT-ENT-B-SECRET', 'Enterprise Secret Category', 'Dedicated B only')`
    );
    await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       VALUES ('org-enterprise-b', 'CUST-ENT-B-ONLY', 'Enterprise Secret Retailer', 'vip@enterprise-b.test', 'Islamabad')`
    );
    await client.query(
      `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
       VALUES ('org-enterprise-b', 'PROD-ENT-B-ONLY', 'CAT-ENT-B-SECRET', 'Enterprise Secret SKU', 999.00)`
    );
    await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       VALUES ('org-enterprise-b', 'ORD-ENT-B-SECRET', 'CUST-ENT-B-ONLY', '2026-07-03', 'completed')`
    );
    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       VALUES ('org-enterprise-b', 'ORD-ENT-B-SECRET', 'PROD-ENT-B-ONLY', 4, 999.00)`
    );
    await upsertCompanySettingsInDb(client, "org-enterprise-b", {
      currency: "EUR",
      fiscalYearStartMonth: 4,
      salesThreshold: 9999,
    });
  });

  return async function teardown() {
    const cleanup = new Client({ connectionString: adminUrl });
    cleanup.on("error", (err) => {
      console.error("Global teardown Postgres client error:", err.message);
    });
    await cleanup.connect();
    try {
      await dropDatabaseIfExists(cleanup, WORKER_SHARED_DB_NAME);
      await dropDatabaseIfExists(cleanup, WORKER_ENTERPRISE_DB_NAME);
    } finally {
      await cleanup.end().catch(() => {});
    }
  };
}
