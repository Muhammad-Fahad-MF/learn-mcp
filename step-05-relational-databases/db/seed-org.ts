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
 * Uses `ON CONFLICT DO NOTHING` in foreign-key order (`categories`, `customers`,
 * `products`, `orders`, `order_items`) so re-running is safe and idempotent.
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
    throw new Error("Target org_id is required (usage: npm run db:seed -- <org_id>).");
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
      const sourceCheck = await client.query<{ count: string }>(
        "SELECT COUNT(*) AS count FROM public.orders WHERE org_id = $1",
        [sourceOrgId]
      );
      if (Number(sourceCheck.rows[0]?.count ?? 0) === 0) {
        throw new Error(
          `No orders found for source org_id "${sourceOrgId}". Run \`npm run db:migrate\` first.`
        );
      }

      const catRes = await client.query(
        `INSERT INTO public.categories (org_id, category_id, name, description)
         SELECT $1, category_id, name, description
         FROM public.categories
         WHERE org_id = $2
         ON CONFLICT (org_id, category_id) DO NOTHING`,
        [trimmedTarget, sourceOrgId]
      );

      const custRes = await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         SELECT $1, customer_id, name, email, city
         FROM public.customers
         WHERE org_id = $2
         ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [trimmedTarget, sourceOrgId]
      );

      const prodRes = await client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
         SELECT $1, product_id, category_id, name, catalog_price
         FROM public.products
         WHERE org_id = $2
         ON CONFLICT (org_id, product_id) DO NOTHING`,
        [trimmedTarget, sourceOrgId]
      );

      const ordRes = await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
         SELECT $1, order_id, customer_id, order_date, status
         FROM public.orders
         WHERE org_id = $2
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [trimmedTarget, sourceOrgId]
      );

      const itemRes = await client.query(
        `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT $1, order_id, product_id, quantity, unit_price
         FROM public.order_items
         WHERE org_id = $2
         ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
        [trimmedTarget, sourceOrgId]
      );

      await client.query("COMMIT");

      return {
        targetOrgId: trimmedTarget,
        sourceOrgId,
        inserted: {
          categories: catRes.rowCount ?? 0,
          customers: custRes.rowCount ?? 0,
          products: prodRes.rowCount ?? 0,
          orders: ordRes.rowCount ?? 0,
          order_items: itemRes.rowCount ?? 0,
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
  const targetOrgId = process.argv[2] ?? process.env.SEED_ORG_ID ?? "";
  if (!targetOrgId) {
    console.error("Usage: npm.cmd run db:seed -- <your-org-id>");
    console.error(
      "Tip: find your org_id in D1 with: .\\node_modules\\.bin\\wrangler.cmd d1 execute learn-mcp-step-05-auth --remote --command \"SELECT id, name FROM organization\""
    );
    process.exit(1);
  }

  const stepRoot = path.resolve(import.meta.dirname, "..");
  const dotVars = parseDotVars(path.join(stepRoot, ".dev.vars"));
  const databaseUrl = process.env.DATABASE_URL || dotVars.DATABASE_URL || "";

  const result = await seedOrgFromDemo(databaseUrl, targetOrgId);
  console.log(`Seeded org "${result.targetOrgId}" from "${result.sourceOrgId}":`);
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
