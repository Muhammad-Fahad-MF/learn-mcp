import type { Client } from "pg";
import { ResourceNotFoundError, ToolValidationError } from "../shared/errors";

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

export const ORDER_STATUSES = ["pending", "completed", "shipped", "cancelled"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const CREATABLE_ORDER_STATUSES = ["pending", "completed", "shipped"] as const;
export type CreatableOrderStatus = (typeof CREATABLE_ORDER_STATUSES)[number];

export const SUMMARY_GROUP_BY = ["month", "product", "customer"] as const;
export type SummaryGroupBy = (typeof SUMMARY_GROUP_BY)[number];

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

export interface OrderCursor {
  orderDate: string;
  orderId: string;
}

export interface ListOrdersInput {
  fromDate?: string;
  toDate?: string;
  customerId?: string;
  productId?: string;
  status?: OrderStatus;
  limit?: number;
  cursor?: string;
}

export interface OrderListRow {
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  city: string;
  lineCount: number;
  totalUnits: number;
  orderTotal: string;
}

export interface ListOrdersResult {
  orgId: string;
  filters: {
    fromDate: string | null;
    toDate: string | null;
    customerId: string | null;
    productId: string | null;
    status: OrderStatus | null;
  };
  pageSize: number;
  returnedCount: number;
  hasMore: boolean;
  nextCursor: string | null;
  pageTotal: string;
  orders: OrderListRow[];
}

export interface SalesSummaryInput {
  groupBy: SummaryGroupBy;
  fromDate?: string;
  toDate?: string;
  includeCancelled?: boolean;
  limit?: number;
}

export interface SalesSummaryResult {
  orgId: string;
  groupBy: SummaryGroupBy;
  filters: {
    fromDate: string | null;
    toDate: string | null;
    includeCancelled: boolean;
  };
  totals: {
    orderCount: number;
    unitsSold: number;
    revenue: string;
  };
  rowCount: number;
  rows: Record<string, string | number | null>[];
}

export interface OrderLineDetail {
  productId: string;
  productName: string;
  quantity: number;
  unitPrice: string;
  lineTotal: string;
}

export interface OrderDetailResult {
  orgId: string;
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  city: string;
  lineCount: number;
  totalUnits: number;
  orderTotal: string;
  items: OrderLineDetail[];
}

export interface CreateOrderItemInput {
  productId: string;
  quantity: number;
}

export interface CreateOrderInput {
  customerId: string;
  orderDate?: string;
  status?: CreatableOrderStatus;
  items: CreateOrderItemInput[];
}

export interface OrderFormPrefillInput {
  customerId?: string;
  productId?: string;
  quantity?: number;
  orderDate?: string;
  status?: CreatableOrderStatus;
}

export interface OrderFormCustomerOption {
  customerId: string;
  name: string;
  city: string;
}

export interface OrderFormProductOption {
  productId: string;
  name: string;
  categoryName: string;
  catalogPrice: string;
}

export interface OrderFormCatalogResult {
  orgId: string;
  todayUtc: string;
  customers: OrderFormCustomerOption[];
  products: OrderFormProductOption[];
  prefill: {
    customerId: string | null;
    productId: string | null;
    quantity: number | null;
    orderDate: string | null;
    status: CreatableOrderStatus | null;
  };
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validate a strict `YYYY-MM-DD` calendar date (rejects impossible dates like `2026-02-31`).
 */
export function validateIsoDate(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!ISO_DATE_RE.test(trimmed)) {
    throw new ToolValidationError(`${fieldName} must use YYYY-MM-DD format.`);
  }
  const [yStr, mStr, dStr] = trimmed.split("-");
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new ToolValidationError(`${fieldName} ("${trimmed}") is not a valid calendar date.`);
  }
  return trimmed;
}

function validateDateRange(fromDate?: string, toDate?: string): {
  fromDate: string | null;
  toDate: string | null;
} {
  const cleanFrom = fromDate ? validateIsoDate(fromDate, "fromDate") : null;
  const cleanTo = toDate ? validateIsoDate(toDate, "toDate") : null;
  if (cleanFrom && cleanTo && cleanFrom > cleanTo) {
    throw new ToolValidationError("fromDate must be on or before toDate.");
  }
  return { fromDate: cleanFrom, toDate: cleanTo };
}

/** Encode a keyset pagination cursor for `(order_date DESC, order_id DESC)`. */
export function encodeOrderCursor(cursor: OrderCursor): string {
  const json = JSON.stringify({ d: cursor.orderDate, id: cursor.orderId });
  return Buffer.from(json, "utf8").toString("base64url");
}

/** Decode and strictly validate a pagination cursor. */
export function decodeOrderCursor(raw: string): OrderCursor {
  try {
    const decoded = Buffer.from(raw.trim(), "base64url").toString("utf8");
    const parsed = JSON.parse(decoded) as { d?: unknown; id?: unknown };
    if (
      typeof parsed.d !== "string" ||
      typeof parsed.id !== "string" ||
      parsed.id.trim().length === 0 ||
      parsed.id.length > 64
    ) {
      throw new Error("Invalid cursor shape");
    }
    const orderDate = validateIsoDate(parsed.d, "cursor.orderDate");
    return { orderDate, orderId: parsed.id.trim() };
  } catch {
    throw new ToolValidationError(
      "Invalid pagination cursor. Omit `cursor` to start again from the first page."
    );
  }
}

const QUESTION_DESCRIPTIONS: Record<BusinessQuestion, string> = {
  monthly_revenue: "Monthly non-cancelled revenue, order count, and units sold.",
  top_products: "Top products ranked by non-cancelled revenue.",
  revenue_by_category: "Non-cancelled revenue, orders, and units sold per product category.",
  top_customers: "Top customers ranked by total non-cancelled spend.",
  revenue_by_city: "Non-cancelled revenue, customer count, and orders grouped by customer city.",
  order_status_breakdown: "Order counts, units, and gross value grouped by order status.",
  average_order_value_by_month:
    "Monthly non-cancelled order count, revenue, and average order value (AOV).",
  repeat_customers:
    "Customers with 2 or more non-cancelled orders, including first/last order dates and spend.",
  price_change_impact:
    "Products where historical order_items.unit_price differs from current products.catalog_price.",
  recent_orders: "Most recent orders with customer, status, line count, units, and order total.",
};

interface SharedSalesFilter {
  fromDate: string | null;
  toDate: string | null;
  includeCancelled: boolean;
  limit: number;
}

async function queryMonthlySales(
  client: Client,
  orgId: string,
  filter: SharedSalesFilter
): Promise<Record<string, string | number | null>[]> {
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
       AND ($2::boolean OR o.status <> 'cancelled')
       AND ($3::date IS NULL OR o.order_date >= $3::date)
       AND ($4::date IS NULL OR o.order_date <= $4::date)
     GROUP BY date_trunc('month', o.order_date)
     ORDER BY date_trunc('month', o.order_date) ASC
     LIMIT $5`,
    [orgId, filter.includeCancelled, filter.fromDate, filter.toDate, filter.limit]
  );
  return res.rows;
}

async function queryProductSales(
  client: Client,
  orgId: string,
  filter: SharedSalesFilter
): Promise<Record<string, string | number | null>[]> {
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
       AND ($2::boolean OR o.status <> 'cancelled')
       AND ($3::date IS NULL OR o.order_date >= $3::date)
       AND ($4::date IS NULL OR o.order_date <= $4::date)
     GROUP BY p.product_id, p.name, c.name, p.catalog_price
     ORDER BY SUM(oi.quantity * oi.unit_price) DESC, p.product_id ASC
     LIMIT $5`,
    [orgId, filter.includeCancelled, filter.fromDate, filter.toDate, filter.limit]
  );
  return res.rows;
}

async function queryCustomerSales(
  client: Client,
  orgId: string,
  filter: SharedSalesFilter
): Promise<Record<string, string | number | null>[]> {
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
       AND ($2::boolean OR o.status <> 'cancelled')
       AND ($3::date IS NULL OR o.order_date >= $3::date)
       AND ($4::date IS NULL OR o.order_date <= $4::date)
     GROUP BY cu.customer_id, cu.name, cu.city
     ORDER BY SUM(oi.quantity * oi.unit_price) DESC, cu.customer_id ASC
     LIMIT $5`,
    [orgId, filter.includeCancelled, filter.fromDate, filter.toDate, filter.limit]
  );
  return res.rows;
}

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
    "All 5 normalized tables include org_id in every PRIMARY KEY and FOREIGN KEY and enforce FORCED Row-Level Security.",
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
 * Reuses the shared monthly/product/customer queries also backing `getSalesSummary`.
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
      rows = await queryMonthlySales(client, orgId, {
        fromDate: null,
        toDate: null,
        includeCancelled: false,
        limit: 50,
      });
      break;
    }

    case "top_products": {
      rows = await queryProductSales(client, orgId, {
        fromDate: null,
        toDate: null,
        includeCancelled: false,
        limit: safeLimit,
      });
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
      rows = await queryCustomerSales(client, orgId, {
        fromDate: null,
        toDate: null,
        includeCancelled: false,
        limit: safeLimit,
      });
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
 * Paginated order listing with filters (date range, customer, product, status) and
 * opaque keyset cursor pagination sorted by `(order_date DESC, order_id DESC)`.
 */
export async function listOrders(
  client: Client,
  orgId: string,
  input: ListOrdersInput = {}
): Promise<ListOrdersResult> {
  const { fromDate, toDate } = validateDateRange(input.fromDate, input.toDate);
  const customerId = input.customerId?.trim() || null;
  const productId = input.productId?.trim() || null;
  const status = input.status ?? null;
  const pageSize = Math.max(1, Math.min(25, Math.trunc(input.limit ?? 10)));
  const decodedCursor = input.cursor ? decodeOrderCursor(input.cursor) : null;

  // Fetch pageSize + 1 rows so we know accurately whether another page exists
  // without paying for a separate full-table COUNT(*).
  const res = await client.query<{
    order_id: string;
    order_date: string;
    status: OrderStatus;
    customer_id: string;
    customer_name: string;
    city: string;
    line_count: number;
    total_units: number;
    order_total: string;
  }>(
    `SELECT
       o.order_id,
       o.order_date::text AS order_date,
       o.status,
       cu.customer_id,
       cu.name AS customer_name,
       cu.city,
       COUNT(oi.product_id)::int AS line_count,
       COALESCE(SUM(oi.quantity), 0)::int AS total_units,
       ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::text AS order_total
     FROM public.orders o
     JOIN public.customers cu
       ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     LEFT JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1
       AND ($2::date IS NULL OR o.order_date >= $2::date)
       AND ($3::date IS NULL OR o.order_date <= $3::date)
       AND ($4::text IS NULL OR o.customer_id = $4::text)
       AND ($5::text IS NULL OR o.status = $5::text)
       AND (
         $6::text IS NULL
         OR EXISTS (
           SELECT 1
           FROM public.order_items f_oi
           WHERE f_oi.org_id = o.org_id
             AND f_oi.order_id = o.order_id
             AND f_oi.product_id = $6::text
         )
       )
       AND (
         $7::date IS NULL
         OR (o.order_date, o.order_id) < ($7::date, $8::text)
       )
     GROUP BY o.order_id, o.order_date, o.status, cu.customer_id, cu.name, cu.city
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $9`,
    [
      orgId,
      fromDate,
      toDate,
      customerId,
      status,
      productId,
      decodedCursor?.orderDate ?? null,
      decodedCursor?.orderId ?? null,
      pageSize + 1,
    ]
  );

  const hasMore = res.rows.length > pageSize;
  const pageRows = hasMore ? res.rows.slice(0, pageSize) : res.rows;
  const orders: OrderListRow[] = pageRows.map((r) => ({
    orderId: r.order_id,
    orderDate: r.order_date,
    status: r.status,
    customerId: r.customer_id,
    customerName: r.customer_name,
    city: r.city,
    lineCount: r.line_count,
    totalUnits: r.total_units,
    orderTotal: r.order_total,
  }));

  const lastRow = orders[orders.length - 1];
  const nextCursor =
    hasMore && lastRow
      ? encodeOrderCursor({ orderDate: lastRow.orderDate, orderId: lastRow.orderId })
      : null;

  const pageTotalCents = orders.reduce(
    (sum, o) => sum + Math.round(Number(o.orderTotal) * 100),
    0
  );

  return {
    orgId,
    filters: { fromDate, toDate, customerId, productId, status },
    pageSize,
    returnedCount: orders.length,
    hasMore,
    nextCursor,
    pageTotal: (pageTotalCents / 100).toFixed(2),
    orders,
  };
}

/**
 * Compact sales summary grouped by `month`, `product`, or `customer`, reusing the
 * same parameterized SQL queries as `answer_business_question`.
 */
export async function getSalesSummary(
  client: Client,
  orgId: string,
  input: SalesSummaryInput
): Promise<SalesSummaryResult> {
  const { fromDate, toDate } = validateDateRange(input.fromDate, input.toDate);
  const includeCancelled = input.includeCancelled ?? false;
  const safeLimit = Math.max(1, Math.min(25, Math.trunc(input.limit ?? 12)));

  const filter: SharedSalesFilter = {
    fromDate,
    toDate,
    includeCancelled,
    limit: safeLimit,
  };

  let rows: Record<string, string | number | null>[];
  switch (input.groupBy) {
    case "month":
      rows = await queryMonthlySales(client, orgId, filter);
      break;
    case "product":
      rows = await queryProductSales(client, orgId, filter);
      break;
    case "customer":
      rows = await queryCustomerSales(client, orgId, filter);
      break;
  }

  const totalsRes = await client.query<{
    order_count: number;
    units_sold: number;
    revenue: string;
  }>(
    `SELECT
       COUNT(DISTINCT o.order_id)::int AS order_count,
       COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
       ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::text AS revenue
     FROM public.orders o
     JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1
       AND ($2::boolean OR o.status <> 'cancelled')
       AND ($3::date IS NULL OR o.order_date >= $3::date)
       AND ($4::date IS NULL OR o.order_date <= $4::date)`,
    [orgId, includeCancelled, fromDate, toDate]
  );

  const totalsRow = totalsRes.rows[0];
  return {
    orgId,
    groupBy: input.groupBy,
    filters: { fromDate, toDate, includeCancelled },
    totals: {
      orderCount: totalsRow?.order_count ?? 0,
      unitsSold: totalsRow?.units_sold ?? 0,
      revenue: totalsRow?.revenue ?? "0.00",
    },
    rowCount: rows.length,
    rows,
  };
}

/**
 * Look up one order and its line items for `orgId`.
 *
 * Book lesson 19.10: Throws the exact same `ResourceNotFoundError("Order not found.")`
 * whether the order does not exist or belongs to another company.
 */
export async function getOrderById(
  client: Client,
  orgId: string,
  orderId: string
): Promise<OrderDetailResult> {
  const cleanOrderId = orderId.trim();
  if (!cleanOrderId) {
    throw new ToolValidationError("orderId is required.");
  }

  const headerRes = await client.query<{
    order_id: string;
    order_date: string;
    status: OrderStatus;
    customer_id: string;
    customer_name: string;
    city: string;
  }>(
    `SELECT
       o.order_id,
       o.order_date::text AS order_date,
       o.status,
       cu.customer_id,
       cu.name AS customer_name,
       cu.city
     FROM public.orders o
     JOIN public.customers cu
       ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     WHERE o.org_id = $1
       AND o.order_id = $2`,
    [orgId, cleanOrderId]
  );

  const header = headerRes.rows[0];
  if (!header) {
    throw new ResourceNotFoundError("Order not found.");
  }

  const itemsRes = await client.query<{
    product_id: string;
    product_name: string;
    quantity: number;
    unit_price: string;
    line_total: string;
  }>(
    `SELECT
       oi.product_id,
       p.name AS product_name,
       oi.quantity,
       oi.unit_price::text AS unit_price,
       ROUND(oi.quantity * oi.unit_price, 2)::text AS line_total
     FROM public.order_items oi
     JOIN public.products p
       ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     WHERE oi.org_id = $1
       AND oi.order_id = $2
     ORDER BY oi.product_id ASC`,
    [orgId, cleanOrderId]
  );

  const items: OrderLineDetail[] = itemsRes.rows.map((r) => ({
    productId: r.product_id,
    productName: r.product_name,
    quantity: r.quantity,
    unitPrice: r.unit_price,
    lineTotal: r.line_total,
  }));

  const totalUnits = items.reduce((sum, i) => sum + i.quantity, 0);
  const totalCents = items.reduce(
    (sum, i) => sum + Math.round(Number(i.lineTotal) * 100),
    0
  );

  return {
    orgId,
    orderId: header.order_id,
    orderDate: header.order_date,
    status: header.status,
    customerId: header.customer_id,
    customerName: header.customer_name,
    city: header.city,
    lineCount: items.length,
    totalUnits,
    orderTotal: (totalCents / 100).toFixed(2),
    items,
  };
}

/**
 * Create an order and its line items inside the caller's active tenant transaction.
 *
 * - Validates customer, date, status, item quantities, and rejects duplicate product IDs.
 * - Copies each product's current `products.catalog_price` into `order_items.unit_price`
 *   so historical order prices never change if catalog prices change later.
 * - Returns identical "not found" errors whether a customer or product is missing or
 *   belongs to another company (book lesson 19.10).
 * - Because the caller runs this inside `forTenant(...)`, any error rolls back both
 *   the order header and all line items atomically.
 */
export async function createOrder(
  client: Client,
  orgId: string,
  input: CreateOrderInput
): Promise<OrderDetailResult> {
  const customerId = input.customerId.trim();
  if (!customerId) {
    throw new ToolValidationError("customerId is required.");
  }
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new ToolValidationError("An order must include at least one line item.");
  }
  if (input.items.length > 50) {
    throw new ToolValidationError("An order may contain at most 50 distinct line items.");
  }

  const orderDate = input.orderDate
    ? validateIsoDate(input.orderDate, "orderDate")
    : new Date().toISOString().slice(0, 10);
  const status: CreatableOrderStatus = input.status ?? "pending";

  const seenProducts = new Set<string>();
  const cleanItems: CreateOrderItemInput[] = [];
  for (const item of input.items) {
    const productId = item.productId.trim();
    if (!productId) {
      throw new ToolValidationError("Every line item must have a non-empty productId.");
    }
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 10_000) {
      throw new ToolValidationError(
        `Invalid quantity for product "${productId}": must be a whole number between 1 and 10,000.`
      );
    }
    if (seenProducts.has(productId)) {
      throw new ToolValidationError(
        `Duplicate productId "${productId}" in items. Combine quantities for the same product into one line.`
      );
    }
    seenProducts.add(productId);
    cleanItems.push({ productId, quantity: item.quantity });
  }

  // 1. Verify customer belongs to this company (identical error if missing or another org's).
  const customerRes = await client.query<{
    customer_id: string;
    name: string;
    city: string;
  }>(
    `SELECT customer_id, name, city
     FROM public.customers
     WHERE org_id = $1
       AND customer_id = $2`,
    [orgId, customerId]
  );
  const customer = customerRes.rows[0];
  if (!customer) {
    throw new ResourceNotFoundError(
      "Customer not found. Check the customerId and try again."
    );
  }

  // 2. Look up all requested products in this company to snapshot current catalog_price.
  const productIds = cleanItems.map((i) => i.productId);
  const productsRes = await client.query<{
    product_id: string;
    name: string;
    catalog_price: string;
  }>(
    `SELECT product_id, name, catalog_price::text AS catalog_price
     FROM public.products
     WHERE org_id = $1
       AND product_id = ANY($2::text[])`,
    [orgId, productIds]
  );

  const productById = new Map(productsRes.rows.map((p) => [p.product_id, p]));
  if (productById.size !== productIds.length) {
    // Identical message whether a product ID does not exist or belongs to another company.
    throw new ResourceNotFoundError(
      "One or more products were not found. Check the product IDs and try again."
    );
  }

  // 3. Insert order header and line items atomically in the caller's transaction.
  const year = orderDate.slice(0, 4);
  const orderId = `ORD-${year}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

  await client.query(
    `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
     VALUES ($1, $2, $3, $4::date, $5)`,
    [orgId, orderId, customer.customer_id, orderDate, status]
  );

  const insertedItems: OrderLineDetail[] = [];
  let totalUnits = 0;
  let totalCents = 0;

  for (const item of cleanItems) {
    const product = productById.get(item.productId)!;
    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5::numeric)`,
      [orgId, orderId, product.product_id, item.quantity, product.catalog_price]
    );

    const lineCents = Math.round(Number(product.catalog_price) * 100) * item.quantity;
    totalUnits += item.quantity;
    totalCents += lineCents;
    insertedItems.push({
      productId: product.product_id,
      productName: product.name,
      quantity: item.quantity,
      unitPrice: product.catalog_price,
      lineTotal: (lineCents / 100).toFixed(2),
    });
  }

  return {
    orgId,
    orderId,
    orderDate,
    status,
    customerId: customer.customer_id,
    customerName: customer.name,
    city: customer.city,
    lineCount: insertedItems.length,
    totalUnits,
    orderTotal: (totalCents / 100).toFixed(2),
    items: insertedItems,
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
    (row) =>
      `| ${columns
        .map((col) => {
          const val = row[col];
          return val === null || val === undefined ? "" : String(val).replace(/\|/g, "\\|");
        })
        .join(" | ")} |`
  );
  return [header, sep, ...body].join("\n");
}

export function formatBusinessQuestionAsText(result: BusinessQuestionResult): string {
  const lines: string[] = [
    `Question: ${result.question}`,
    `Summary: ${result.description}`,
    `Company: ${result.orgId} | Rows: ${result.rowCount}`,
    "",
  ];

  if (result.rows.length === 0) {
    lines.push(
      `No matching rows found for company ${result.orgId}. If this company has not been seeded yet, run: npm run db:seed -- ${result.orgId}`
    );
  } else {
    lines.push(formatRowsAsMarkdownTable(result.rows));
  }

  return lines.join("\n").trim();
}

export function formatComparisonAsText(result: DesignComparisonResult): string {
  const lines: string[] = [
    `Design Comparison: ${result.question} (company ${result.orgId})`,
    "",
    `### Flat Spreadsheet (${result.flatSummary.source} — ${result.flatSummary.rowCount} rows)`,
    formatRowsAsMarkdownTable(result.flatSummary.rows),
    "",
    `### Normalized 3NF (${result.normalizedSummary.source} — ${result.normalizedSummary.rowCount} rows)`,
    formatRowsAsMarkdownTable(result.normalizedSummary.rows),
    "",
    "### Differences & Anomalies",
    ...result.anomalies.map((a) => `- ${a}`),
  ];

  return lines.join("\n").trim();
}

export function formatOrderListAsText(result: ListOrdersResult): string {
  const activeFilters: string[] = [];
  if (result.filters.fromDate) activeFilters.push(`from=${result.filters.fromDate}`);
  if (result.filters.toDate) activeFilters.push(`to=${result.filters.toDate}`);
  if (result.filters.customerId) activeFilters.push(`customer=${result.filters.customerId}`);
  if (result.filters.productId) activeFilters.push(`product=${result.filters.productId}`);
  if (result.filters.status) activeFilters.push(`status=${result.filters.status}`);

  const lines: string[] = [
    `Orders for company ${result.orgId} (${result.returnedCount} returned, page total: $${result.pageTotal})`,
    `Filters: ${activeFilters.length > 0 ? activeFilters.join(", ") : "none"}`,
    "",
  ];

  if (result.orders.length === 0) {
    lines.push("No matching orders found.");
  } else {
    lines.push(
      formatRowsAsMarkdownTable(
        result.orders.map((o) => ({
          order_id: o.orderId,
          order_date: o.orderDate,
          status: o.status,
          customer: `${o.customerId} (${o.customerName})`,
          city: o.city,
          lines: o.lineCount,
          units: o.totalUnits,
          total: `$${o.orderTotal}`,
        }))
      )
    );
  }

  lines.push("");
  if (result.hasMore && result.nextCursor) {
    lines.push(
      `More orders are available. Call list_orders again with cursor: "${result.nextCursor}"`
    );
  } else {
    lines.push("End of results (no further pages).");
  }

  return lines.join("\n").trim();
}

export function formatSalesSummaryAsText(result: SalesSummaryResult): string {
  const range =
    result.filters.fromDate || result.filters.toDate
      ? `${result.filters.fromDate ?? "..."} to ${result.filters.toDate ?? "..."}`
      : "all dates";

  const lines: string[] = [
    `Sales Summary by ${result.groupBy} (company ${result.orgId})`,
    `Date range: ${range} | Cancelled orders: ${result.filters.includeCancelled ? "included" : "excluded"}`,
    `Overall totals: ${result.totals.orderCount} orders | ${result.totals.unitsSold} units | $${result.totals.revenue} revenue`,
    "",
  ];

  if (result.rows.length === 0) {
    lines.push("No matching sales rows found.");
  } else {
    lines.push(formatRowsAsMarkdownTable(result.rows));
  }

  return lines.join("\n").trim();
}

export function formatOrderDetailAsText(
  result: OrderDetailResult,
  heading: string = "Order Details"
): string {
  const lines: string[] = [
    `${heading}: ${result.orderId} (${result.status})`,
    `Date: ${result.orderDate} | Customer: ${result.customerId} — ${result.customerName} (${result.city})`,
    `Lines: ${result.lineCount} | Total units: ${result.totalUnits} | Order total: $${result.orderTotal}`,
    "",
    formatRowsAsMarkdownTable(
      result.items.map((i) => ({
        product_id: i.productId,
        product_name: i.productName,
        quantity: i.quantity,
        unit_price: `$${i.unitPrice}`,
        line_total: `$${i.lineTotal}`,
      }))
    ),
  ];

  return lines.join("\n").trim();
}

/**
 * Fetches the signed-in company's customer and product catalog to populate the
 * interactive `OrderForm` MCP App widget (strictly scoped by `org_id` + FORCED RLS).
 */
export async function getOrderFormCatalog(
  client: Client,
  orgId: string,
  prefill: OrderFormPrefillInput = {}
): Promise<OrderFormCatalogResult> {
  const cleanDate = prefill.orderDate ? validateIsoDate(prefill.orderDate, "orderDate") : null;

  const [customersRes, productsRes] = await Promise.all([
    client.query<{ customer_id: string; name: string; city: string }>(
      `SELECT customer_id, name, city
       FROM public.customers
       WHERE org_id = $1
       ORDER BY name ASC, customer_id ASC
       LIMIT 100`,
      [orgId]
    ),
    client.query<{
      product_id: string;
      name: string;
      category_name: string;
      catalog_price: string;
    }>(
      `SELECT
         p.product_id,
         p.name,
         c.name AS category_name,
         p.catalog_price::text AS catalog_price
       FROM public.products p
       JOIN public.categories c
         ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE p.org_id = $1
       ORDER BY c.name ASC, p.name ASC, p.product_id ASC
       LIMIT 100`,
      [orgId]
    ),
  ]);

  const todayUtc = new Date().toISOString().slice(0, 10);

  return {
    orgId,
    todayUtc,
    customers: customersRes.rows.map((row) => ({
      customerId: row.customer_id,
      name: row.name,
      city: row.city,
    })),
    products: productsRes.rows.map((row) => ({
      productId: row.product_id,
      name: row.name,
      categoryName: row.category_name,
      catalogPrice: row.catalog_price,
    })),
    prefill: {
      customerId: prefill.customerId?.trim() || null,
      productId: prefill.productId?.trim() || null,
      quantity: prefill.quantity ?? null,
      orderDate: cleanDate,
      status: prefill.status ?? null,
    },
  };
}

export function formatOrderFormCatalogAsText(result: OrderFormCatalogResult): string {
  const lines: string[] = [
    `Order Entry Form catalog for company ${result.orgId} (today UTC: ${result.todayUtc})`,
    `Available customers: ${result.customers.length} | Available products: ${result.products.length}`,
    "",
  ];

  if (result.customers.length === 0) {
    lines.push("Customers: none found for your company.");
  } else {
    lines.push("### Customers");
    lines.push(
      formatRowsAsMarkdownTable(
        result.customers.map((c) => ({
          customer_id: c.customerId,
          name: c.name,
          city: c.city,
        }))
      )
    );
  }

  lines.push("");

  if (result.products.length === 0) {
    lines.push("Products: none found for your company.");
  } else {
    lines.push("### Products");
    lines.push(
      formatRowsAsMarkdownTable(
        result.products.map((p) => ({
          product_id: p.productId,
          name: p.name,
          category: p.categoryName,
          catalog_price: `$${p.catalogPrice}`,
        }))
      )
    );
  }

  lines.push("");
  lines.push(
    "In clients that render MCP Apps, use the interactive Order Form widget to submit. " +
      "In text-only clients, reply with customerId and items[] and call create_order."
  );

  return lines.join("\n").trim();
}
