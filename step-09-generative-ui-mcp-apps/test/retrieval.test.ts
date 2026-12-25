/**
 * Step 08 retrieval & pgvector test suite (Node "db" project, real Postgres + pgvector).
 *
 * Covers:
 *   1. Embedding dimension enforcement (`assertValidEmbedding` fails loudly unless 1,024 finite numbers)
 *      and deterministic offline test embedder properties (unit norm, reproducible, zero network).
 *   2. Policy passage chunking (`splitPolicyIntoPassages`: one passage per rule, exact 1-based line
 *      numbers, skips headings/blank lines, rejects empty/oversized documents).
 *   3. Tenant-scoped pgvector search (`searchSalesPolicy` + `findProductsByMeaning`), abstention
 *      below threshold, atomic document replacement (`replacePolicyDocument`), and forced RLS
 *      isolation (Company A NEVER receives Company B's passages, even with a planted missing-WHERE bug).
 *   4. Full `evals/retrieval.json` regression gate (12 policy questions + 6 product questions,
 *      proving hybrid search fixes SKU-code lookups without hurting meaning searches).
 */

import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { embedPoliciesForOrg, embedProductsForOrg } from "../db/embed";
import { runMigrations } from "../db/migrate";
import { seedOrgFromDemo } from "../db/seed-org";
import { runRetrievalEval } from "../evals/run-retrieval-eval";
import { forTenantDb, withDb } from "../src/db/client";
import {
  MAX_POLICY_DOCUMENT_CHARS,
  MAX_POLICY_PASSAGES,
  extractPolicyTitle,
  splitPolicyIntoPassages,
} from "../src/retrieval/chunker";
import {
  DEFAULT_TEST_POLICY_THRESHOLD,
  DEFAULT_TEST_PRODUCT_THRESHOLD,
  EMBEDDING_DIMENSIONS,
  assertValidEmbedding,
  createTestEmbedder,
  deterministicEmbed,
  toVectorLiteral,
} from "../src/retrieval/embedder";
import {
  findProductsByMeaning,
  replacePolicyDocument,
  searchSalesPolicy,
} from "../src/retrieval/queries";
import { createDisposableTestDb, type DisposableTestDb } from "./db-helper";

const STEP_ROOT = path.resolve(import.meta.dirname, "..");
const REAL_MIGRATIONS_DIR = path.join(STEP_ROOT, "db", "migrations");

describe("Embedder validation and policy passage chunking", () => {
  it("validates 1,024 finite dimensions and fails loudly on mismatches or NaN", () => {
    const [vec] = deterministicEmbed(["Sales representatives may approve 5% discounts."]);
    expect(vec).toBeDefined();
    expect(vec!.length).toBe(EMBEDDING_DIMENSIONS);

    // L2 norm should be ~1.0
    const norm = Math.sqrt(vec!.reduce((acc, v) => acc + v * v, 0));
    expect(norm).toBeCloseTo(1.0, 5);

    // Deterministic across calls
    const [vec2] = deterministicEmbed(["Sales representatives may approve 5% discounts."]);
    expect(vec2).toEqual(vec);

    // Rejects wrong dimension count (e.g. 768 instead of 1,024)
    expect(() => assertValidEmbedding(new Array(768).fill(0.1), "wrong-dim")).toThrow(/1024/);

    // Rejects NaN / Infinity
    const badVec = [...vec!];
    badVec[42] = Number.NaN;
    expect(() => assertValidEmbedding(badVec, "nan-vec")).toThrow(/finite number/i);

    const literal = toVectorLiteral(vec!);
    expect(literal.startsWith("[")).toBe(true);
    expect(literal.endsWith("]")).toBe(true);
  });

  it("splits policy documents into one passage per rule with exact 1-based line numbers and enforces size limits", () => {
    const md = [
      "# Shipping Policy",
      "",
      "1. Standard ground orders ship within two business days.",
      "2. Expedited overnight shipping requires manager sign-off above $500.",
      "",
      "## Cold Chain",
      "3. Refrigerated orders ship Monday through Wednesday only.",
    ].join("\n");

    expect(extractPolicyTitle(md, "shipping.md")).toBe("Shipping Policy");
    const passages = splitPolicyIntoPassages(md);
    expect(passages).toEqual([
      { line: 3, content: "1. Standard ground orders ship within two business days." },
      { line: 4, content: "2. Expedited overnight shipping requires manager sign-off above $500." },
      { line: 7, content: "3. Refrigerated orders ship Monday through Wednesday only." },
    ]);

    expect(() => splitPolicyIntoPassages("   \n# Only a heading\n  ")).toThrow(/no rule lines/i);
    expect(() => splitPolicyIntoPassages("x".repeat(MAX_POLICY_DOCUMENT_CHARS + 1))).toThrow(
      /too large/i
    );

    const tooManyRules = Array.from(
      { length: MAX_POLICY_PASSAGES + 1 },
      (_, i) => `${i + 1}. Rule number ${i + 1}.`
    ).join("\n");
    expect(() => splitPolicyIntoPassages(tooManyRules)).toThrow(/too many rules/i);
  });
});

describe("pgvector policy & product retrieval under forced RLS", () => {
  let testDb: DisposableTestDb | null = null;
  let connectorUrl = "";
  const embedder = createTestEmbedder();

  beforeAll(async () => {
    testDb = await createDisposableTestDb();
    await runMigrations(testDb.connectionString, REAL_MIGRATIONS_DIR);
    connectorUrl = await testDb.connectorConnectionString();

    await seedOrgFromDemo(connectorUrl, "org-alpha");
    await seedOrgFromDemo(connectorUrl, "org-beta");

    await embedPoliciesForOrg(
      connectorUrl,
      "org-alpha",
      path.join(STEP_ROOT, "policies", "company-a"),
      embedder
    );
    await embedPoliciesForOrg(
      connectorUrl,
      "org-beta",
      path.join(STEP_ROOT, "policies", "company-b"),
      embedder
    );

    // Add a unique canary passage ONLY inside org-beta to test strict isolation
    const canaryText =
      "1. BETA-CANARY-RULE: Exclusive 99% moonshot discount strictly for Beta Corp VIPs.";
    const [canaryVec] = await embedder.embed([canaryText]);
    await forTenantDb(connectorUrl, { orgId: "org-beta" }, (client) =>
      replacePolicyDocument(client, "org-beta", {
        documentId: "beta-secret.md",
        title: "Beta Secret Rules",
        passages: [{ line: 3, content: canaryText, embedding: canaryVec! }],
      })
    );

    await embedProductsForOrg(connectorUrl, "org-alpha", embedder);
    await embedProductsForOrg(connectorUrl, "org-beta", embedder);
  });

  afterAll(async () => {
    if (testDb) await testDb.drop();
  });

  it("returns cited passages for matching questions and abstains cleanly on off-topic questions", async () => {
    const [qVec] = await embedder.embed([
      "Can I give a 15% discount to a new customer on their first purchase order?",
    ]);

    const resA = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      searchSalesPolicy(client, "org-alpha", "Can I give a 15% discount to a new customer?", qVec!, {
        limit: 3,
        threshold: DEFAULT_TEST_POLICY_THRESHOLD,
      })
    );
    expect(resA.abstained).toBe(false);
    expect(resA.passages[0]?.citation).toBe("discounts.md:4");
    expect(resA.passages[0]?.content).toContain("5% introductory discount");

    // Same question for org-beta returns org-beta's 15% rule instead of org-alpha's 5% rule
    const resB = await forTenantDb(connectorUrl, { orgId: "org-beta" }, (client) =>
      searchSalesPolicy(client, "org-beta", "Can I give a 15% discount to a new customer?", qVec!, {
        limit: 3,
        threshold: DEFAULT_TEST_POLICY_THRESHOLD,
      })
    );
    expect(resB.abstained).toBe(false);
    expect(resB.passages[0]?.citation).toBe("discounts.md:4");
    expect(resB.passages[0]?.content).toContain("15% introductory discount");

    // Off-topic question abstains cleanly
    const [offVec] = await embedder.embed([
      "What is our employee parental leave and annual vacation accrual policy?",
    ]);
    const offRes = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      searchSalesPolicy(
        client,
        "org-alpha",
        "What is our employee parental leave and annual vacation accrual policy?",
        offVec!,
        { limit: 3, threshold: DEFAULT_TEST_POLICY_THRESHOLD }
      )
    );
    expect(offRes.abstained).toBe(true);
    expect(offRes.passages).toEqual([]);
    expect(offRes.message).toMatch(/do not cover/i);
  });

  it("proves one company's search NEVER returns another company's passage (even with a planted missing-WHERE bug)", async () => {
    const [canaryQueryVec] = await embedder.embed([
      "BETA-CANARY-RULE exclusive 99% moonshot discount for Beta Corp VIPs",
    ]);

    // 1. Normal search as org-alpha using low threshold (-1) still sees ZERO org-beta passages
    const resAlpha = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      searchSalesPolicy(client, "org-alpha", "moonshot discount", canaryQueryVec!, {
        limit: 5,
        threshold: -1,
      })
    );
    expect(JSON.stringify(resAlpha.passages)).not.toContain("BETA-CANARY-RULE");
    expect(JSON.stringify(resAlpha.passages)).not.toContain("beta-secret.md");

    // 2. Planted bug: query policy_passages WITHOUT WHERE org_id -> forced RLS STILL blocks org-beta's rows
    const noWhereRows = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, async (client) => {
      const r = await client.query<{ org_id: string; document_id: string }>(
        `SELECT org_id, document_id
         FROM public.policy_passages
         ORDER BY embedding <=> $1::vector ASC
         LIMIT 50`,
        [toVectorLiteral(canaryQueryVec!)]
      );
      return r.rows;
    });
    expect(noWhereRows.length).toBeGreaterThan(0);
    expect(noWhereRows.every((r) => r.org_id === "org-alpha")).toBe(true);
    expect(noWhereRows.some((r) => r.document_id === "beta-secret.md")).toBe(false);

    // 3. Running outside a tenant transaction fails closed (0 passages)
    const outsideCount = await withDb(connectorUrl, async (client) => {
      const r = await client.query<{ c: number }>(
        "SELECT COUNT(*)::int AS c FROM public.policy_passages"
      );
      return r.rows[0]?.c;
    });
    expect(outsideCount).toBe(0);

    // 4. Cross-tenant INSERT / UPDATE / DELETE on policy_documents and policy_passages are blocked by forced RLS
    await expect(
      forTenantDb(connectorUrl, { orgId: "org-alpha" }, async (client) => {
        await client.query(
          `INSERT INTO public.policy_documents (org_id, document_id, title)
           VALUES ('org-beta', 'forged.md', 'Forged Cross-Tenant Doc')`
        );
      })
    ).rejects.toThrow(/row-level security policy/i);

    await expect(
      forTenantDb(connectorUrl, { orgId: "org-alpha" }, async (client) => {
        await client.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
           VALUES ('org-beta', 'beta-secret.md', 99, 'Injected cross-tenant rule', $1::vector)`,
          [toVectorLiteral(canaryQueryVec!)]
        );
      })
    ).rejects.toThrow(/row-level security policy/i);

    const crossDeleteCount = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, async (client) => {
      const delPassages = await client.query(
        "DELETE FROM public.policy_passages WHERE org_id = 'org-beta'"
      );
      const delDocs = await client.query(
        "DELETE FROM public.policy_documents WHERE org_id = 'org-beta'"
      );
      return (delPassages.rowCount ?? 0) + (delDocs.rowCount ?? 0);
    });
    expect(crossDeleteCount).toBe(0);

    // 5. Same documentId ("discounts.md") replaced in org-alpha leaves org-beta's "discounts.md" intact
    const [alphaOnlyVec] = await embedder.embed([
      "1. ALPHA-ONLY-OVERRIDE: Temporary 3% discount cap for Alpha.",
    ]);
    await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      replacePolicyDocument(client, "org-alpha", {
        documentId: "alpha-collision-check.md",
        title: "Alpha Collision Check",
        passages: [
          {
            line: 3,
            content: "1. ALPHA-ONLY-OVERRIDE: Temporary 3% discount cap for Alpha.",
            embedding: alphaOnlyVec!,
          },
        ],
      })
    );
    const betaStillIntact = await forTenantDb(connectorUrl, { orgId: "org-beta" }, async (client) => {
      const r = await client.query<{ content: string }>(
        "SELECT content FROM public.policy_passages WHERE org_id = 'org-beta' AND document_id = 'beta-secret.md'"
      );
      return r.rows[0]?.content;
    });
    expect(betaStillIntact).toContain("BETA-CANARY-RULE");

    // 6. Bypass-RLS audit (owner connection, no app.tenant_id): searchSalesPolicy explicitly filters by org_id
    const bypassSearch = await withDb(testDb!.connectionString, (owner) =>
      searchSalesPolicy(owner, "org-alpha", "moonshot discount", canaryQueryVec!, {
        limit: 5,
        threshold: -1,
      })
    );
    expect(JSON.stringify(bypassSearch.passages)).not.toContain("BETA-CANARY-RULE");
    expect(JSON.stringify(bypassSearch.passages)).not.toContain("beta-secret.md");
  });

  it("replaces a policy document atomically in one transaction and increments version", async () => {
    const v1Text = "1. Overnight cold freight requires insulated pallet totes.";
    const [v1Vec] = await embedder.embed([v1Text]);
    const created = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      replacePolicyDocument(client, "org-alpha", {
        documentId: "shipping.md",
        title: "Shipping Policy",
        passages: [{ line: 3, content: v1Text, embedding: v1Vec! }],
      })
    );
    expect(created.version).toBe(1);
    expect(created.passageCount).toBe(1);

    const v2Lines = [
      "1. Cold freight ships Monday through Wednesday via express carrier.",
      "2. Standard ground parcels leave the warehouse within 24 hours.",
    ];
    const v2Vecs = await embedder.embed(v2Lines);
    const updated = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      replacePolicyDocument(client, "org-alpha", {
        documentId: "shipping.md",
        title: "Shipping Policy (Revised)",
        passages: [
          { line: 3, content: v2Lines[0]!, embedding: v2Vecs[0]! },
          { line: 4, content: v2Lines[1]!, embedding: v2Vecs[1]! },
        ],
      })
    );
    expect(updated.version).toBe(2);
    expect(updated.passageCount).toBe(2);

    const rows = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, async (client) => {
      const r = await client.query<{ line: number; content: string }>(
        `SELECT line, content FROM public.policy_passages
         WHERE org_id = $1 AND document_id = 'shipping.md'
         ORDER BY line ASC`,
        ["org-alpha"]
      );
      return r.rows;
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]?.content).toBe(v2Lines[0]);
    expect(rows[1]?.content).toBe(v2Lines[1]);
  });

  it("finds products by meaning ('keeping vaccines cold' -> PROD-09) and by SKU code in hybrid mode", async () => {
    const [coldVec] = await embedder.embed(["something for keeping vaccines cold"]);
    const coldRes = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      findProductsByMeaning(client, "org-alpha", "something for keeping vaccines cold", coldVec!, {
        limit: 3,
        threshold: DEFAULT_TEST_PRODUCT_THRESHOLD,
        mode: "hybrid",
      })
    );
    expect(coldRes.abstained).toBe(false);
    expect(coldRes.products[0]?.productId).toBe("PROD-09");

    const [skuVec] = await embedder.embed(["PROD-12"]);
    const skuRes = await forTenantDb(connectorUrl, { orgId: "org-alpha" }, (client) =>
      findProductsByMeaning(client, "org-alpha", "PROD-12", skuVec!, {
        limit: 3,
        threshold: DEFAULT_TEST_PRODUCT_THRESHOLD,
        mode: "hybrid",
      })
    );
    expect(skuRes.abstained).toBe(false);
    expect(skuRes.products[0]?.productId).toBe("PROD-12");
    expect(skuRes.products[0]?.matchType).toBe("code");
  });
});

describe("Fixed retrieval question set regression gate (evals/retrieval.json)", () => {
  it("achieves 10/10 found-in-top-3, 2/2 abstentions, and shows hybrid beats semantic-only on SKU codes", async () => {
    const report = await runRetrievalEval(createTestEmbedder());
    expect(report.foundInTop3).toBe(10);
    expect(report.answerableTotal).toBe(10);
    expect(report.correctAbstentions).toBe(2);
    expect(report.abstainTotal).toBe(2);
    expect(report.hybridMeaningPassed).toBe(3);
    expect(report.hybridCodePassed).toBe(3);
    expect(report.hybridCodePassed).toBeGreaterThan(report.semanticCodePassed);
    expect(report.passed).toBe(true);
  });
});
