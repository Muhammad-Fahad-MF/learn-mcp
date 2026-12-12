/**
 * Tenant-scoped pgvector retrieval queries for Stockroom sales policies and products.
 *
 * Every function runs on a `Client` already inside `forTenant(tenant, ...)` (so
 * `app.tenant_id` is transaction-local and forced RLS applies), AND also includes an
 * explicit `WHERE ... org_id = $1` clause for defense in depth (passes Bypass-RLS audits).
 */

import type { Client } from "pg";
import { ToolValidationError } from "../shared/errors";
import { toVectorLiteral } from "./embedder";

export interface PolicyPassageMatch {
  documentId: string;
  documentTitle: string;
  line: number;
  citation: string;
  content: string;
  similarity: number;
}

export interface SearchSalesPolicyResult {
  orgId: string;
  question: string;
  threshold: number;
  abstained: boolean;
  message: string;
  passages: PolicyPassageMatch[];
}

export interface ProductSearchMatch {
  productId: string;
  name: string;
  categoryName: string;
  catalogPrice: string;
  description: string;
  similarity: number;
  matchType: "semantic" | "code" | "hybrid";
  citation: string;
}

export interface FindProductsResult {
  orgId: string;
  search: string;
  mode: "semantic" | "hybrid";
  threshold: number;
  abstained: boolean;
  message: string;
  products: ProductSearchMatch[];
}

export interface ReplacePolicyDocumentInput {
  documentId: string;
  title: string;
  passages: ReadonlyArray<{
    line: number;
    content: string;
    embedding: readonly number[];
  }>;
}

export interface ReplacePolicyDocumentResult {
  orgId: string;
  documentId: string;
  title: string;
  version: number;
  passageCount: number;
  lines: number[];
}

export interface SearchPolicyOptions {
  limit?: number;
  threshold: number;
}

export interface FindProductsOptions {
  limit?: number;
  threshold: number;
  mode?: "semantic" | "hybrid";
}

function roundScore(value: number): number {
  return Number(Math.max(-1, Math.min(1, value)).toFixed(4));
}

/**
 * Search the signed-in company's sales policy passages by cosine similarity (`<=>`).
 * Returns up to `limit` (default 3) passages that meet `threshold`, or abstains cleanly
 * with `abstained: true` and `passages: []` when nothing is close enough.
 */
export async function searchSalesPolicy(
  client: Client,
  orgId: string,
  question: string,
  questionEmbedding: readonly number[],
  options: SearchPolicyOptions
): Promise<SearchSalesPolicyResult> {
  const cleanQuestion = question.trim();
  if (!cleanQuestion) {
    throw new ToolValidationError("A non-empty policy question is required.");
  }

  const safeLimit = Math.max(1, Math.min(5, Math.trunc(options.limit ?? 3)));
  const vectorLiteral = toVectorLiteral(questionEmbedding);

  const res = await client.query<{
    document_id: string;
    document_title: string;
    line: number;
    content: string;
    similarity: number;
  }>(
    `SELECT
       p.document_id,
       d.title AS document_title,
       p.line,
       p.content,
       (1 - (p.embedding <=> $2::vector))::float8 AS similarity
     FROM public.policy_passages p
     JOIN public.policy_documents d
       ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $1
     ORDER BY p.embedding <=> $2::vector ASC, p.document_id ASC, p.line ASC
     LIMIT $3`,
    [orgId, vectorLiteral, safeLimit]
  );

  const matched: PolicyPassageMatch[] = res.rows
    .filter((row) => Number.isFinite(row.similarity) && row.similarity >= options.threshold)
    .map((row) => ({
      documentId: row.document_id,
      documentTitle: row.document_title,
      line: row.line,
      citation: `${row.document_id}:${row.line}`,
      content: row.content,
      similarity: roundScore(row.similarity),
    }));

  if (matched.length === 0) {
    return {
      orgId,
      question: cleanQuestion,
      threshold: options.threshold,
      abstained: true,
      message:
        "No policy passages matched closely enough. Tell the user plainly that the company's sales policies do not cover this question and advise them to check with their manager.",
      passages: [],
    };
  }

  return {
    orgId,
    question: cleanQuestion,
    threshold: options.threshold,
    abstained: false,
    message:
      "Answer strictly from the passages below and cite each document and line number you use (for example, discounts.md line 4).",
    passages: matched,
  };
}

/**
 * Extract uppercase SKU/product-code-like tokens (e.g. `PROD-09`, `SKU-4471-B`)
 * from a user's search query for exact/prefix code matching in hybrid mode.
 */
export function extractProductCodeTokens(search: string): string[] {
  const matches = search.toUpperCase().match(/\b[A-Z]{2,8}-[A-Z0-9-]{2,24}\b/g) ?? [];
  return [...new Set(matches)];
}

/**
 * Find products for the signed-in company by meaning (pgvector cosine distance on
 * `products.description_embedding`), optionally combined with Postgres full-text and
 * exact product-code matching (`mode: "hybrid"`).
 */
export async function findProductsByMeaning(
  client: Client,
  orgId: string,
  search: string,
  searchEmbedding: readonly number[],
  options: FindProductsOptions
): Promise<FindProductsResult> {
  const cleanSearch = search.trim();
  if (!cleanSearch) {
    throw new ToolValidationError("A non-empty product search query is required.");
  }

  const safeLimit = Math.max(1, Math.min(10, Math.trunc(options.limit ?? 5)));
  const mode = options.mode ?? "hybrid";
  const vectorLiteral = toVectorLiteral(searchEmbedding);

  // 1. Semantic leg: cosine similarity on products.description_embedding
  const semanticRes = await client.query<{
    product_id: string;
    name: string;
    category_name: string;
    catalog_price: string;
    description: string;
    similarity: number;
  }>(
    `SELECT
       p.product_id,
       p.name,
       c.name AS category_name,
       p.catalog_price::text AS catalog_price,
       p.description,
       (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity
     FROM public.products p
     JOIN public.categories c
       ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1
       AND p.description_embedding IS NOT NULL
     ORDER BY p.description_embedding <=> $2::vector ASC, p.product_id ASC
     LIMIT $3`,
    [orgId, vectorLiteral, Math.max(safeLimit * 2, 10)]
  );

  if (mode === "semantic") {
    const products: ProductSearchMatch[] = semanticRes.rows
      .filter((r) => Number.isFinite(r.similarity) && r.similarity >= options.threshold)
      .slice(0, safeLimit)
      .map((r) => ({
        productId: r.product_id,
        name: r.name,
        categoryName: r.category_name,
        catalogPrice: r.catalog_price,
        description: r.description,
        similarity: roundScore(r.similarity),
        matchType: "semantic",
        citation: `products:${r.product_id}`,
      }));

    if (products.length === 0) {
      return {
        orgId,
        search: cleanSearch,
        mode,
        threshold: options.threshold,
        abstained: true,
        message:
          "No products in your company's catalog matched closely enough. Tell the user no matching product was found.",
        products: [],
      };
    }

    return {
      orgId,
      search: cleanSearch,
      mode,
      threshold: options.threshold,
      abstained: false,
      message: "Cite each product's ID and name when recommending items from this catalog.",
      products,
    };
  }

  // 2. Word & exact-code leg (hybrid mode): handles SKU codes like PROD-09 that embeddings blur.
  const codeTokens = extractProductCodeTokens(cleanSearch);
  const lexicalRes = await client.query<{
    product_id: string;
    name: string;
    category_name: string;
    catalog_price: string;
    description: string;
    exact_code: boolean;
    fts_rank: number;
    semantic_similarity: number | null;
  }>(
    `SELECT
       p.product_id,
       p.name,
       c.name AS category_name,
       p.catalog_price::text AS catalog_price,
       p.description,
       (UPPER(p.product_id) = ANY($2::text[])) AS exact_code,
       ts_rank_cd(
         to_tsvector('english', p.product_id || ' ' || p.name || ' ' || p.description),
         websearch_to_tsquery('english', $3)
       )::float8 AS fts_rank,
       CASE
         WHEN p.description_embedding IS NOT NULL
         THEN (1 - (p.description_embedding <=> $4::vector))::float8
         ELSE NULL
       END AS semantic_similarity
     FROM public.products p
     JOIN public.categories c
       ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1
       AND (
         UPPER(p.product_id) = ANY($2::text[])
         OR to_tsvector('english', p.product_id || ' ' || p.name || ' ' || p.description)
            @@ websearch_to_tsquery('english', $3)
       )
     ORDER BY exact_code DESC, fts_rank DESC, p.product_id ASC
     LIMIT $5`,
    [orgId, codeTokens, cleanSearch, vectorLiteral, Math.max(safeLimit * 2, 10)]
  );

  // 3. Reciprocal Rank Fusion (RRF) with explicit boost for exact SKU/code hits.
  interface Candidate {
    productId: string;
    name: string;
    categoryName: string;
    catalogPrice: string;
    description: string;
    similarity: number;
    rrfScore: number;
    hasSemantic: boolean;
    hasLexical: boolean;
    exactCode: boolean;
  }

  const RRF_K = 60;
  const candidates = new Map<string, Candidate>();

  semanticRes.rows.forEach((row, idx) => {
    if (!Number.isFinite(row.similarity) || row.similarity < options.threshold) return;
    candidates.set(row.product_id, {
      productId: row.product_id,
      name: row.name,
      categoryName: row.category_name,
      catalogPrice: row.catalog_price,
      description: row.description,
      similarity: roundScore(row.similarity),
      rrfScore: 1 / (RRF_K + idx + 1),
      hasSemantic: true,
      hasLexical: false,
      exactCode: false,
    });
  });

  lexicalRes.rows.forEach((row, idx) => {
    const existing = candidates.get(row.product_id);
    const lexicalRrf = 1 / (RRF_K + idx + 1) + (row.exact_code ? 1.0 : 0);
    if (existing) {
      existing.rrfScore += lexicalRrf;
      existing.hasLexical = true;
      existing.exactCode = existing.exactCode || row.exact_code;
      if (row.exact_code) {
        existing.similarity = Math.max(existing.similarity, 1.0);
      }
    } else {
      const sim = row.exact_code
        ? 1.0
        : roundScore(row.semantic_similarity ?? Math.min(0.99, row.fts_rank));
      candidates.set(row.product_id, {
        productId: row.product_id,
        name: row.name,
        categoryName: row.category_name,
        catalogPrice: row.catalog_price,
        description: row.description,
        similarity: sim,
        rrfScore: lexicalRrf,
        hasSemantic: false,
        hasLexical: true,
        exactCode: row.exact_code,
      });
    }
  });

  const ranked = [...candidates.values()]
    .sort((a, b) => {
      if (b.rrfScore !== a.rrfScore) return b.rrfScore - a.rrfScore;
      if (b.similarity !== a.similarity) return b.similarity - a.similarity;
      return a.productId.localeCompare(b.productId);
    })
    .slice(0, safeLimit)
    .map<ProductSearchMatch>((c) => ({
      productId: c.productId,
      name: c.name,
      categoryName: c.categoryName,
      catalogPrice: c.catalogPrice,
      description: c.description,
      similarity: c.similarity,
      matchType: c.exactCode
        ? "code"
        : c.hasSemantic && c.hasLexical
          ? "hybrid"
          : c.hasLexical
            ? "code"
            : "semantic",
      citation: `products:${c.productId}`,
    }));

  if (ranked.length === 0) {
    return {
      orgId,
      search: cleanSearch,
      mode,
      threshold: options.threshold,
      abstained: true,
      message:
        "No products in your company's catalog matched closely enough. Tell the user no matching product was found.",
      products: [],
    };
  }

  return {
    orgId,
    search: cleanSearch,
    mode,
    threshold: options.threshold,
    abstained: false,
    message: "Cite each product's ID and name when recommending items from this catalog.",
    products: ranked,
  };
}

/**
 * Atomically insert or replace a company's policy document and all its passages.
 * Must be called inside `forTenant` / `forTenantDb` so the DELETE + INSERT run in one
 * transaction under forced RLS.
 */
export async function replacePolicyDocument(
  client: Client,
  orgId: string,
  input: ReplacePolicyDocumentInput
): Promise<ReplacePolicyDocumentResult> {
  const documentId = input.documentId.trim();
  const title = input.title.trim();
  if (!documentId || !title) {
    throw new ToolValidationError("documentId and title are required.");
  }
  if (input.passages.length === 0) {
    throw new ToolValidationError("At least one policy passage is required.");
  }

  const docRes = await client.query<{ version: number }>(
    `INSERT INTO public.policy_documents (org_id, document_id, title, version, updated_at)
     VALUES ($1, $2, $3, 1, now())
     ON CONFLICT (org_id, document_id)
     DO UPDATE SET
       title = EXCLUDED.title,
       version = public.policy_documents.version + 1,
       updated_at = now()
     RETURNING version`,
    [orgId, documentId, title]
  );

  const version = docRes.rows[0]?.version ?? 1;

  // Replace all passages for this company's document inside the same transaction.
  await client.query(
    `DELETE FROM public.policy_passages
     WHERE org_id = $1 AND document_id = $2`,
    [orgId, documentId]
  );

  const lines: number[] = [];
  for (const passage of input.passages) {
    const vectorLiteral = toVectorLiteral(passage.embedding);
    await client.query(
      `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
       VALUES ($1, $2, $3, $4, $5::vector)`,
      [orgId, documentId, passage.line, passage.content, vectorLiteral]
    );
    lines.push(passage.line);
  }

  return {
    orgId,
    documentId,
    title,
    version,
    passageCount: lines.length,
    lines,
  };
}

// ---------------------------------------------------------------------------
// Human-readable text formatters (always returned in content[0].text for Claude)
// ---------------------------------------------------------------------------

export function formatPolicySearchAsText(result: SearchSalesPolicyResult): string {
  if (result.abstained || result.passages.length === 0) {
    return [
      `Policy Search (abstained — threshold ${result.threshold.toFixed(2)})`,
      `Question: "${result.question}"`,
      "",
      result.message,
    ].join("\n");
  }

  const lines = [
    `Sales Policy Search (${result.passages.length} matching passage${result.passages.length === 1 ? "" : "s"}, threshold ${result.threshold.toFixed(2)})`,
    `Question: "${result.question}"`,
    "",
    ...result.passages.map(
      (p, idx) =>
        `${idx + 1}. [${p.documentId} line ${p.line}] (similarity: ${p.similarity.toFixed(3)}) — ${p.documentTitle}\n   ${p.content}`
    ),
    "",
    result.message,
  ];
  return lines.join("\n");
}

export function formatProductSearchAsText(result: FindProductsResult): string {
  if (result.abstained || result.products.length === 0) {
    return [
      `Product Search (${result.mode}, abstained — threshold ${result.threshold.toFixed(2)})`,
      `Search: "${result.search}"`,
      "",
      result.message,
    ].join("\n");
  }

  const lines = [
    `Catalog Product Search (${result.products.length} match${result.products.length === 1 ? "" : "es"}, mode: ${result.mode})`,
    `Search: "${result.search}"`,
    "",
    ...result.products.map(
      (p, idx) =>
        `${idx + 1}. ${p.productId} — ${p.name} ($${p.catalogPrice}, ${p.categoryName}) [match: ${p.matchType}, similarity: ${p.similarity.toFixed(3)}]\n   ${p.description}`
    ),
    "",
    result.message,
  ];
  return lines.join("\n");
}

export function formatAddPolicyResultAsText(result: ReplacePolicyDocumentResult): string {
  return [
    `Saved policy document "${result.documentId}" (${result.title}) for your company.`,
    `- Version: ${result.version}`,
    `- Embedded passages: ${result.passageCount} (lines: ${result.lines.join(", ")})`,
    "- Previous version (if any) was replaced atomically in one transaction.",
  ].join("\n");
}
