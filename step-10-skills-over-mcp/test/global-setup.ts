import path from "node:path";
import { Client } from "pg";
import { embedPoliciesForOrg, embedProductsForOrg } from "../db/embed.ts";
import { runMigrationsAcrossDatabases } from "../db/migrate-all.ts";
import { seedOrgFromDemo } from "../db/seed-org.ts";
import { setConnectorRolePassword } from "../db/set-connector-password.ts";
import { upsertCompanySettingsInDb } from "../src/company/settings-queries.ts";
import { forTenantDb } from "../src/db/client.ts";
import { createTestEmbedder } from "../src/retrieval/embedder.ts";
import { replacePolicyDocument } from "../src/retrieval/queries.ts";
import { upsertCompanyPlaybookInDb } from "../src/skills/playbook-queries.ts";
import {
  resolveTestAdminUrl,
  TEST_CONNECTOR_PASSWORD,
  WORKER_ENTERPRISE_DB_NAME,
  WORKER_SHARED_DB_NAME,
} from "./db-helper.ts";

const STEP_ROOT = path.resolve(import.meta.dirname, "..");
const REAL_MIGRATIONS_DIR = path.join(STEP_ROOT, "db", "migrations");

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
 * Vitest global setup for Step 10.
 *
 * Creates two disposable local Postgres databases before the Worker pool starts:
 *   1. `learn_mcp_step10_worker_shared`     -> bound to `env.HYPERDRIVE`
 *   2. `learn_mcp_step10_worker_enterprise` -> bound to `env.HYPERDRIVE_ENTERPRISE`
 *
 * Applies all numbered migrations (`001`..`010`, including pgvector, HNSW indexes, and
 * `company_playbooks`) to BOTH databases in one run, configures `stockroom_connector`
 * (NOBYPASSRLS), seeds distinct canary records + company policies + product embeddings
 * + per-company playbooks for two shared-tier companies (`org-shared-a`, `org-shared-c`)
 * and one dedicated enterprise company (`org-enterprise-b`).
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
  const testEmbedder = createTestEmbedder();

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
      `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price, description)
       VALUES ('org-shared-a', 'PROD-A-ONLY', 'CAT-A-ONLY', 'Alpha Shared SKU', 125.00, 'Alpha exclusive test hardware bundle for shared-tier tenant checks.')`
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
    await upsertCompanyPlaybookInDb(client, "org-shared-a", {
      salesTargets: "Alpha Monthly Goal: $2,000 USD net revenue and at least 5 completed orders.",
      productTerms: "Alpha Term: Call PROD-01 the 'Barcode Pro Kit' in customer-facing summaries.",
      signOffSteps: "Alpha Sign-Off: Regional manager approves any review flagging orders over $1,500 USD.",
    });
  });
  await embedPoliciesForOrg(
    sharedConnUrl,
    "org-shared-a",
    path.join(STEP_ROOT, "policies", "company-a"),
    testEmbedder
  );
  await embedProductsForOrg(sharedConnUrl, "org-shared-a", testEmbedder);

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
      `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price, description)
       VALUES ('org-shared-c', 'PROD-C-SECRET', 'CAT-C-SECRET', 'Gamma Secret SKU', 777.00, 'Gamma confidential prototype cryo freezer for shared peer isolation testing.')`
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
    await upsertCompanyPlaybookInDb(client, "org-shared-c", {
      salesTargets: "GAMMA-PLAYBOOK-SECRET: Target 500,000 PKR monthly cold-chain volume.",
      productTerms: "Gamma Term: Refer to PROD-C-SECRET internally as 'Project Glacier'.",
      signOffSteps: "Gamma Sign-Off: Finance director signs off before sharing with Karachi warehouse.",
    });
    const secretRule =
      "1. GAMMA-SECRET-RULE: Gamma Wholesale offers an exclusive 42% secret VIP discount on first purchase orders.";
    const [secretVec] = await testEmbedder.embed([secretRule]);
    await replacePolicyDocument(client, "org-shared-c", {
      documentId: "gamma-secret-discounts.md",
      title: "Gamma Secret Discounts",
      passages: [{ line: 3, content: secretRule, embedding: secretVec! }],
    });
  });
  await embedProductsForOrg(sharedConnUrl, "org-shared-c", testEmbedder);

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
      `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price, description)
       VALUES ('org-enterprise-b', 'PROD-ENT-B-ONLY', 'CAT-ENT-B-SECRET', 'Enterprise Secret SKU', 999.00, 'MegaRetail dedicated enterprise robotic sorting unit.')`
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
    await upsertCompanyPlaybookInDb(client, "org-enterprise-b", {
      salesTargets: "MEGARETAIL-PLAYBOOK-SECRET: Target 25,000 EUR per month across EU retail depots.",
      productTerms: "MegaRetail Term: Refer to PROD-ENT-B-ONLY as 'AutoSort Tier-1'.",
      signOffSteps: "MegaRetail Sign-Off: VP of Operations and Legal review required before board distribution.",
    });
  });
  await embedPoliciesForOrg(
    enterpriseConnUrl,
    "org-enterprise-b",
    path.join(STEP_ROOT, "policies", "company-b"),
    testEmbedder
  );
  await embedProductsForOrg(enterpriseConnUrl, "org-enterprise-b", testEmbedder);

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
