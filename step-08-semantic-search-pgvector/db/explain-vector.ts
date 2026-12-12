/**
 * EXPLAIN & cost estimator for pgvector search (`npm run db:explain`, Prompt 8).
 *
 * 1. Runs `EXPLAIN (ANALYZE, BUFFERS)` against a disposable Postgres DB populated with
 *    Company A's 15 policy passages to show that Postgres intentionally picks a Sequential
 *    Scan at small table size (faster and exact).
 * 2. Re-runs with `SET LOCAL enable_seqscan = off` to verify the HNSW cosine index
 *    (`idx_policy_passages_embedding_hnsw`) is valid and ready once the table grows.
 * 3. Prints exact storage and Workers AI cost estimates per 1,000 passages.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import { forTenantDb } from "../src/db/client.ts";
import {
  createTestEmbedder,
  EMBEDDING_DIMENSIONS,
  toVectorLiteral,
} from "../src/retrieval/embedder.ts";
import { createDisposableTestDb } from "../test/db-helper.ts";
import { embedPoliciesForOrg } from "./embed.ts";
import { runMigrations } from "./migrate.ts";

const STEP_ROOT = path.resolve(import.meta.dirname, "..");
const REAL_MIGRATIONS_DIR = path.join(STEP_ROOT, "db", "migrations");

async function main(): Promise<void> {
  const testDb = await createDisposableTestDb();
  try {
    await runMigrations(testDb.connectionString, REAL_MIGRATIONS_DIR);
    const connUrl = await testDb.connectorConnectionString();
    const embedder = createTestEmbedder();

    await embedPoliciesForOrg(
      connUrl,
      "explain-org-a",
      path.join(STEP_ROOT, "policies", "company-a"),
      embedder
    );

    const [qVec] = await embedder.embed([
      "Can I give a 15% discount to a new customer on their first order?",
    ]);
    const vecLiteral = toVectorLiteral(qVec!);

    const sql = `
      EXPLAIN (ANALYZE, BUFFERS)
      SELECT document_id, line, content, (1 - (embedding <=> $2::vector))::float8 AS similarity
      FROM public.policy_passages
      WHERE org_id = $1
      ORDER BY embedding <=> $2::vector ASC
      LIMIT 3
    `;

    console.log("=== 1. Default Planner Plan (15 passages — expect Seq Scan: fast & exact) ===");
    const defaultPlan = await forTenantDb(connUrl, { orgId: "explain-org-a" }, async (client) => {
      const res = await client.query<{ "QUERY PLAN": string }>(sql, ["explain-org-a", vecLiteral]);
      return res.rows.map((r) => r["QUERY PLAN"]);
    });
    for (const line of defaultPlan) console.log(" ", line);

    console.log("\n=== 2. With enable_seqscan = off (verifies HNSW index is usable at scale) ===");
    const indexPlan = await forTenantDb(connUrl, { orgId: "explain-org-a" }, async (client) => {
      await client.query("SET LOCAL enable_seqscan = off");
      const res = await client.query<{ "QUERY PLAN": string }>(sql, ["explain-org-a", vecLiteral]);
      return res.rows.map((r) => r["QUERY PLAN"]);
    });
    for (const line of indexPlan) console.log(" ", line);

    // Storage & Workers AI cost estimate per 1,000 passages
    const rawVectorBytes = EMBEDDING_DIMENSIONS * 4; // float32 = 4 bytes per dimension
    const approxRowBytes = rawVectorBytes + 250; // vector + text + metadata overhead
    const rawMbPer1000 = (approxRowBytes * 1000) / (1024 * 1024);
    const withHnswMbPer1000 = rawMbPer1000 * 2.5; // HNSW graph adds ~1.5x–2x vector size

    console.log("\n=== 3. Storage & Workers AI Cost Estimate per 1,000 Passages ===");
    console.log(`  - Vector size: ${EMBEDDING_DIMENSIONS} float32 dims = ${rawVectorBytes.toLocaleString()} bytes (~4 KB) per passage`);
    console.log(`  - Table storage per 1,000 passages: ~${rawMbPer1000.toFixed(2)} MB (~${withHnswMbPer1000.toFixed(2)} MB including HNSW index)`);
    console.log("  - Workers AI @cf/baai/bge-m3 (~30 tokens/passage = ~30,000 tokens per 1,000 passages):");
    console.log("      * Paid rate ($0.012 / 1M input tokens): ~$0.00036 per 1,000 passages (a fraction of a cent)");
    console.log("      * Free tier: 10,000 Neurons/day easily covers thousands of passages and queries per day.");
  } finally {
    await testDb.drop();
  }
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
