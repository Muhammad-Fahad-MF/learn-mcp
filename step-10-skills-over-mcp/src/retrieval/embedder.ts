/**
 * Embeddings engine for Step 08 (book lessons 19.13–19.16 and Field Guide F4).
 *
 * Uses `@cf/baai/bge-m3` (1,024 dimensions) on Cloudflare Workers AI:
 *   - Inside the Worker: via the `AI` binding (`env.AI.run("@cf/baai/bge-m3", { text })`)
 *     with no external API key needed.
 *   - In local CLI scripts (`npm run embed`, live `npm run eval:retrieval`): via the
 *     Cloudflare Workers AI REST API using `WORKERS_AI_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`.
 *   - In unit tests and CI (`EMBEDDING_PROVIDER=test`): via a deterministic, zero-network
 *     1,024-dimension feature-hashing embedder so tests require no Cloudflare login.
 *
 * Critical invariant: passages and questions MUST be embedded with the exact same model
 * and vector dimension (1,024). Every vector is validated before touching Postgres.
 */

import type { Ai } from "@cloudflare/workers-types";

export const EMBEDDING_MODEL = "@cf/baai/bge-m3" as const;
export const EMBEDDING_DIMENSIONS = 1024 as const;
export const MAX_EMBED_BATCH_SIZE = 50;

/** Default cosine similarity threshold for `@cf/baai/bge-m3` policy search (tuned on evals/retrieval.json). */
export const DEFAULT_POLICY_THRESHOLD = 0.55;
/** Default cosine similarity threshold for the deterministic offline test embedder. */
export const DEFAULT_TEST_POLICY_THRESHOLD = 0.35;

/** Default cosine similarity threshold for `@cf/baai/bge-m3` product description search. */
export const DEFAULT_PRODUCT_THRESHOLD = 0.45;
/** Default cosine similarity threshold for offline test product description search. */
export const DEFAULT_TEST_PRODUCT_THRESHOLD = 0.25;

export type EmbeddingProviderKind = "workers-ai" | "test";

export interface Embedder {
  readonly model: string;
  readonly dimensions: number;
  readonly provider: EmbeddingProviderKind;
  embed(texts: readonly string[]): Promise<number[][]>;
}

/**
 * Validate that a single vector is a finite numeric array of exactly 1,024 dimensions.
 * Fails loudly rather than letting Postgres truncate, reject late, or store NaN values.
 */
export function assertValidEmbedding(vec: unknown, label: string = "embedding"): number[] {
  if (!Array.isArray(vec)) {
    throw new Error(`Invalid ${label}: expected an array of ${EMBEDDING_DIMENSIONS} numbers.`);
  }
  if (vec.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Invalid ${label} dimensions: expected ${EMBEDDING_DIMENSIONS}, got ${vec.length}. ` +
        `Ensure both passages and questions use ${EMBEDDING_MODEL}.`
    );
  }
  const out = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    const n = vec[i];
    if (typeof n !== "number" || !Number.isFinite(n)) {
      throw new Error(`Invalid ${label} value at index ${i}: expected a finite number.`);
    }
    out[i] = n;
  }
  return out;
}

/**
 * Format a validated 1,024-dim embedding as a pgvector literal string `[v0,v1,...]`
 * suitable for bound parameters (`$N::vector`).
 */
export function toVectorLiteral(vec: readonly number[]): string {
  const valid = assertValidEmbedding(vec, "vector literal");
  return `[${valid.map((v) => Number(v.toFixed(6))).join(",")}]`;
}

/**
 * Parse a `RETRIEVAL_THRESHOLD` environment override safely, falling back to the
 * provider-appropriate default.
 */
export function resolvePolicyThreshold(
  provider: EmbeddingProviderKind,
  rawOverride?: string
): number {
  if (rawOverride && rawOverride.trim() !== "") {
    const parsed = Number(rawOverride);
    if (Number.isFinite(parsed) && parsed > 0 && parsed < 1) {
      return parsed;
    }
  }
  return provider === "test" ? DEFAULT_TEST_POLICY_THRESHOLD : DEFAULT_POLICY_THRESHOLD;
}

export function resolveProductThreshold(
  provider: EmbeddingProviderKind,
  rawOverride?: string
): number {
  if (rawOverride && rawOverride.trim() !== "") {
    const parsed = Number(rawOverride);
    if (Number.isFinite(parsed) && parsed > 0 && parsed < 1) {
      return parsed;
    }
  }
  return provider === "test" ? DEFAULT_TEST_PRODUCT_THRESHOLD : DEFAULT_PRODUCT_THRESHOLD;
}

// ---------------------------------------------------------------------------
// Deterministic offline test embedder (1,024 dimensions, unit-normalized)
// ---------------------------------------------------------------------------

const STOPWORDS = new Set([
  "a", "an", "and", "any", "are", "as", "at", "be", "by", "can", "do", "does",
  "for", "from", "get", "has", "have", "how", "i", "if", "in", "into", "is",
  "it", "its", "may", "me", "my", "need", "of", "on", "or", "our", "out",
  "some", "something", "that", "the", "their", "them", "they", "this", "to",
  "up", "us", "we", "what", "when", "where", "which", "who", "will", "with",
  "would", "you", "your",
]);

/**
 * Small semantic concept map for the deterministic test embedder so paraphrased
 * sales-policy and catalog questions overlap in cosine space without network calls.
 * Raw alphanumeric SKU codes (e.g. PROD-09) are intentionally NOT mapped here so
 * semantic-only vs. hybrid search benchmarks reflect real dense-embedding behavior.
 */
const CONCEPT_GROUPS: ReadonlyArray<[string, readonly string[]]> = [
  ["concept_discount", ["discount", "markdown", "rebate", "off", "promo", "promotional", "campaign", "percent"]],
  ["concept_new_customer", ["new", "first", "introductory", "onboard", "newly", "first_order"]],
  ["concept_volume", ["bulk", "volume", "tier", "large", "exceed", "over"]],
  ["concept_stacking", ["stack", "stackable", "combine", "combined", "multiple", "same_invoice", "contract"]],
  ["concept_clearance", ["clearance", "closeout", "discontinued", "end_of_life", "eol", "quarterly"]],
  ["concept_return", ["return", "refund", "send_back", "exchange", "credit_memo"]],
  ["concept_opened", ["open", "opened", "unsealed", "restock", "restocking", "packaging", "box_opened"]],
  ["concept_unopened", ["unopened", "sealed", "unused", "original", "full_refund"]],
  ["concept_defective", ["defect", "defective", "damage", "damaged", "faulty", "broken", "doa", "replace", "replacement"]],
  ["concept_consumable", ["consumable", "label", "receipt", "paper", "ribbon", "seal", "roll"]],
  ["concept_rma", ["rma", "authorization", "ticket", "ship_back", "return_shipment"]],
  ["concept_payment_terms", ["net", "payment", "term", "terms", "invoice", "billing", "pay", "wholesale", "partner"]],
  ["concept_prepay", ["prepay", "prepaid", "upfront", "deposit", "advance", "bank_transfer"]],
  ["concept_overdue", ["overdue", "past_due", "late", "delinquent", "hold", "credit_hold", "pause", "unpaid"]],
  ["concept_early_pay", ["early", "prompt", "quick", "settlement", "settle", "rebate"]],
  ["concept_credit_limit", ["limit", "line", "increase", "reference", "audited", "controller", "cfo"]],
  ["concept_po", ["po", "purchase", "order"]],
  ["concept_cold_chain", ["cold", "vaccine", "medicine", "chilled", "chill", "refrigerat", "insulated", "perishable", "temperature", "tote"]],
  ["concept_barcode", ["barcode", "scanner", "scan", "handheld", "checkout", "pos"]],
  ["concept_label_printer", ["thermal", "desktop", "printer", "sticker", "ink"]],
  ["concept_receipt_printer", ["receipt", "counter", "cutter", "compact"]],
  ["concept_shelving", ["steel", "shelf", "shelving", "rack", "heavy_gauge", "stockroom"]],
  ["concept_bins", ["bin", "bins", "stackable", "parts", "fastener", "component", "organiz"]],
  ["concept_boxes", ["box", "boxes", "corrugated", "cardboard", "carton", "fragile", "freight"]],
  ["concept_tape", ["tape", "acrylic", "sealing", "packing", "adhesive"]],
  ["concept_rfid", ["rfid", "uhf", "cycle", "count", "tagged", "line_of_sight"]],
];

function lightStem(token: string): string {
  if (token.length <= 3) return token;
  if (token.endsWith("ies") && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith("ing") && token.length > 5) return token.slice(0, -3);
  if (token.endsWith("ed") && token.length > 4) return token.slice(0, -2);
  if (token.endsWith("es") && token.length > 4) return token.slice(0, -2);
  if (token.endsWith("s") && !token.endsWith("ss") && token.length > 3) return token.slice(0, -1);
  return token;
}

function fnv1a32(input: string, seed: number = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function extractWeightedFeatures(text: string): Map<string, number> {
  const weights = new Map<string, number>();
  const add = (key: string, weight: number) => {
    weights.set(key, (weights.get(key) ?? 0) + weight);
  };

  const normalized = text
    .toLowerCase()
    .replace(/purchase\s+order/g, "po purchase order")
    .replace(/past\s+due/g, "past_due")
    .replace(/credit\s+hold/g, "credit_hold")
    .replace(/credit\s+memo/g, "credit_memo")
    .replace(/end-of-life/g, "end_of_life")
    .replace(/line\s+of\s+sight/g, "line_of_sight")
    .replace(/first\s+order/g, "first_order")
    .replace(/cold[-\s]+storage/g, "cold insulated")
    .replace(/damaged-on-arrival/g, "doa damaged");

  const rawTokens = normalized.match(/[a-z0-9_]+/g) ?? [];
  const stemmed: string[] = [];

  for (const raw of rawTokens) {
    if (STOPWORDS.has(raw)) continue;
    // Skip pure numbers (e.g. "15", "30", "1") from dominating similarity across unrelated rules.
    if (/^\d+$/.test(raw)) continue;
    const stem = lightStem(raw);
    if (STOPWORDS.has(stem) || stem.length < 2) continue;
    stemmed.push(stem);
    add(`tok:${stem}`, 1.0);
  }

  // Add adjacent bigrams for tighter phrase discrimination
  for (let i = 0; i + 1 < stemmed.length; i++) {
    add(`bi:${stemmed[i]}_${stemmed[i + 1]}`, 0.75);
  }

  // Activate semantic concept features using token-boundary matching only
  // (never raw substring `.includes()`, which would falsely match e.g. "po" inside "airport").
  const stemmedSet = new Set(stemmed);
  for (const [concept, keywords] of CONCEPT_GROUPS) {
    let hits = 0;
    for (const kw of keywords) {
      if (
        stemmedSet.has(kw) ||
        (kw.length >= 5 && stemmed.some((t) => t.startsWith(kw) || (t.length >= 5 && kw.startsWith(t))))
      ) {
        hits++;
      }
    }
    if (hits > 0) {
      add(concept, Math.min(3.0, 1.8 + 0.4 * (hits - 1)));
    }
  }

  return weights;
}

/**
 * Deterministic 1,024-dimension L2-normalized embedder for offline tests and CI.
 * Never calls the network and always produces identical vectors for identical inputs.
 */
export function deterministicEmbed(texts: readonly string[]): number[][] {
  return texts.map((text) => {
    const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    const features = extractWeightedFeatures(text);

    if (features.size === 0) {
      // Non-zero unit vector fallback for edge-case empty/punctuation-only inputs.
      vec[0] = 1;
      return vec;
    }

    for (const [feature, weight] of features) {
      // Spread each feature across two signed hash buckets to reduce collisions.
      const h1 = fnv1a32(feature, 0x811c9dc5);
      const h2 = fnv1a32(feature, 0x9e3779b1);
      const idx1 = h1 % EMBEDDING_DIMENSIONS;
      const idx2 = h2 % EMBEDDING_DIMENSIONS;
      const sign1 = (h1 & 0x80000000) === 0 ? 1 : -1;
      const sign2 = (h2 & 0x80000000) === 0 ? 1 : -1;
      vec[idx1] = (vec[idx1] ?? 0) + sign1 * weight;
      vec[idx2] = (vec[idx2] ?? 0) + sign2 * weight * 0.5;
    }

    let normSq = 0;
    for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
      const v = vec[i] ?? 0;
      normSq += v * v;
    }
    const norm = Math.sqrt(normSq);
    if (norm === 0) {
      vec[0] = 1;
      return vec;
    }
    for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
      vec[i] = (vec[i] ?? 0) / norm;
    }
    return assertValidEmbedding(vec, "deterministic test embedding");
  });
}

export function createTestEmbedder(): Embedder {
  return {
    model: `${EMBEDDING_MODEL} (deterministic-test)`,
    dimensions: EMBEDDING_DIMENSIONS,
    provider: "test",
    async embed(texts: readonly string[]): Promise<number[][]> {
      if (texts.length === 0) return [];
      return deterministicEmbed(texts);
    },
  };
}

// ---------------------------------------------------------------------------
// Workers AI binding embedder (used inside Cloudflare Workers at runtime)
// ---------------------------------------------------------------------------

function extractEmbeddingData(raw: unknown, expectedCount: number): number[][] {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`Workers AI ${EMBEDDING_MODEL} returned a non-object response.`);
  }
  const maybeResult = "result" in raw ? (raw as { result?: unknown }).result : raw;
  if (
    typeof maybeResult !== "object" ||
    maybeResult === null ||
    !("data" in maybeResult) ||
    !Array.isArray((maybeResult as { data?: unknown }).data)
  ) {
    throw new Error(
      `Workers AI ${EMBEDDING_MODEL} response did not contain a "data" array of embeddings.`
    );
  }
  const rows = (maybeResult as { data: unknown[] }).data;
  if (rows.length !== expectedCount) {
    throw new Error(
      `Workers AI ${EMBEDDING_MODEL} returned ${rows.length} vectors for ${expectedCount} input text(s).`
    );
  }
  return rows.map((row, idx) => assertValidEmbedding(row, `Workers AI vector[${idx}]`));
}

/**
 * Create the runtime embedder for the Cloudflare Worker:
 * - When `EMBEDDING_PROVIDER === "test"`, uses the deterministic offline test embedder.
 * - Otherwise calls `env.AI.run("@cf/baai/bge-m3", { text })` in batches and validates
 *   every vector has exactly 1,024 finite numbers.
 */
export function createWorkerEmbedder(workerEnv: {
  AI?: Ai;
  EMBEDDING_PROVIDER?: string;
}): Embedder {
  if (workerEnv.EMBEDDING_PROVIDER?.trim().toLowerCase() === "test") {
    return createTestEmbedder();
  }

  const ai = workerEnv.AI;
  if (!ai) {
    throw new Error(
      'Workers AI binding "AI" is not configured. Add `"ai": { "binding": "AI" }` to wrangler.jsonc, ' +
        "or set EMBEDDING_PROVIDER=test for offline tests."
    );
  }

  return {
    model: EMBEDDING_MODEL,
    dimensions: EMBEDDING_DIMENSIONS,
    provider: "workers-ai",
    async embed(texts: readonly string[]): Promise<number[][]> {
      if (texts.length === 0) return [];
      const results: number[][] = [];

      for (let offset = 0; offset < texts.length; offset += MAX_EMBED_BATCH_SIZE) {
        const batch = texts.slice(offset, offset + MAX_EMBED_BATCH_SIZE);
        const raw = await ai.run(EMBEDDING_MODEL, { text: [...batch] });
        const vectors = extractEmbeddingData(raw, batch.length);
        results.push(...vectors);
      }

      return results;
    },
  };
}

// ---------------------------------------------------------------------------
// Workers AI REST API embedder (for CLI scripts `npm run embed` / `eval:retrieval`)
// ---------------------------------------------------------------------------

export interface WorkersAiRestConfig {
  accountId: string;
  apiToken: string;
  fetchImpl?: typeof fetch;
}

/**
 * Calls Cloudflare Workers AI over HTTPS from a local Node/tsx script using
 * `CLOUDFLARE_ACCOUNT_ID` and `WORKERS_AI_API_TOKEN` (intentionally NOT named
 * `CLOUDFLARE_API_TOKEN` so Wrangler never picks it up for deploys).
 */
export function createWorkersAiRestEmbedder(config: WorkersAiRestConfig): Embedder {
  const accountId = config.accountId.trim();
  const apiToken = config.apiToken.trim();
  if (!accountId || !apiToken) {
    throw new Error(
      "CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN are required to call Workers AI from the CLI " +
        "(keep them in git-ignored .dev.vars), or set EMBEDDING_PROVIDER=test for offline runs."
    );
  }

  const fetchFn = config.fetchImpl ?? fetch;
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${EMBEDDING_MODEL}`;

  return {
    model: EMBEDDING_MODEL,
    dimensions: EMBEDDING_DIMENSIONS,
    provider: "workers-ai",
    async embed(texts: readonly string[]): Promise<number[][]> {
      if (texts.length === 0) return [];
      const results: number[][] = [];

      for (let offset = 0; offset < texts.length; offset += MAX_EMBED_BATCH_SIZE) {
        const batch = texts.slice(offset, offset + MAX_EMBED_BATCH_SIZE);
        const response = await fetchFn(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ text: [...batch] }),
        });

        if (!response.ok) {
          throw new Error(
            `Workers AI REST call failed with HTTP ${response.status} ${response.statusText}. ` +
              "Check CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN (Workers AI Read/Run permission)."
          );
        }

        const json = (await response.json()) as {
          success?: boolean;
          errors?: Array<{ message?: string }>;
          result?: unknown;
        };
        if (json.success === false) {
          const msg = json.errors?.map((e) => e.message).filter(Boolean).join("; ") || "Unknown error";
          throw new Error(`Workers AI REST API returned success=false: ${msg}`);
        }

        const vectors = extractEmbeddingData(json, batch.length);
        results.push(...vectors);
      }

      return results;
    },
  };
}
