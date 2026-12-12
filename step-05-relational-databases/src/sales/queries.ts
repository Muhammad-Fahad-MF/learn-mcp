import type { Client } from "pg";

export const NORMALIZED_TABLES = [
  "categories",
  "customers",
  "products",
  "orders",
  "order_items",
] as const;

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "revenue_by_category",
  "top_customers",
  "revenue_by_city",
  "order_status_breakdown",
  "average_order_value_by_month",
  "repeat_customers",
  "price_change_impact",
  "recent_orders",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export const COMPARISON_QUESTIONS = [
  "revenue_by_product",
  "revenue_by_category",
  "customer_cities",
  "single_order_customers",
] as const;

export type ComparisonQuestion = (typeof COMPARISON_QUESTIONS)[number];

export interface ColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
}

export interface ForeignKeyInfo {
  columns: string[];
  referencesTable: string;
  referencesColumns: string[];
}

export interface TableSchemaInfo {
  table: string;
  rowCount: number;
  columns: ColumnInfo[];
  primaryKey: string[];
  foreignKeys: ForeignKeyInfo[];
}

export interface SchemaDescriptionResult {
  orgId: string;
  tables: TableSchemaInfo[];
  notes: string[];
}

export interface BusinessQuestionResult {
  question: BusinessQuestion;
  description: string;
  orgId: string;
  rowCount: number;
  rows: Record<string, string | number | null>[];
}

export interface DesignComparisonResult {
  question: ComparisonQuestion;
  orgId: string;
  flatSummary: {
    source: string;
    rowCount: number;
    rows: Record<string, string | number | null>[];
  };
  normalizedSummary: {
    source: string;
    rowCount: number;
    rows: Record<string, string | number | null>[];
  };
  anomalies: string[];
}

const QUESTION_DESCRIPTIONS: Record<BusinessQuestion, string> = {
  monthly_revenue: "Monthly non-cancelled revenue, order count, and units sold.",
  top_products: "Top products ranked by non-cancelled revenue.",
  revenue_by_category: "Non-cancelled revenue, orders, and units sold per product category.",
  top_customers: "Top customers ranked by total non-cancelled spend.",
  revenue_by_city: "Non-cancelled revenue, customer count, and orders grouped by customer city.",
  order_status_breakdown: "Order counts, units, and gross value grouped by order status.",
  average_order_value_by_month: "Monthly non-cancelled order count, revenue, and average order value (AOV).",
  repeat_customers: "Customers with 2 or more non-cancelled orders, including first/last order dates and spend.",
  price_change_impact:
    "Products where historical order_items.unit_price differs from current products.catalog_price.",
  recent_orders: "Most recent orders with customer, status, line count, units, and order total.",
};

const LIMIT_SUPPORTED_QUESTIONS = new Set<BusinessQuestion>([
  "top_products",
  "top_customers",
  "repeat_customers",
  "recent_orders",
]);

/**
 * Introspects the 5 normalized 3NF tables in `public` (columns, PKs, FKs)
 * and counts rows belonging strictly to `orgId`.
 */
export async function describeCompanySchema(
  client: Client,
  orgId: string
): Promise<SchemaDescriptionResult> {
  const tableList = [...NORMALIZED_TABLES];

  const colRes = await client.query<{
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: string;
  }>(
    `SELECT table_name, column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = ANY($1::text[])
     ORDER BY table_name ASC, ordinal_position ASC`,
    [tableList]
  );

  const pkRes = await client.query<{
    table_name: string;
    column_name: string;
  }>(
    `SELECT tc.table_name, kcu.column_name
     FROM information_schema.table_constraints tc
     JOIN information_schema.key_column_usage kcu
       ON tc.constraint_name = kcu.constraint_name
      AND tc.table_schema = kcu.table_schema
     WHERE tc.table_schema = 'public'
       AND tc.constraint_type = 'PRIMARY KEY'
       AND tc.table_name = ANY($1::text[])
     ORDER BY tc.table_name ASC, kcu.ordinal_position ASC`,
    [tableList]
  );

  const fkRes = await client.query<{
    table_name: string;
    constraint_name: string;
    columns: string[];
    references_table: string;
    references_columns: string[];
  }>(
    `SELECT
       c.relname AS table_name,
       con.conname AS constraint_name,
       ARRAY(
         SELECT a.attname::text
         FROM unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = u.attnum
         ORDER BY u.ord
       ) AS columns,
       rc.relname::text AS references_table,
       ARRAY(
         SELECT a.attname::text
         FROM unnest(con.confkey) WITH ORDINALITY AS u(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = u.attnum
         ORDER BY u.ord
       ) AS references_columns
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid
     JOIN pg_class rc ON rc.oid = con.confrelid
     WHERE con.contype = 'f'
       AND con.connamespace = 'public'::regnamespace
       AND c.relname = ANY($1::text[])
     ORDER BY c.relname ASC, con.conname ASC`,
    [tableList]
  );

  const countRes = await client.query<{ table_name: string; row_count: number }>(
    `SELECT 'categories' AS table_name, COUNT(*)::int AS row_count FROM public.categories WHERE org_id = $1
     UNION ALL
     SELECT 'customers', COUNT(*)::int FROM public.customers WHERE org_id = $1
     UNION ALL
     SELECT 'products', COUNT(*)::int FROM public.products WHERE org_id = $1
     UNION ALL
     SELECT 'orders', COUNT(*)::int FROM public.orders WHERE org_id = $1
     UNION ALL
     SELECT 'order_items', COUNT(*)::int FROM public.order_items WHERE org_id = $1`,
    [orgId]
  );

  const counts = new Map(countRes.rows.map((r) => [r.table_name, r.row_count]));

  const tables: TableSchemaInfo[] = NORMALIZED_TABLES.map((table) => {
    const columns = colRes.rows
      .filter((r) => r.table_name === table)
      .map((r) => ({
        name: r.column_name,
        dataType: r.data_type,
        nullable: r.is_nullable === "YES",
      }));

    const primaryKey = pkRes.rows
      .filter((r) => r.table_name === table)
      .map((r) => r.column_name);

    const foreignKeys = fkRes.rows
      .filter((r) => r.table_name === table)
      .map((r) => ({
        columns: r.columns,
        referencesTable: r.references_table,
        referencesColumns: r.references_columns,
      }));

    return {
      table,
      rowCount: counts.get(table) ?? 0,
      columns,
      primaryKey,
      foreignKeys,
    };
  });

  const totalRows = tables.reduce((acc, t) => acc + t.rowCount, 0);
  const notes = [
    "All 5 normalized tables include org_id in every PRIMARY KEY and FOREIGN KEY so one company's rows can never reference another company's rows.",
    "order_items.unit_price is intentionally kept as a historical snapshot of the sale price at order time, independent of later changes to products.catalog_price.",
  ];
  if (totalRows === 0) {
    notes.push(
      `Your company (${orgId}) currently has 0 sales rows. Seed sample data for this company with: npm run db:seed -- ${orgId}`
    );
  }

  return { orgId, tables, notes };
}

/**
 * Runs one of the 10 fixed, parameterized business queries scoped to `orgId`.
 * Never interpolates SQL or accepts arbitrary SQL from callers.
 */
export async function runBusinessQuestion(
  client: Client,
  orgId: string,
  question: BusinessQuestion,
  limit = 10
): Promise<BusinessQuestionResult> {
  const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)));
  let rows: Record<string, string | number | null>[];

  switch (question) {
    case "monthly_revenue": {
      const res = await client.query<Record<string, string | number | null>>(
        `SELECT
           to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           SUM(oi.quantity)::int AS units_sold,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
         FROM public.orders o
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
           AND o.status <> 'cancelled'
         GROUP BY date_trunc('month', o.order_date)
         ORDER BY date_trunc('month', o.order_date) ASC`,
        [orgId]
      );
      rows = res.rows;
      break;
    }

    case "top_products": {
      const res = await client.query<Record<string, string | number | null>>(
        `SELECT
           p.product_id,
           p.name AS product_name,
           c.name AS category_name,
           p.catalog_price::text AS catalog_price,
           SUM(oi.quantity)::int AS units_sold,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
         FROM public.order_items oi
         JOIN public.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         JOIN public.products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         JOIN public.categories c
           ON c.org_id = p.org_id AND c.category_id = p.category_id
         WHERE oi.org_id = $1
           AND o.status <> 'cancelled'
         GROUP BY p.product_id, p.name, c.name, p.catalog_price
         ORDER BY SUM(oi.quantity * oi.unit_price) DESC, p.product_id ASC
         LIMIT $2`,
        [orgId, safeLimit]
      );
      rows = res.rows;
      break;
    }

    case "revenue_by_category": {
      const res = await client.query<Record<string, string | number | null>>(
        `SELECT
           cat.category_id,
           cat.name AS category_name,
           COUNT(DISTINCT p.product_id)::int AS products_sold,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           SUM(oi.quantity)::int AS units_sold,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
         FROM public.categories cat
         JOIN public.products p
           ON p.org_id = cat.org_id AND p.category_id = cat.category_id
         JOIN public.order_items oi
           ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         JOIN public.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         WHERE cat.org_id = $1
           AND o.status <> 'cancelled'
         GROUP BY cat.category_id, cat.name
         ORDER BY SUM(oi.quantity * oi.unit_price) DESC, cat.category_id ASC`,
        [orgId]
      );
      rows = res.rows;
      break;
    }

    case "top_customers": {
      const res = await client.query<Record<string, string | number | null>>(
        `SELECT
           cu.customer_id,
           cu.name AS customer_name,
           cu.city,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           SUM(oi.quantity)::int AS units_bought,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS total_spend
         FROM public.customers cu
         JOIN public.orders o
           ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE cu.org_id = $1
           AND o.status <> 'cancelled'
         GROUP BY cu.customer_id, cu.name, cu.city
         ORDER BY SUM(oi.quantity * oi.unit_price) DESC, cu.customer_id ASC
         LIMIT $2`,
        [orgId, safeLimit]
      );
      rows = res.rows;
      break;
    }

    case "revenue_by_city": {
      const res = await client.query<Record<string, string | number | null>>(
        `SELECT
           cu.city,
           COUNT(DISTINCT cu.customer_id)::int AS customer_count,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
         FROM public.customers cu
         JOIN public.orders o
           ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE cu.org_id = $1
           AND o.status <> 'cancelled'
         GROUP BY cu.city
         ORDER BY SUM(oi.quantity * oi.unit_price) DESC, cu.city ASC`,
        [orgId]
      );
      rows = res.rows;
      break;
    }

    case "order_status_breakdown": {
      const res = await client.query<Record<string, string | number | null>>(
        `SELECT
           o.status,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           SUM(oi.quantity)::int AS units,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS gross_value
         FROM public.orders o
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
         GROUP BY o.status
         ORDER BY order_count DESC, o.status ASC`,
        [orgId]
      );
      rows = res.rows;
      break;
    }

    case "average_order_value_by_month": {
      const res = await client.query<Record<string, string | number | null>>(
        `WITH order_totals AS (
           SELECT
             o.order_id,
             date_trunc('month', o.order_date) AS month_start,
             SUM(oi.quantity * oi.unit_price) AS order_total
           FROM public.orders o
           JOIN public.order_items oi
             ON oi.org_id = o.org_id AND oi.order_id = o.order_id
           WHERE o.org_id = $1
             AND o.status <> 'cancelled'
           GROUP BY o.order_id, date_trunc('month', o.order_date)
         )
         SELECT
           to_char(month_start, 'YYYY-MM') AS month,
           COUNT(*)::int AS order_count,
           ROUND(SUM(order_total), 2)::text AS revenue,
           ROUND(AVG(order_total), 2)::text AS avg_order_value
         FROM order_totals
         GROUP BY month_start
         ORDER BY month_start ASC`,
        [orgId]
      );
      rows = res.rows;
      break;
    }

    case "repeat_customers": {
      const res = await client.query<Record<string, string | number | null>>(
        `SELECT
           cu.customer_id,
           cu.name AS customer_name,
           cu.city,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           MIN(o.order_date)::text AS first_order_date,
           MAX(o.order_date)::text AS last_order_date,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS total_spend
         FROM public.customers cu
         JOIN public.orders o
           ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE cu.org_id = $1
           AND o.status <> 'cancelled'
         GROUP BY cu.customer_id, cu.name, cu.city
         HAVING COUNT(DISTINCT o.order_id) >= 2
         ORDER BY order_count DESC, SUM(oi.quantity * oi.unit_price) DESC, cu.customer_id ASC
         LIMIT $2`,
        [orgId, safeLimit]
      );
      rows = res.rows;
      break;
    }

    case "price_change_impact": {
      const res = await client.query<Record<string, string | number | null>>(
        `SELECT
           p.product_id,
           p.name AS product_name,
           p.catalog_price::text AS current_catalog_price,
           oi.unit_price::text AS billed_unit_price,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           SUM(oi.quantity)::int AS units_sold,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS billed_revenue,
           ROUND(SUM(oi.quantity * p.catalog_price), 2)::text AS if_repriced_at_catalog
         FROM public.order_items oi
         JOIN public.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         JOIN public.products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1
           AND o.status <> 'cancelled'
         GROUP BY p.product_id, p.name, p.catalog_price, oi.unit_price
         HAVING oi.unit_price <> p.catalog_price
         ORDER BY p.product_id ASC, oi.unit_price ASC`,
        [orgId]
      );
      rows = res.rows;
      break;
    }

    case "recent_orders": {
      const res = await client.query<Record<string, string | number | null>>(
        `SELECT
           o.order_id,
           o.order_date::text AS order_date,
           o.status,
           cu.customer_id,
           cu.name AS customer_name,
           cu.city,
           COUNT(oi.product_id)::int AS line_count,
           SUM(oi.quantity)::int AS total_units,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS order_total
         FROM public.orders o
         JOIN public.customers cu
           ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
         GROUP BY o.order_id, o.order_date, o.status, cu.customer_id, cu.name, cu.city
         ORDER BY o.order_date DESC, o.order_id DESC
         LIMIT $2`,
        [orgId, safeLimit]
      );
      rows = res.rows;
      break;
    }
  }

  return {
    question,
    description: QUESTION_DESCRIPTIONS[question],
    orgId,
    rowCount: rows.length,
    rows,
  };
}

/**
 * Compares the same business question against the unnormalized `staging.flat_sales`
 * table and the normalized 3NF `public.*` tables (scoped to `orgId`), surfacing
 * exact differences and normalization anomalies.
 */
export async function compareDesigns(
  client: Client,
  orgId: string,
  question: ComparisonQuestion
): Promise<DesignComparisonResult> {
  switch (question) {
    case "revenue_by_product": {
      const flatRes = await client.query<Record<string, string | number | null>>(
        `SELECT
           product_id,
           product_name,
           SUM(quantity)::int AS units_sold,
           ROUND(SUM(line_total), 2)::text AS revenue
         FROM staging.flat_sales
         WHERE order_status <> 'cancelled'
         GROUP BY product_id, product_name
         ORDER BY SUM(line_total) DESC, product_id ASC`
      );

      const normRes = await client.query<Record<string, string | number | null>>(
        `SELECT
           p.product_id,
           p.name AS product_name,
           SUM(oi.quantity)::int AS units_sold,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
         FROM public.order_items oi
         JOIN public.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         JOIN public.products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1
           AND o.status <> 'cancelled'
         GROUP BY p.product_id, p.name
         ORDER BY SUM(oi.quantity * oi.unit_price) DESC, p.product_id ASC`,
        [orgId]
      );

      const multiProductRows = flatRes.rows.filter(
        (r) => typeof r.product_id === "string" && r.product_id.includes(",")
      );

      const anomalies: string[] = [
        `1NF violation in staging.flat_sales: ${multiProductRows.length} grouped product key(s) contain comma-separated product IDs (${multiProductRows.map((r) => r.product_id).join("; ")}), producing ${flatRes.rows.length} product rows instead of ${normRes.rows.length} atomic products.`,
        "Because multi-product cells bundle multiple items into one row, individual product revenue and unit counts in staging.flat_sales are under-reported for the bundled SKUs.",
      ];
      if (normRes.rows.length === 0) {
        anomalies.push(
          `Your company (${orgId}) has 0 rows in the normalized tables yet. Seed sample data with: npm run db:seed -- ${orgId}`
        );
      }

      return {
        question,
        orgId,
        flatSummary: {
          source: "staging.flat_sales (unnormalized demo spreadsheet)",
          rowCount: flatRes.rows.length,
          rows: flatRes.rows,
        },
        normalizedSummary: {
          source: `public.order_items + public.products + public.orders (3NF, org_id = ${orgId})`,
          rowCount: normRes.rows.length,
          rows: normRes.rows,
        },
        anomalies,
      };
    }

    case "revenue_by_category": {
      const flatRes = await client.query<Record<string, string | number | null>>(
        `SELECT
           category_name,
           COUNT(DISTINCT order_id)::int AS order_count,
           ROUND(SUM(line_total), 2)::text AS revenue
         FROM staging.flat_sales
         WHERE order_status <> 'cancelled'
         GROUP BY category_name
         ORDER BY SUM(line_total) DESC, category_name ASC`
      );

      const normRes = await client.query<Record<string, string | number | null>>(
        `SELECT
           cat.name AS category_name,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
         FROM public.categories cat
         JOIN public.products p
           ON p.org_id = cat.org_id AND p.category_id = cat.category_id
         JOIN public.order_items oi
           ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         JOIN public.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         WHERE cat.org_id = $1
           AND o.status <> 'cancelled'
         GROUP BY cat.name
         ORDER BY SUM(oi.quantity * oi.unit_price) DESC, cat.name ASC`,
        [orgId]
      );

      const bogusCategories = flatRes.rows.filter(
        (r) => typeof r.category_name === "string" && r.category_name.includes(",")
      );

      const anomalies: string[] = [
        `1NF + 3NF violation in staging.flat_sales: ${bogusCategories.length} bogus combined category value(s) appear (${bogusCategories.map((r) => `"${r.category_name}"`).join(", ")}), splitting revenue across ${flatRes.rows.length} groups instead of ${normRes.rows.length} canonical categories.`,
        "In the 3NF schema, each product references exactly one category_id via a composite foreign key (org_id, category_id), so category totals are exact and free of spelling or bundling drift.",
      ];
      if (normRes.rows.length === 0) {
        anomalies.push(
          `Your company (${orgId}) has 0 rows in the normalized tables yet. Seed sample data with: npm run db:seed -- ${orgId}`
        );
      }

      return {
        question,
        orgId,
        flatSummary: {
          source: "staging.flat_sales (unnormalized demo spreadsheet)",
          rowCount: flatRes.rows.length,
          rows: flatRes.rows,
        },
        normalizedSummary: {
          source: `public.categories + public.products + public.order_items (3NF, org_id = ${orgId})`,
          rowCount: normRes.rows.length,
          rows: normRes.rows,
        },
        anomalies,
      };
    }

    case "customer_cities": {
      const flatRes = await client.query<Record<string, string | number | null>>(
        `SELECT
           customer_id,
           customer_name,
           COUNT(DISTINCT customer_city)::int AS distinct_cities,
           string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities,
           COUNT(*)::int AS flat_rows
         FROM staging.flat_sales
         GROUP BY customer_id, customer_name
         ORDER BY distinct_cities DESC, customer_id ASC`
      );

      const normRes = await client.query<Record<string, string | number | null>>(
        `SELECT
           customer_id,
           name AS customer_name,
           1::int AS distinct_cities,
           city AS cities
         FROM public.customers
         WHERE org_id = $1
         ORDER BY customer_id ASC`,
        [orgId]
      );

      const splitCustomers = flatRes.rows.filter((r) => Number(r.distinct_cities) > 1);

      const anomalies: string[] = [
        `Update anomaly (3NF violation) in staging.flat_sales: ${splitCustomers.length} customer(s) appear with conflicting cities across rows (${splitCustomers.map((r) => `${r.customer_id} ${r.customer_name}: ${r.cities}`).join("; ")}).`,
        "Because customer_city is repeated on every order line, updating a customer's city on new orders leaves older rows stale. In 3NF, public.customers stores each customer's city in exactly one row.",
      ];
      if (normRes.rows.length === 0) {
        anomalies.push(
          `Your company (${orgId}) has 0 rows in public.customers yet. Seed sample data with: npm run db:seed -- ${orgId}`
        );
      }

      return {
        question,
        orgId,
        flatSummary: {
          source: "staging.flat_sales (unnormalized demo spreadsheet)",
          rowCount: flatRes.rows.length,
          rows: flatRes.rows,
        },
        normalizedSummary: {
          source: `public.customers (3NF, org_id = ${orgId})`,
          rowCount: normRes.rows.length,
          rows: normRes.rows,
        },
        anomalies,
      };
    }

    case "single_order_customers": {
      const flatRes = await client.query<Record<string, string | number | null>>(
        `SELECT
           customer_id,
           customer_name,
           customer_email,
           customer_city,
           MIN(order_id) AS only_order_id,
           MIN(order_status) AS order_status,
           COUNT(DISTINCT order_id)::int AS order_count
         FROM staging.flat_sales
         GROUP BY customer_id, customer_name, customer_email, customer_city
         HAVING COUNT(DISTINCT order_id) = 1
         ORDER BY customer_id ASC`
      );

      const normRes = await client.query<Record<string, string | number | null>>(
        `SELECT
           cu.customer_id,
           cu.name AS customer_name,
           cu.email AS customer_email,
           cu.city AS customer_city,
           COUNT(DISTINCT o.order_id)::int AS order_count,
           'Survives order deletion (separate public.customers row)' AS deletion_behavior
         FROM public.customers cu
         LEFT JOIN public.orders o
           ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         WHERE cu.org_id = $1
         GROUP BY cu.customer_id, cu.name, cu.email, cu.city
         HAVING COUNT(DISTINCT o.order_id) <= 1
         ORDER BY cu.customer_id ASC`,
        [orgId]
      );

      const anomalies: string[] = [
        `Delete anomaly in staging.flat_sales: ${flatRes.rows.length} customer(s) exist on only one order (${flatRes.rows.map((r) => `${r.customer_id} on ${r.only_order_id} (${r.order_status})`).join(", ")}). Deleting that order permanently erases the customer's name, email, and city.`,
        "Insert anomaly (flip side): staging.flat_sales cannot store a new customer or product until they appear on an order.",
        "In 3NF, public.customers is independent of public.orders (with ON DELETE RESTRICT on the foreign key), so customer records can be created before any order and survive order removal.",
      ];
      if (normRes.rows.length === 0) {
        anomalies.push(
          `Your company (${orgId}) has 0 matching rows in public.customers yet. Seed sample data with: npm run db:seed -- ${orgId}`
        );
      }

      return {
        question,
        orgId,
        flatSummary: {
          source: "staging.flat_sales (unnormalized demo spreadsheet)",
          rowCount: flatRes.rows.length,
          rows: flatRes.rows,
        },
        normalizedSummary: {
          source: `public.customers + public.orders (3NF, org_id = ${orgId})`,
          rowCount: normRes.rows.length,
          rows: normRes.rows,
        },
        anomalies,
      };
    }
  }
}

export function formatSchemaAsText(result: SchemaDescriptionResult): string {
  const lines: string[] = [
    `Normalized Sales Schema (3NF) for company ${result.orgId}:`,
    "",
  ];

  for (const t of result.tables) {
    lines.push(`### public.${t.table} (${t.rowCount} row${t.rowCount === 1 ? "" : "s"})`);
    lines.push(`- Primary key: (${t.primaryKey.join(", ")})`);
    if (t.foreignKeys.length > 0) {
      for (const fk of t.foreignKeys) {
        lines.push(
          `- Foreign key: (${fk.columns.join(", ")}) -> ${fk.referencesTable}(${fk.referencesColumns.join(", ")})`
        );
      }
    }
    lines.push("- Columns:");
    for (const c of t.columns) {
      lines.push(`  - ${c.name}: ${c.dataType}${c.nullable ? " (nullable)" : " NOT NULL"}`);
    }
    lines.push("");
  }

  if (result.notes.length > 0) {
    lines.push("Notes:");
    for (const note of result.notes) {
      lines.push(`- ${note}`);
    }
  }

  return lines.join("\n").trim();
}

export function formatRowsAsMarkdownTable(rows: Record<string, string | number | null>[]): string {
  const firstRow = rows[0];
  if (!firstRow) return "(0 rows)";
  const columns = Object.keys(firstRow);
  const header = `| ${columns.join(" | ")} |`;
  const sep = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map(
    (row) => `| ${columns.map((c) => String(row[c] ?? "")).join(" | ")} |`
  );
  return [header, sep, ...body].join("\n");
}

export function formatBusinessQuestionAsText(result: BusinessQuestionResult): string {
  const lines: string[] = [
    `Question: ${result.question}`,
    `Description: ${result.description}`,
    `Company: ${result.orgId}`,
    `Rows returned: ${result.rowCount}`,
    "",
  ];

  if (result.rowCount === 0) {
    lines.push(
      `No matching rows found for company ${result.orgId}. If this company has not been seeded yet, run: npm run db:seed -- ${result.orgId}`
    );
  } else {
    lines.push(formatRowsAsMarkdownTable(result.rows));
  }

  return lines.join("\n");
}

export function formatComparisonAsText(result: DesignComparisonResult): string {
  const lines: string[] = [
    `Design Comparison: ${result.question} (company ${result.orgId})`,
    "",
    `### 1. ${result.flatSummary.source} (${result.flatSummary.rowCount} rows)`,
    formatRowsAsMarkdownTable(result.flatSummary.rows),
    "",
    `### 2. ${result.normalizedSummary.source} (${result.normalizedSummary.rowCount} rows)`,
    formatRowsAsMarkdownTable(result.normalizedSummary.rows),
    "",
    "### Differences & Anomalies",
    ...result.anomalies.map((a) => `- ${a}`),
  ];

  return lines.join("\n");
}

export function supportsLimit(question: BusinessQuestion): boolean {
  return LIMIT_SUPPORTED_QUESTIONS.has(question);
}
