/**
 * Fixed retrieval evaluation runner (`npm run eval:retrieval`, book lesson 19.16).
 *
 * Runs against a disposable local PostgreSQL database with real pgvector + forced RLS:
 *   1. Applies migrations 001..009 and seeds Company A and Company B.
 *   2. Embeds both companies' policies and products using either:
 *      - `@cf/baai/bge-m3` via Workers AI REST (`WORKERS_AI_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`), or
 *      - the deterministic offline test embedder when `EMBEDDING_PROVIDER=test` (used in CI).
 *   3. Evaluates all 12 policy questions in `evals/retrieval.json`:
 *      - Reports Found-in-top-3 (10 answerable) and Correct abstentions (2 off-topic).
 *      - Sweeps candidate similarity thresholds so you can pick and record the optimal cutoff.
 *   4. Evaluates the 6 product questions (3 meaning + 3 SKU codes) in BOTH `semantic` and `hybrid`
 *      modes to prove with numbers whether hybrid search helps product-code queries.
 *   5. Exits with code 1 if policy found-in-top-3, policy abstentions, or hybrid product retrieval drops.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { embedPoliciesForOrg, embedProductsForOrg, resolveCliEmbedder } from "../db/embed.ts";
import { parseDotVars, runMigrations } from "../db/migrate.ts";
import { seedOrgFromDemo } from "../db/seed-org.ts";
import { forTenantDb } from "../src/db/client.ts";
import {
  resolvePolicyThreshold,
  resolveProductThreshold,
  type Embedder,
} from "../src/retrieval/embedder.ts";
import { findProductsByMeaning, searchSalesPolicy } from "../src/retrieval/queries.ts";
import { createDisposableTestDb } from "../test/db-helper.ts";

export interface PolicyEvalQuestion {
  id: string;
  company: "company-a" | "company-b";
  question: string;
  expected: { documentId: string; line: number } | "abstain";
}

export interface ProductEvalQuestion {
  id: string;
  kind: "meaning" | "code";
  company: "company-a" | "company-b";
  search: string;
  expectedProductId: string;
}

export interface RetrievalEvalDataset {
  description: string;
  policyQuestions: PolicyEvalQuestion[];
  productQuestions: ProductEvalQuestion[];
}

export interface PolicyCaseOutcome {
  id: string;
  company: string;
  expected: string;
  passed: boolean;
  abstained: boolean;
  topScore: number | null;
  returnedCitations: string[];
}

export interface ProductCaseOutcome {
  id: string;
  kind: "meaning" | "code";
  expectedProductId: string;
  semanticTop3: string[];
  semanticPassed: boolean;
  hybridTop3: string[];
  hybridPassed: boolean;
}

export interface ThresholdSweepRow {
  threshold: number;
  foundInTop3: number;
  answerableTotal: number;
  correctAbstentions: number;
  abstainTotal: number;
}

export interface RetrievalEvalReport {
  provider: string;
  model: string;
  policyThreshold: number;
  productThreshold: number;
  answerableTotal: number;
  foundInTop3: number;
  abstainTotal: number;
  correctAbstentions: number;
  policyCases: PolicyCaseOutcome[];
  thresholdSweep: ThresholdSweepRow[];
  productCases: ProductCaseOutcome[];
  semanticMeaningPassed: number;
  semanticCodePassed: number;
  hybridMeaningPassed: number;
  hybridCodePassed: number;
  passed: boolean;
}

const STEP_ROOT = path.resolve(import.meta.dirname, "..");
const REAL_MIGRATIONS_DIR = path.join(STEP_ROOT, "db", "migrations");
const DATASET_PATH = path.join(STEP_ROOT, "evals", "retrieval.json");

export async function runRetrievalEval(
  embedder: Embedder,
  options?: {
    policyThreshold?: number;
    productThreshold?: number;
  }
): Promise<RetrievalEvalReport> {
  const dataset = JSON.parse(await readFile(DATASET_PATH, "utf8")) as RetrievalEvalDataset;
  const policyThreshold =
    options?.policyThreshold ?? resolvePolicyThreshold(embedder.provider);
  const productThreshold =
    options?.productThreshold ?? resolveProductThreshold(embedder.provider);

  const testDb = await createDisposableTestDb();
  try {
    await runMigrations(testDb.connectionString, REAL_MIGRATIONS_DIR);
    const connUrl = await testDb.connectorConnectionString();

    const orgMap: Record<"company-a" | "company-b", string> = {
      "company-a": "eval-company-a",
      "company-b": "eval-company-b",
    };

    for (const profile of ["company-a", "company-b"] as const) {
      const orgId = orgMap[profile];
      await seedOrgFromDemo(connUrl, orgId);
      await embedPoliciesForOrg(
        connUrl,
        orgId,
        path.join(STEP_ROOT, "policies", profile),
        embedder
      );
      await embedProductsForOrg(connUrl, orgId, embedder);
    }

    // Pre-embed all policy questions once (saves API quota during threshold sweep).
    const policyVectors = await embedder.embed(dataset.policyQuestions.map((q) => q.question));

    // Fetch raw top-3 passages (threshold = -1) once per question so threshold sweep is instant.
    const rawPolicyRuns = await Promise.all(
      dataset.policyQuestions.map(async (q, idx) => {
        const orgId = orgMap[q.company];
        const vec = policyVectors[idx]!;
        const raw = await forTenantDb(connUrl, { orgId }, (client) =>
          searchSalesPolicy(client, orgId, q.question, vec, { limit: 3, threshold: -1 })
        );
        return { q, raw };
      })
    );

    const evaluateAtThreshold = (t: number) => {
      let foundInTop3 = 0;
      let answerableTotal = 0;
      let correctAbstentions = 0;
      let abstainTotal = 0;
      const cases: PolicyCaseOutcome[] = [];

      for (const { q, raw } of rawPolicyRuns) {
        const kept = raw.passages.filter((p) => p.similarity >= t);
        const abstained = kept.length === 0;
        const topScore = raw.passages[0]?.similarity ?? null;
        const citations = kept.map((p) => p.citation);

        if (q.expected === "abstain") {
          abstainTotal++;
          const ok = abstained;
          if (ok) correctAbstentions++;
          cases.push({
            id: q.id,
            company: q.company,
            expected: "abstain",
            passed: ok,
            abstained,
            topScore,
            returnedCitations: citations,
          });
        } else {
          answerableTotal++;
          const targetCitation = `${q.expected.documentId}:${q.expected.line}`;
          const ok = !abstained && citations.includes(targetCitation);
          if (ok) foundInTop3++;
          cases.push({
            id: q.id,
            company: q.company,
            expected: targetCitation,
            passed: ok,
            abstained,
            topScore,
            returnedCitations: citations,
          });
        }
      }

      return { foundInTop3, answerableTotal, correctAbstentions, abstainTotal, cases };
    };

    const primary = evaluateAtThreshold(policyThreshold);
    const sweepValues = [0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65];
    const thresholdSweep: ThresholdSweepRow[] = sweepValues.map((t) => {
      const r = evaluateAtThreshold(t);
      return {
        threshold: t,
        foundInTop3: r.foundInTop3,
        answerableTotal: r.answerableTotal,
        correctAbstentions: r.correctAbstentions,
        abstainTotal: r.abstainTotal,
      };
    });

    // Evaluate product questions: semantic-only vs. hybrid (meaning + words/codes)
    const productVectors = await embedder.embed(dataset.productQuestions.map((p) => p.search));
    const productCases: ProductCaseOutcome[] = [];
    let semanticMeaningPassed = 0;
    let semanticCodePassed = 0;
    let hybridMeaningPassed = 0;
    let hybridCodePassed = 0;

    for (let i = 0; i < dataset.productQuestions.length; i++) {
      const pq = dataset.productQuestions[i]!;
      const orgId = orgMap[pq.company];
      const vec = productVectors[i]!;

      const semanticRes = await forTenantDb(connUrl, { orgId }, (client) =>
        findProductsByMeaning(client, orgId, pq.search, vec, {
          limit: 3,
          threshold: productThreshold,
          mode: "semantic",
        })
      );
      const hybridRes = await forTenantDb(connUrl, { orgId }, (client) =>
        findProductsByMeaning(client, orgId, pq.search, vec, {
          limit: 3,
          threshold: productThreshold,
          mode: "hybrid",
        })
      );

      const semanticTop3 = semanticRes.products.map((p) => p.productId);
      const hybridTop3 = hybridRes.products.map((p) => p.productId);
      const semanticPassed = semanticTop3.includes(pq.expectedProductId);
      const hybridPassed = hybridTop3.includes(pq.expectedProductId);

      if (pq.kind === "meaning") {
        if (semanticPassed) semanticMeaningPassed++;
        if (hybridPassed) hybridMeaningPassed++;
      } else {
        if (semanticPassed) semanticCodePassed++;
        if (hybridPassed) hybridCodePassed++;
      }

      productCases.push({
        id: pq.id,
        kind: pq.kind,
        expectedProductId: pq.expectedProductId,
        semanticTop3,
        semanticPassed,
        hybridTop3,
        hybridPassed,
      });
    }

    const passed =
      primary.foundInTop3 === primary.answerableTotal &&
      primary.correctAbstentions === primary.abstainTotal &&
      hybridMeaningPassed + hybridCodePassed === dataset.productQuestions.length;

    return {
      provider: embedder.provider,
      model: embedder.model,
      policyThreshold,
      productThreshold,
      answerableTotal: primary.answerableTotal,
      foundInTop3: primary.foundInTop3,
      abstainTotal: primary.abstainTotal,
      correctAbstentions: primary.correctAbstentions,
      policyCases: primary.cases,
      thresholdSweep,
      productCases,
      semanticMeaningPassed,
      semanticCodePassed,
      hybridMeaningPassed,
      hybridCodePassed,
      passed,
    };
  } finally {
    await testDb.drop();
  }
}

async function main(): Promise<void> {
  const dotVars = parseDotVars(path.join(STEP_ROOT, ".dev.vars"));
  const embedder = resolveCliEmbedder(STEP_ROOT);
  const thresholdOverride = process.env.RETRIEVAL_THRESHOLD || dotVars.RETRIEVAL_THRESHOLD;
  const policyThreshold = resolvePolicyThreshold(embedder.provider, thresholdOverride);

  console.log(`Running Step 08 retrieval eval with ${embedder.model} (provider=${embedder.provider})...`);
  const report = await runRetrievalEval(embedder, { policyThreshold });

  console.log("\n=== Sales Policy Retrieval (12 questions) ===");
  for (const c of report.policyCases) {
    const status = c.passed ? "PASS" : "FAIL";
    const scoreStr = c.topScore !== null ? c.topScore.toFixed(4) : "n/a";
    const got = c.abstained ? "abstain" : c.returnedCitations.join(", ");
    console.log(
      `  [${status}] ${c.id} (${c.company}) | expected=${c.expected} | got=${got} | topSim=${scoreStr}`
    );
  }
  console.log(
    `\nPolicy Summary (threshold=${report.policyThreshold.toFixed(2)}): ` +
      `Found-in-top-3 = ${report.foundInTop3}/${report.answerableTotal}, ` +
      `Correct abstentions = ${report.correctAbstentions}/${report.abstainTotal}`
  );

  console.log("\n=== Threshold Sweep (Policy Questions) ===");
  for (const row of report.thresholdSweep) {
    const marker = Math.abs(row.threshold - report.policyThreshold) < 0.001 ? " <-- active" : "";
    console.log(
      `  threshold=${row.threshold.toFixed(2)} | found-in-top-3=${row.foundInTop3}/${row.answerableTotal} | abstentions=${row.correctAbstentions}/${row.abstainTotal}${marker}`
    );
  }

  console.log("\n=== Product Search: Semantic-Only vs. Hybrid (Meaning + SKU Codes) ===");
  for (const p of report.productCases) {
    console.log(
      `  ${p.id} (${p.kind}) expected=${p.expectedProductId} | ` +
        `semantic=${p.semanticPassed ? "PASS" : "FAIL"} [${p.semanticTop3.join(",")}] | ` +
        `hybrid=${p.hybridPassed ? "PASS" : "FAIL"} [${p.hybridTop3.join(",")}]`
    );
  }
  console.log(
    `\nProduct Summary: semantic-only = ${report.semanticMeaningPassed}/3 meaning, ${report.semanticCodePassed}/3 codes | ` +
      `hybrid = ${report.hybridMeaningPassed}/3 meaning, ${report.hybridCodePassed}/3 codes`
  );

  if (!report.passed) {
    console.error("\nFAIL: Retrieval quality gate failed. Review missed citations or abstentions.");
    process.exit(1);
  }
  console.log("\nPASS: Retrieval quality gate succeeded.");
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
