import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import { forTenant } from "../db/worker";
import { logSafeDbError, safeDbErrorMessage, toolError } from "../shared/errors";
import {
  BUSINESS_QUESTIONS,
  COMPARISON_QUESTIONS,
  CREATABLE_ORDER_STATUSES,
  ORDER_STATUSES,
  SUMMARY_GROUP_BY,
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
} from "./queries";

const RowRecordSchema = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));
const IsoDateInput = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format (e.g. 2025-06-01).");

const OrderLineDetailSchema = z.object({
  productId: z.string(),
  productName: z.string(),
  quantity: z.number().int(),
  unitPrice: z.string(),
  lineTotal: z.string(),
});

const OrderDetailOutputSchema = z.object({
  orgId: z.string(),
  orderId: z.string(),
  orderDate: z.string(),
  status: z.enum(ORDER_STATUSES),
  customerId: z.string(),
  customerName: z.string(),
  city: z.string(),
  lineCount: z.number().int(),
  totalUnits: z.number().int(),
  orderTotal: z.string(),
  items: z.array(OrderLineDetailSchema),
});

/**
 * Registers all Postgres sales tools, every single one routed through `forTenant(tenant, ...)`
 * over Hyperdrive (least-privilege `stockroom_connector` role + transaction-local RLS).
 *
 * Never accepts SQL, an organization ID, or a unit price from the model.
 * Returns full readable text in `content[0].text` (so clients like Claude that ignore
 * `structuredContent` still receive complete output) alongside `structuredContent`.
 */
export function registerSalesTools(server: McpServer, tenant: TenantContext | null): void {
  if (!tenant) {
    const unauthMsg =
      "Sales tools require a signed-in company context. Sign in through OAuth first.";

    server.registerTool(
      "describe_schema",
      {
        title: "Describe sales schema",
        description:
          "Inspect the normalized 3NF sales database schema (tables, columns, primary keys, foreign keys, and row counts) for your company. Requires sign-in.",
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      () => toolError(unauthMsg)
    );

    server.registerTool(
      "answer_business_question",
      {
        title: "Answer a sales business question",
        description:
          "Run one of ten fixed, parameterized read-only sales queries for your company. Requires sign-in.",
        inputSchema: z.object({
          question: z.enum(BUSINESS_QUESTIONS),
          limit: z.number().int().min(1).max(50).optional(),
        }),
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      () => toolError(unauthMsg)
    );

    server.registerTool(
      "compare_designs",
      {
        title: "Compare flat vs. normalized schema",
        description:
          "Compare a sales question across the unnormalized staging.flat_sales table and your company's normalized 3NF tables. Requires sign-in.",
        inputSchema: z.object({
          question: z.enum(COMPARISON_QUESTIONS),
        }),
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      () => toolError(unauthMsg)
    );

    server.registerTool(
      "list_orders",
      {
        title: "List orders (paginated)",
        description:
          "Page through your company's orders with optional date range, customer, product, and status filters. Requires sign-in.",
        inputSchema: z.object({
          fromDate: IsoDateInput.optional(),
          toDate: IsoDateInput.optional(),
          customerId: z.string().trim().min(1).max(64).optional(),
          productId: z.string().trim().min(1).max(64).optional(),
          status: z.enum(ORDER_STATUSES).optional(),
          limit: z.number().int().min(1).max(25).optional(),
          cursor: z.string().max(256).optional(),
        }),
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      () => toolError(unauthMsg)
    );

    server.registerTool(
      "get_sales_summary",
      {
        title: "Get sales summary",
        description:
          "Return compact sales totals grouped by month, product, or customer for your company. Requires sign-in.",
        inputSchema: z.object({
          groupBy: z.enum(SUMMARY_GROUP_BY),
          fromDate: IsoDateInput.optional(),
          toDate: IsoDateInput.optional(),
          includeCancelled: z.boolean().optional(),
          limit: z.number().int().min(1).max(25).optional(),
        }),
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      () => toolError(unauthMsg)
    );

    server.registerTool(
      "get_order",
      {
        title: "Get order details",
        description: "Fetch one order and its line items by orderId for your company. Requires sign-in.",
        inputSchema: z.object({
          orderId: z.string().trim().min(1).max(64),
        }),
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      () => toolError(unauthMsg)
    );

    server.registerTool(
      "create_order",
      {
        title: "Create a sales order",
        description:
          "Create a new sales order and its line items atomically for your company, snapshotting each product's current catalog price. Requires sign-in.",
        inputSchema: z.object({
          customerId: z.string().trim().min(1).max(64),
          orderDate: IsoDateInput.optional(),
          status: z.enum(CREATABLE_ORDER_STATUSES).optional(),
          items: z
            .array(
              z.object({
                productId: z.string().trim().min(1).max(64),
                quantity: z.number().int().min(1).max(10_000),
              })
            )
            .min(1)
            .max(50),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      () => toolError(unauthMsg)
    );
    return;
  }

  // 1. describe_schema
  server.registerTool(
    "describe_schema",
    {
      title: "Describe sales schema",
      description:
        "Use this tool when the user asks what tables, columns, primary keys, foreign keys, or row counts exist in the sales database, or before explaining how the data is structured. " +
        "Returns the normalized 3NF schema (categories, customers, products, orders, order_items) with live row counts scoped to the signed-in user's company. Read-only.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        orgId: z.string(),
        tables: z.array(
          z.object({
            table: z.string(),
            rowCount: z.number().int(),
            columns: z.array(
              z.object({
                name: z.string(),
                dataType: z.string(),
                nullable: z.boolean(),
              })
            ),
            primaryKey: z.array(z.string()),
            foreignKeys: z.array(
              z.object({
                columns: z.array(z.string()),
                referencesTable: z.string(),
                referencesColumns: z.array(z.string()),
              })
            ),
          })
        ),
        notes: z.array(z.string()),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const result = await forTenant(tenant, (client) =>
          describeCompanySchema(client, tenant.orgId)
        );
        return {
          content: [{ type: "text", text: formatSchemaAsText(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (error) {
        logSafeDbError("describe_schema", error);
        return toolError(safeDbErrorMessage(error, "Describing the sales schema"));
      }
    }
  );

  // 2. answer_business_question
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales business question",
      description:
        "Use this tool to answer specific pre-defined analytics questions for the signed-in user's company using one of ten fixed, parameterized SQL queries (never raw SQL). " +
        "For date-filtered totals by month, product, or customer, prefer get_sales_summary. For paging through orders, prefer list_orders. Read-only.",
      inputSchema: z.object({
        question: z
          .enum(BUSINESS_QUESTIONS)
          .describe(
            "Which fixed business query to run: monthly_revenue, top_products, revenue_by_category, top_customers, revenue_by_city, order_status_breakdown, average_order_value_by_month, repeat_customers, price_change_impact, or recent_orders."
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe(
            "Optional max rows (1-50, default 10) for ranked/list questions: top_products, top_customers, repeat_customers, recent_orders."
          ),
      }),
      outputSchema: z.object({
        question: z.enum(BUSINESS_QUESTIONS),
        description: z.string(),
        orgId: z.string(),
        rowCount: z.number().int(),
        rows: z.array(RowRecordSchema),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ question, limit }) => {
      try {
        const result = await forTenant(tenant, (client) =>
          runBusinessQuestion(client, tenant.orgId, question, limit)
        );
        return {
          content: [{ type: "text", text: formatBusinessQuestionAsText(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (error) {
        logSafeDbError("answer_business_question", error);
        return toolError(safeDbErrorMessage(error, `Running business question "${question}"`));
      }
    }
  );

  // 3. compare_designs
  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat vs. normalized schema",
      description:
        "Use this tool when the user asks why normalization matters, wants to see update/insert/delete or 1NF anomalies, or wants to compare results between the unnormalized staging.flat_sales table and the normalized 3NF tables. Read-only.",
      inputSchema: z.object({
        question: z
          .enum(COMPARISON_QUESTIONS)
          .describe(
            "Which comparison to run: revenue_by_product, revenue_by_category, customer_cities, or single_order_customers."
          ),
      }),
      outputSchema: z.object({
        question: z.enum(COMPARISON_QUESTIONS),
        orgId: z.string(),
        flatSummary: z.object({
          source: z.string(),
          rowCount: z.number().int(),
          rows: z.array(RowRecordSchema),
        }),
        normalizedSummary: z.object({
          source: z.string(),
          rowCount: z.number().int(),
          rows: z.array(RowRecordSchema),
        }),
        anomalies: z.array(z.string()),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      try {
        const result = await forTenant(tenant, (client) =>
          compareDesigns(client, tenant.orgId, question)
        );
        return {
          content: [{ type: "text", text: formatComparisonAsText(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (error) {
        logSafeDbError("compare_designs", error);
        return toolError(safeDbErrorMessage(error, `Comparing schema designs for "${question}"`));
      }
    }
  );

  // 4. list_orders (Prompt 4: filters + cursor pagination, bounded for context)
  server.registerTool(
    "list_orders",
    {
      title: "List orders (paginated)",
      description:
        "Use this tool to browse or page through orders for the signed-in user's company. " +
        "Supports optional filters (fromDate, toDate, customerId, productId, status) and cursor pagination " +
        "(pass nextCursor from the previous response as cursor to fetch the next page). " +
        "Returns at most 25 orders per page (default 10) to stay compact in context. Read-only.",
      inputSchema: z.object({
        fromDate: IsoDateInput.optional().describe("Inclusive start date (YYYY-MM-DD)."),
        toDate: IsoDateInput.optional().describe("Inclusive end date (YYYY-MM-DD)."),
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Filter to a specific customer ID (e.g. CUST-01)."),
        productId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Filter to orders containing this product ID (e.g. PROD-01)."),
        status: z
          .enum(ORDER_STATUSES)
          .optional()
          .describe("Optional order status filter: pending, completed, shipped, or cancelled."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .optional()
          .describe("Page size (1-25, default 10)."),
        cursor: z
          .string()
          .max(256)
          .optional()
          .describe("Opaque pagination cursor returned as nextCursor by a previous list_orders call."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        filters: z.object({
          fromDate: z.string().nullable(),
          toDate: z.string().nullable(),
          customerId: z.string().nullable(),
          productId: z.string().nullable(),
          status: z.enum(ORDER_STATUSES).nullable(),
        }),
        pageSize: z.number().int(),
        returnedCount: z.number().int(),
        hasMore: z.boolean(),
        nextCursor: z.string().nullable(),
        pageTotal: z.string(),
        orders: z.array(
          z.object({
            orderId: z.string(),
            orderDate: z.string(),
            status: z.enum(ORDER_STATUSES),
            customerId: z.string(),
            customerName: z.string(),
            city: z.string(),
            lineCount: z.number().int(),
            totalUnits: z.number().int(),
            orderTotal: z.string(),
          })
        ),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const result = await forTenant(tenant, (client) =>
          listOrders(client, tenant.orgId, args)
        );
        return {
          content: [{ type: "text", text: formatOrderListAsText(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (error) {
        logSafeDbError("list_orders", error);
        return toolError(safeDbErrorMessage(error, "Listing orders"));
      }
    }
  );

  // 5. get_sales_summary (Prompt 4: totals by month, product, or customer)
  server.registerTool(
    "get_sales_summary",
    {
      title: "Get sales summary",
      description:
        "Use this tool when the user asks for sales totals grouped by month, product, or customer, optionally filtered to a date range. " +
        "Returns overall totals plus a compact grouped table (at most 25 rows, default 12). Excludes cancelled orders unless includeCancelled is true. Read-only.",
      inputSchema: z.object({
        groupBy: z
          .enum(SUMMARY_GROUP_BY)
          .describe("Dimension to summarize by: month, product, or customer."),
        fromDate: IsoDateInput.optional().describe("Optional inclusive start date (YYYY-MM-DD)."),
        toDate: IsoDateInput.optional().describe("Optional inclusive end date (YYYY-MM-DD)."),
        includeCancelled: z
          .boolean()
          .optional()
          .describe("Set true to include cancelled orders (default false)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .optional()
          .describe("Maximum grouped rows to return (1-25, default 12)."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        groupBy: z.enum(SUMMARY_GROUP_BY),
        filters: z.object({
          fromDate: z.string().nullable(),
          toDate: z.string().nullable(),
          includeCancelled: z.boolean(),
        }),
        totals: z.object({
          orderCount: z.number().int(),
          unitsSold: z.number().int(),
          revenue: z.string(),
        }),
        rowCount: z.number().int(),
        rows: z.array(RowRecordSchema),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const result = await forTenant(tenant, (client) =>
          getSalesSummary(client, tenant.orgId, args)
        );
        return {
          content: [{ type: "text", text: formatSalesSummaryAsText(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (error) {
        logSafeDbError("get_sales_summary", error);
        return toolError(safeDbErrorMessage(error, "Summarizing sales"));
      }
    }
  );

  // 6. get_order (single-order lookup with identical "not found" across missing/foreign rows)
  server.registerTool(
    "get_order",
    {
      title: "Get order details",
      description:
        "Use this tool to inspect a single order and all of its line items by orderId within the signed-in user's company. Read-only.",
      inputSchema: z.object({
        orderId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .describe("The order ID to fetch (e.g. ORD-2025-049)."),
      }),
      outputSchema: OrderDetailOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ orderId }) => {
      try {
        const result = await forTenant(tenant, (client) =>
          getOrderById(client, tenant.orgId, orderId)
        );
        return {
          content: [{ type: "text", text: formatOrderDetailAsText(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (error) {
        logSafeDbError("get_order", error);
        return toolError(safeDbErrorMessage(error, "Fetching order details"));
      }
    }
  );

  // 7. create_order (Prompt 5: strict validation + single transaction + price snapshot)
  server.registerTool(
    "create_order",
    {
      title: "Create a sales order",
      description:
        "Create a new sales order and its line items atomically in one transaction for the signed-in user's company. " +
        "Validates that the customer and every product exist in your company, rejects duplicate product IDs in the same order, " +
        "and copies each product's current catalog_price into order_items.unit_price. Never accepts custom prices or an org ID.",
      inputSchema: z.object({
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .describe("Existing customer ID in your company (e.g. CUST-01)."),
        orderDate: IsoDateInput.optional().describe(
          "Optional order date in YYYY-MM-DD format (defaults to today in UTC)."
        ),
        status: z
          .enum(CREATABLE_ORDER_STATUSES)
          .optional()
          .describe("Initial order status: pending (default), completed, or shipped."),
        items: z
          .array(
            z.object({
              productId: z
                .string()
                .trim()
                .min(1)
                .max(64)
                .describe("Existing product ID in your company (e.g. PROD-01)."),
              quantity: z
                .number()
                .int()
                .min(1)
                .max(10_000)
                .describe("Whole number of units ordered (1 to 10,000)."),
            })
          )
          .min(1)
          .max(50)
          .describe("At least one distinct product line item (max 50 lines)."),
      }),
      outputSchema: OrderDetailOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const result = await forTenant(tenant, (client) =>
          createOrder(client, tenant.orgId, args)
        );
        return {
          content: [
            { type: "text", text: formatOrderDetailAsText(result, "Created Order") },
          ],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (error) {
        logSafeDbError("create_order", error);
        return toolError(safeDbErrorMessage(error, "Creating the order"));
      }
    }
  );
}
