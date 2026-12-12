import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { parseDotVars } from "./migrate.ts";

export interface SeedResult {
  targetOrgId: string;
  sourceOrgId: string;
  inserted: {
    categories: number;
    customers: number;
    products: number;
    orders: number;
    order_items: number;
  };
}

/**
 * Copy all normalized 3NF sales data from `sourceOrgId` (default `'demo'`)
 * into `targetOrgId` inside a single transaction.
 *
 * Because `FORCE ROW LEVEL SECURITY` applies to table owners too (migration 006),
 * this script sets `app.tenant_id` with `set_config(..., $1, true)` before reading
 * the source company's rows, then switches `app.tenant_id` to `targetOrgId` before
 * inserting them with `ON CONFLICT DO NOTHING` in foreign-key order.
 */
export async function seedOrgFromDemo(
  connectionString: string,
  targetOrgId: string,
  sourceOrgId: string = "demo"
): Promise<SeedResult> {
  if (!connectionString) {
    throw new Error(
      "DATABASE_URL is required to seed an organization. Set it in .dev.vars or pass DATABASE_URL in the environment."
    );
  }
  const trimmedTarget = targetOrgId.trim();
  if (!trimmedTarget) {
    throw new Error("Target org_id is required (usage: npm run db:seed -- <org_id> [--enterprise]).");
  }
  if (trimmedTarget === sourceOrgId) {
    throw new Error(`Target org_id cannot be the same as source org_id ("${sourceOrgId}").`);
  }

  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Seed Postgres client error:", err.message);
  });

  await client.connect();
  try {
    await client.query("BEGIN");
    try {
      // Phase 1: Read source company rows under its own RLS tenant context.
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [sourceOrgId]);

      const categories = (
        await client.query<{ category_id: string; name: string; description: string }>(
          `SELECT category_id, name, description
           FROM public.categories
           WHERE org_id = $1
           ORDER BY category_id ASC`,
          [sourceOrgId]
        )
      ).rows;

      const customers = (
        await client.query<{ customer_id: string; name: string; email: string; city: string }>(
          `SELECT customer_id, name, email, city
           FROM public.customers
           WHERE org_id = $1
           ORDER BY customer_id ASC`,
          [sourceOrgId]
        )
      ).rows;

      const products = (
        await client.query<{
          product_id: string;
          category_id: string;
          name: string;
          catalog_price: string;
          description: string;
          description_embedding: string | null;
        }>(
          `SELECT product_id, category_id, name, catalog_price::text AS catalog_price,
                  description, description_embedding::text AS description_embedding
           FROM public.products
           WHERE org_id = $1
           ORDER BY product_id ASC`,
          [sourceOrgId]
        )
      ).rows;

      const orders = (
        await client.query<{
          order_id: string;
          customer_id: string;
          order_date: string;
          status: string;
        }>(
          `SELECT order_id, customer_id, order_date::text AS order_date, status
           FROM public.orders
           WHERE org_id = $1
           ORDER BY order_id ASC`,
          [sourceOrgId]
        )
      ).rows;

      const orderItems = (
        await client.query<{
          order_id: string;
          product_id: string;
          quantity: number;
          unit_price: string;
        }>(
          `SELECT order_id, product_id, quantity, unit_price::text AS unit_price
           FROM public.order_items
           WHERE org_id = $1
           ORDER BY order_id ASC, product_id ASC`,
          [sourceOrgId]
        )
      ).rows;

      if (orders.length === 0) {
        throw new Error(
          `No orders found for source org_id "${sourceOrgId}". Run \`npm run db:migrate:all\` first.`
        );
      }

      // Phase 2: Switch RLS tenant context to target company and insert in FK order.
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [trimmedTarget]);

      let insertedCategories = 0;
      for (const c of categories) {
        const res = await client.query(
          `INSERT INTO public.categories (org_id, category_id, name, description)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (org_id, category_id) DO NOTHING`,
          [trimmedTarget, c.category_id, c.name, c.description]
        );
        insertedCategories += res.rowCount ?? 0;
      }

      let insertedCustomers = 0;
      for (const c of customers) {
        const res = await client.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (org_id, customer_id) DO NOTHING`,
          [trimmedTarget, c.customer_id, c.name, c.email, c.city]
        );
        insertedCustomers += res.rowCount ?? 0;
      }

      let insertedProducts = 0;
      for (const p of products) {
        const res = await client.query(
          `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price, description, description_embedding)
           VALUES ($1, $2, $3, $4, $5, $6, $7::vector)
           ON CONFLICT (org_id, product_id) DO NOTHING`,
          [
            trimmedTarget,
            p.product_id,
            p.category_id,
            p.name,
            p.catalog_price,
            p.description,
            p.description_embedding,
          ]
        );
        insertedProducts += res.rowCount ?? 0;
      }

      let insertedOrders = 0;
      for (const o of orders) {
        const res = await client.query(
          `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (org_id, order_id) DO NOTHING`,
          [trimmedTarget, o.order_id, o.customer_id, o.order_date, o.status]
        );
        insertedOrders += res.rowCount ?? 0;
      }

      let insertedOrderItems = 0;
      for (const oi of orderItems) {
        const res = await client.query(
          `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
          [trimmedTarget, oi.order_id, oi.product_id, oi.quantity, oi.unit_price]
        );
        insertedOrderItems += res.rowCount ?? 0;
      }

      await client.query("COMMIT");

      return {
        targetOrgId: trimmedTarget,
        sourceOrgId,
        inserted: {
          categories: insertedCategories,
          customers: insertedCustomers,
          products: insertedProducts,
          orders: insertedOrders,
          order_items: insertedOrderItems,
        },
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  } finally {
    await client.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const useEnterprise = args.includes("--enterprise");
  const positional = args.filter((a) => !a.startsWith("--"));
  const targetOrgId = positional[0] ?? process.env.SEED_ORG_ID ?? "";
  if (!targetOrgId) {
    console.error("Usage: npm.cmd run db:seed -- <your-org-id> [--enterprise]");
    console.error(
      'Tip: find your org_id in D1 with: .\\node_modules\\.bin\\wrangler.cmd d1 execute learn-mcp-step-08-auth --remote --command "SELECT id, name FROM organization"'
    );
    process.exit(1);
  }

  const stepRoot = path.resolve(import.meta.dirname, "..");
  const dotVars = parseDotVars(path.join(stepRoot, ".dev.vars"));
  const envKey = useEnterprise ? "ENTERPRISE_DATABASE_URL" : "DATABASE_URL";
  const databaseUrl = process.env[envKey] || dotVars[envKey] || "";

  const result = await seedOrgFromDemo(databaseUrl, targetOrgId);
  console.log(
    `Seeded org "${result.targetOrgId}" from "${result.sourceOrgId}" (${useEnterprise ? "enterprise" : "shared"} DB):`
  );
  console.log(JSON.stringify(result.inserted, null, 2));
}

const isCliEntry =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isCliEntry) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
