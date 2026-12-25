import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Env } from "../auth/index";
import { forTenant } from "../db/worker";
import { logSafeDbError, safeDbErrorMessage, toolError } from "../shared/errors";
import { requireAdmin, TenantError, type TenantContext } from "../tenant/index";
import {
  MAX_POLICY_DOCUMENT_CHARS,
  splitPolicyIntoPassages,
} from "./chunker";
import {
  createWorkerEmbedder,
  resolvePolicyThreshold,
  resolveProductThreshold,
} from "./embedder";
import {
  findProductsByMeaning,
  formatAddPolicyResultAsText,
  formatPolicySearchAsText,
  formatProductSearchAsText,
  replacePolicyDocument,
  searchSalesPolicy,
} from "./queries";

const PolicyPassageSchema = z.object({
  documentId: z.string(),
  documentTitle: z.string(),
  line: z.number().int(),
  citation: z.string(),
  content: z.string(),
  similarity: z.number(),
});

const ProductMatchSchema = z.object({
  productId: z.string(),
  name: z.string(),
  categoryName: z.string(),
  catalogPrice: z.string(),
  description: z.string(),
  similarity: z.number(),
  matchType: z.enum(["semantic", "code", "hybrid"]),
  citation: z.string(),
});

/**
 * Registers Step 08 semantic search & document management tools:
 *   - `search_sales_policy` (read-only, member or admin): cites document + line or abstains
 *   - `find_products` (read-only, member or admin): hybrid meaning + SKU product catalog search
 *   - `add_policy_document` (admin only): splits, embeds via Workers AI, atomically replaces
 *
 * Security invariants:
 *   - Every DB query runs exclusively through `forTenant(tenant, ...)` (forced RLS + tenant router).
 *   - No tool accepts `orgId` or `userId`, and no tool inspects `tenant.tier` or `tenant.dbBinding`.
 *   - Full human-readable output is always placed in `content[0].text` alongside `structuredContent`.
 */
export function registerRetrievalTools(server: McpServer, tenant: TenantContext | null): void {
  const workerEnv = env as unknown as Env;

  if (!tenant) {
    const unauthMsg =
      "Policy and catalog search tools require a signed-in company context. Sign in through OAuth first.";

    server.registerTool(
      "search_sales_policy",
      {
        title: "Search sales policy documents",
        description:
          "Search your company's sales policy documents (discounts, returns, credit terms) by meaning. " +
          "Always cite the returned document and line number, or say plainly that the policies do not cover the question when the tool abstains. Requires sign-in.",
        inputSchema: z.object({
          question: z.string().trim().min(2).max(500),
          limit: z.number().int().min(1).max(5).optional(),
        }),
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      () => toolError(unauthMsg)
    );

    server.registerTool(
      "find_products",
      {
        title: "Find products by meaning or SKU",
        description:
          "Search your company's product catalog by customer need/meaning or exact product code (e.g. 'something for keeping vaccines cold' or 'PROD-09'). " +
          "Cite the returned product ID and name. Requires sign-in.",
        inputSchema: z.object({
          search: z.string().trim().min(2).max(500),
          limit: z.number().int().min(1).max(10).optional(),
        }),
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      () => toolError(unauthMsg)
    );

    server.registerTool(
      "add_policy_document",
      {
        title: "Add or replace a policy document (admin)",
        description:
          "Split a sales policy document into one passage per rule, embed it with @cf/baai/bge-m3, " +
          "and atomically replace any previous version for your company (admin only). Requires sign-in.",
        inputSchema: z.object({
          documentId: z.string().trim().min(1).max(120),
          title: z.string().trim().min(1).max(200),
          content: z.string().trim().min(10).max(MAX_POLICY_DOCUMENT_CHARS),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      () => toolError(unauthMsg)
    );
    return;
  }

  // 1. search_sales_policy (read-only)
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policy documents",
      description:
        "Use this tool whenever the user asks about company sales policies such as discount limits, " +
        "return rules, restocking fees, credit terms, or payment holds. Searches ONLY the signed-in " +
        "company's policy passages by meaning. Always cite the exact document and line number for " +
        "every rule you use (e.g. 'discounts.md line 4'). If `abstained` is true, tell the user " +
        "plainly that the company's policies do not cover the question — never guess or invent a rule. Read-only.",
      inputSchema: z.object({
        question: z
          .string()
          .trim()
          .min(2)
          .max(500)
          .describe(
            "The policy question in plain words (e.g. 'Can I give a 15% discount to a new customer?')."
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe("Maximum policy passages to return (1-5, default 3)."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        question: z.string(),
        threshold: z.number(),
        abstained: z.boolean(),
        message: z.string(),
        passages: z.array(PolicyPassageSchema),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ question, limit }) => {
      try {
        const embedder = createWorkerEmbedder(workerEnv);
        const [questionVector] = await embedder.embed([question]);
        if (!questionVector) {
          return toolError("Failed to generate an embedding for your question. Please try again.");
        }

        const threshold = resolvePolicyThreshold(embedder.provider, workerEnv.RETRIEVAL_THRESHOLD);
        const result = await forTenant(tenant, (client) =>
          searchSalesPolicy(client, tenant.orgId, question, questionVector, {
            limit: limit ?? 3,
            threshold,
          })
        );

        return {
          content: [{ type: "text", text: formatPolicySearchAsText(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (error) {
        logSafeDbError("search_sales_policy", error);
        return toolError(safeDbErrorMessage(error, "Searching sales policies"));
      }
    }
  );

  // 2. find_products (read-only)
  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning or SKU",
      description:
        "Use this tool when the user describes what a customer needs in plain words " +
        "(for example, 'something for keeping vaccines cold' or 'printing shipping barcodes without ink') " +
        "or looks up a product by code (for example, 'PROD-09'). Searches only the signed-in company's " +
        "product catalog using semantic similarity combined with code/word search. Cite each product's " +
        "ID and name in your answer, and say plainly if nothing matches. Read-only.",
      inputSchema: z.object({
        search: z
          .string()
          .trim()
          .min(2)
          .max(500)
          .describe(
            "What the customer needs in plain language or a product code (e.g. 'something for keeping vaccines cold' or 'PROD-09')."
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .describe("Maximum matching products to return (1-10, default 5)."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        search: z.string(),
        mode: z.enum(["semantic", "hybrid"]),
        threshold: z.number(),
        abstained: z.boolean(),
        message: z.string(),
        products: z.array(ProductMatchSchema),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ search, limit }) => {
      try {
        const embedder = createWorkerEmbedder(workerEnv);
        const [searchVector] = await embedder.embed([search]);
        if (!searchVector) {
          return toolError("Failed to generate an embedding for your product search. Please try again.");
        }

        const threshold = resolveProductThreshold(embedder.provider);
        const result = await forTenant(tenant, (client) =>
          findProductsByMeaning(client, tenant.orgId, search, searchVector, {
            limit: limit ?? 5,
            threshold,
            mode: "hybrid",
          })
        );

        return {
          content: [{ type: "text", text: formatProductSearchAsText(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (error) {
        logSafeDbError("find_products", error);
        return toolError(safeDbErrorMessage(error, "Searching the product catalog"));
      }
    }
  );

  // 3. add_policy_document (admin only)
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document (admin)",
      description:
        "Add a new sales policy document or atomically replace an existing version for your company. " +
        "Admin role required — checked on every call. Splits the document into one passage per rule " +
        "(preserving 1-based line numbers for citations), embeds every passage with @cf/baai/bge-m3, " +
        "and replaces the previous version in one transaction. Maximum 20,000 characters and 100 rules.",
      inputSchema: z.object({
        documentId: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .regex(
            /^[a-zA-Z0-9._-]+$/,
            "Use a simple filename like 'discounts.md' or 'shipping-policy.md' (letters, digits, '.', '_', '-')."
          )
          .describe(
            "Filename/identifier for the policy document (e.g. 'discounts.md' or 'shipping.md')."
          ),
        title: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe("Human-readable title for the document (e.g. 'Shipping Policy')."),
        content: z
          .string()
          .trim()
          .min(10)
          .max(MAX_POLICY_DOCUMENT_CHARS)
          .describe(
            "Policy document text with one rule per line (numbered or bulleted). Max 20,000 characters and 100 rules."
          ),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        documentId: z.string(),
        title: z.string(),
        version: z.number().int(),
        passageCount: z.number().int(),
        lines: z.array(z.number().int()),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ documentId, title, content }) => {
      try {
        requireAdmin(tenant);
      } catch (err) {
        if (err instanceof TenantError) {
          return toolError(`403 Forbidden: ${err.message} to add or replace policy documents.`);
        }
        return toolError("403 Forbidden: Admin role required to add or replace policy documents.");
      }

      try {
        // Split and validate BEFORE calling Workers AI or opening a DB transaction.
        const drafts = splitPolicyIntoPassages(content);
        const embedder = createWorkerEmbedder(workerEnv);
        const vectors = await embedder.embed(drafts.map((d) => d.content));

        const passagesWithVectors = drafts.map((draft, idx) => {
          const embedding = vectors[idx];
          if (!embedding) {
            throw new Error(`Missing embedding vector for passage line ${draft.line}.`);
          }
          return {
            line: draft.line,
            content: draft.content,
            embedding,
          };
        });

        const result = await forTenant(tenant, (client) =>
          replacePolicyDocument(client, tenant.orgId, {
            documentId,
            title,
            passages: passagesWithVectors,
          })
        );

        return {
          content: [{ type: "text", text: formatAddPolicyResultAsText(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (error) {
        logSafeDbError("add_policy_document", error);
        return toolError(safeDbErrorMessage(error, `Saving policy document "${documentId}"`));
      }
    }
  );
}
