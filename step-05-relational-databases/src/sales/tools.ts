import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import { withWorkerDb } from "../db/worker";
import { errorMessage, toolError } from "../shared/errors";
import {
  BUSINESS_QUESTIONS,
  COMPARISON_QUESTIONS,
  compareDesigns,
  describeCompanySchema,
  formatBusinessQuestionAsText,
  formatComparisonAsText,
  formatSchemaAsText,
  runBusinessQuestion,
} from "./queries";

const RowRecordSchema = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));

/**
 * Registers the three read-only Postgres sales tools, all scoped to `tenant.orgId`.
 * Never accepts SQL or an organization ID from the model.
 * Full results are returned in `content[0].text` (so clients like Claude that ignore
 * `structuredContent` still see every row and explanation) as well as `structuredContent`.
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
        annotations: { readOnlyHint: true },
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
        annotations: { readOnlyHint: true },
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
        annotations: { readOnlyHint: true },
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
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const result = await withWorkerDb((client) =>
          describeCompanySchema(client, tenant.orgId)
        );
        return {
          content: [{ type: "text", text: formatSchemaAsText(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (error) {
        return toolError(
          `Failed to describe sales schema: ${errorMessage(error)}. Check that DATABASE_URL is configured and migrations have been applied.`
        );
      }
    }
  );

  // 2. answer_business_question
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales business question",
      description:
        "Use this tool to answer sales analytics questions for the signed-in user's company using one of ten fixed, parameterized SQL queries (never raw SQL). " +
        "Choose the closest question from the enum: monthly_revenue, top_products, revenue_by_category, top_customers, revenue_by_city, order_status_breakdown, average_order_value_by_month, repeat_customers, price_change_impact, or recent_orders. " +
        "Do not use this tool to compare flat vs. normalized tables — use compare_designs for that. Read-only.",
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
      annotations: { readOnlyHint: true },
    },
    async ({ question, limit }) => {
      try {
        const result = await withWorkerDb((client) =>
          runBusinessQuestion(client, tenant.orgId, question, limit)
        );
        return {
          content: [{ type: "text", text: formatBusinessQuestionAsText(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (error) {
        return toolError(
          `Failed to run business question "${question}": ${errorMessage(error)}.`
        );
      }
    }
  );

  // 3. compare_designs
  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat vs. normalized schema",
      description:
        "Use this tool when the user asks why normalization matters, wants to see update/insert/delete or 1NF anomalies, or wants to compare results between the unnormalized staging.flat_sales table and the normalized 3NF tables. " +
        "Runs the selected question against both designs and reports the side-by-side results and anomalies. Read-only.",
      inputSchema: z.object({
        question: z
          .enum(COMPARISON_QUESTIONS)
          .describe(
            "Which comparison to run: revenue_by_product (1NF multi-product cells), revenue_by_category (combined categories), customer_cities (update anomaly on split cities), or single_order_customers (delete/insert anomaly)."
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
      annotations: { readOnlyHint: true },
    },
    async ({ question }) => {
      try {
        const result = await withWorkerDb((client) =>
          compareDesigns(client, tenant.orgId, question)
        );
        return {
          content: [{ type: "text", text: formatComparisonAsText(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (error) {
        return toolError(
          `Failed to compare designs for "${question}": ${errorMessage(error)}.`
        );
      }
    }
  );
}
