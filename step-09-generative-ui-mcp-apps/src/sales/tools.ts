import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { forTenant } from "../db/worker";
import { logSafeDbError, safeDbErrorMessage, toolError } from "../shared/errors";
import type { TenantContext } from "../tenant/index";
import { applyPayloadBudget } from "../widgets/payload";
import { WIDGET_URIS } from "../widgets/resources";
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
  formatOrderFormCatalogAsText,
  formatOrderListAsText,
  formatSalesSummaryAsText,
  formatSchemaAsText,
  getOrderById,
  getOrderFormCatalog,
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
 * (the tenant router picks shared vs. dedicated Hyperdrive transparently; no tool code ever
 * inspects `tenant.tier` or `tenant.dbBinding`).
 *
 * Step 09 links three fixed MCP Apps widgets via standard `_meta.ui.resourceUri`:
 *   - `list_orders`       -> `OrdersTable` (`ui://stockroom/orders-table.html`)
 *   - `get_sales_summary` -> `SalesChart`  (`ui://stockroom/sales-chart.html`)
 *   - `open_order_form`   -> `OrderForm`   (`ui://stockroom/order-form.html`, calls `create_order`)
 *
 * Every tool returns full readable text in `content[0].text` alongside `structuredContent`
 * so Claude and text-only clients always have a complete answer behind every screen.
 * Never accepts SQL, an organization ID, a user ID, or a unit price from the model.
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

    registerAppTool(
      server,
      "list_orders",
      {
        title: "List orders (OrdersTable widget)",
        description:
          "Opens the interactive OrdersTable widget to browse, filter, and page through your company's individual orders. Requires sign-in.",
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
        _meta: { ui: { resourceUri: WIDGET_URIS.ORDERS_TABLE } },
      },
      () => toolError(unauthMsg)
    );

    registerAppTool(
      server,
      "get_sales_summary",
      {
        title: "Get sales summary (SalesChart widget)",
        description:
          "Opens the interactive SalesChart widget showing revenue, orders, and units grouped by month, product, or customer for your company. Requires sign-in.",
        inputSchema: z.object({
          groupBy: z.enum(SUMMARY_GROUP_BY),
          fromDate: IsoDateInput.optional(),
          toDate: IsoDateInput.optional(),
          includeCancelled: z.boolean().optional(),
          limit: z.number().int().min(1).max(25).optional(),
        }),
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
        _meta: { ui: { resourceUri: WIDGET_URIS.SALES_CHART } },
      },
      () => toolError(unauthMsg)
    );

    registerAppTool(
      server,
      "open_order_form",
      {
        title: "Open order entry form (OrderForm widget)",
        description:
          "Opens the interactive OrderForm widget preloaded with your company's customers and products so the user can enter and submit a new order. Requires sign-in.",
        inputSchema: z.object({
          customerId: z.string().trim().min(1).max(64).optional(),
          productId: z.string().trim().min(1).max(64).optional(),
          quantity: z.number().int().min(1).max(10_000).optional(),
          orderDate: IsoDateInput.optional(),
          status: z.enum(CREATABLE_ORDER_STATUSES).optional(),
        }),
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
        _meta: { ui: { resourceUri: WIDGET_URIS.ORDER_FORM } },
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
        "Use this text-only analytics tool for specialized questions not covered by the interactive widgets (such as revenue_by_category, revenue_by_city, order_status_breakdown, average_order_value_by_month, repeat_customers, or price_change_impact). " +
        "Do NOT pick this when the user wants to browse/filter orders (use list_orders to show the OrdersTable widget) or wants a sales chart/summary by month, product, or customer (use get_sales_summary to show the SalesChart widget). Read-only.",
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

  // 4. list_orders -> OrdersTable widget
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders (OrdersTable widget)",
      description:
        "Opens the interactive OrdersTable widget in chat to show, browse, filter, or page through individual orders for the signed-in user's company. " +
        "Use this tool whenever the user asks to see orders, recent orders, pending/shipped/completed/cancelled orders, or orders for a customer, product, or date range — do NOT use get_sales_summary or answer_business_question(recent_orders) for order lists. " +
        "The widget lets the user filter by status/date, click Next/Previous pages, and expand any order's line items directly. Returns at most 25 orders per page (default 10) plus a full text fallback. Read-only.",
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
        truncated: z.boolean().optional(),
        omittedCount: z.number().int().optional(),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.ORDERS_TABLE } },
    },
    async (args) => {
      try {
        const result = await forTenant(tenant, (client) =>
          listOrders(client, tenant.orgId, args)
        );
        const budgeted = applyPayloadBudget(
          result as unknown as Record<string, unknown>,
          "orders"
        );
        return {
          content: [{ type: "text", text: formatOrderListAsText(result) }],
          structuredContent: budgeted.payload,
        };
      } catch (error) {
        logSafeDbError("list_orders", error);
        return toolError(safeDbErrorMessage(error, "Listing orders"));
      }
    }
  );

  // 5. get_sales_summary -> SalesChart widget
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Get sales summary (SalesChart widget)",
      description:
        "Opens the interactive SalesChart widget in chat to visualize revenue, order counts, and units sold grouped by month, product, or customer for the signed-in user's company. " +
        "Use this tool whenever the user asks for a sales chart, revenue trend, monthly breakdown, top products chart, or top customers chart — do NOT use list_orders for aggregated charts. " +
        "The widget lets the user switch between Month, Product, and Customer views, toggle cancelled orders, and switch between Chart and accessible Table views. Excludes cancelled orders unless includeCancelled is true. Returns a full text fallback. Read-only.",
      inputSchema: z.object({
        groupBy: z
          .enum(SUMMARY_GROUP_BY)
          .describe("Dimension to chart and summarize by: month, product, or customer."),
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
          .describe("Maximum grouped bars/rows to return (1-25, default 12)."),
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
        truncated: z.boolean().optional(),
        omittedCount: z.number().int().optional(),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.SALES_CHART } },
    },
    async (args) => {
      try {
        const result = await forTenant(tenant, (client) =>
          getSalesSummary(client, tenant.orgId, args)
        );
        const budgeted = applyPayloadBudget(
          result as unknown as Record<string, unknown>,
          "rows"
        );
        return {
          content: [{ type: "text", text: formatSalesSummaryAsText(result) }],
          structuredContent: budgeted.payload,
        };
      } catch (error) {
        logSafeDbError("get_sales_summary", error);
        return toolError(safeDbErrorMessage(error, "Summarizing sales"));
      }
    }
  );

  // 6. open_order_form -> OrderForm widget (calls create_order through the host)
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open order entry form (OrderForm widget)",
      description:
        "Opens the interactive OrderForm widget in chat, preloaded with the signed-in company's customer and product catalog, so the user can choose a customer, add products and quantities, review estimated totals, and submit a new order. " +
        "Use this tool whenever the user asks to place, enter, or create a new order interactively (for example 'I want to place a new order' or 'open the order form') or has not given every exact customerId/productId/quantity yet. " +
        "Submitting the form calls create_order through the host as the signed-in user. Returns a full text catalog fallback for non-UI clients. Read-only.",
      inputSchema: z.object({
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Optional customer ID to pre-select in the form (e.g. CUST-01)."),
        productId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Optional product ID to pre-select on the first line (e.g. PROD-01)."),
        quantity: z
          .number()
          .int()
          .min(1)
          .max(10_000)
          .optional()
          .describe("Optional initial quantity for the first line item (1 to 10,000)."),
        orderDate: IsoDateInput.optional().describe(
          "Optional order date to prefill (YYYY-MM-DD, defaults to today UTC)."
        ),
        status: z
          .enum(CREATABLE_ORDER_STATUSES)
          .optional()
          .describe("Optional initial order status to pre-select: pending, completed, or shipped."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        todayUtc: z.string(),
        customers: z.array(
          z.object({
            customerId: z.string(),
            name: z.string(),
            city: z.string(),
          })
        ),
        products: z.array(
          z.object({
            productId: z.string(),
            name: z.string(),
            categoryName: z.string(),
            catalogPrice: z.string(),
          })
        ),
        prefill: z.object({
          customerId: z.string().nullable(),
          productId: z.string().nullable(),
          quantity: z.number().int().nullable(),
          orderDate: z.string().nullable(),
          status: z.enum(CREATABLE_ORDER_STATUSES).nullable(),
        }),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.ORDER_FORM } },
    },
    async (args) => {
      try {
        const result = await forTenant(tenant, (client) =>
          getOrderFormCatalog(client, tenant.orgId, args)
        );
        return {
          content: [{ type: "text", text: formatOrderFormCatalogAsText(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (error) {
        logSafeDbError("open_order_form", error);
        return toolError(safeDbErrorMessage(error, "Loading the order entry form catalog"));
      }
    }
  );

  // 7. get_order
  server.registerTool(
    "get_order",
    {
      title: "Get order details",
      description:
        "Use this tool to inspect a single order and all of its line items by exact orderId within the signed-in user's company (also called by the OrdersTable widget when expanding an order row). Read-only.",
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

  // 8. create_order (called directly or via OrderForm widget's `callServerTool`)
  server.registerTool(
    "create_order",
    {
      title: "Create a sales order",
      description:
        "Create a new sales order and its line items atomically in one transaction for the signed-in user's company. " +
        "Called by the OrderForm widget on submit, or directly when the user explicitly provides exact customerId, productId(s), and quantities and asks to submit immediately without opening a form (otherwise prefer open_order_form so the user can review and submit interactively). " +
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
