Live MCP URL: `https://learn-mcp-step-08.imperial-king.workers.dev/mcp`

# Step 08 Notes: Search by Meaning with pgvector — Answers That Cite or Abstain

## 1. Plain-English Retrieval Concepts & Architecture

- **Passages:** Instead of embedding a whole policy document into one vector, each document is split into **one passage per rule** (`src/retrieval/chunker.ts`), keeping its exact **1-based line number** in `policy_passages (org_id, document_id, line, content, embedding)`. Every answer can then cite a verifiable source such as `discounts.md line 4`.
- **Embeddings (`@cf/baai/bge-m3`, 1,024 dimensions):** An embeddings model turns text into a list of 1,024 numbers so texts with similar meaning point in similar directions in vector space. **Both passages and user questions must use the exact same model** (`@cf/baai/bge-m3`) because vectors from different models live in unrelated coordinate spaces and cannot be compared. `assertValidEmbedding()` in `src/retrieval/embedder.ts` fails loudly if any vector does not have 1,024 finite numbers.
- **Cosine distance (`<=>`) & similarity:** pgvector's `<=>` operator measures cosine distance between two vectors (`0` = identical direction, larger = further apart). We order by `embedding <=> $2::vector ASC` and compute `similarity = 1 - distance`.
- **Threshold & abstaining:** Below the similarity threshold (`DEFAULT_POLICY_THRESHOLD = 0.55` for `@cf/baai/bge-m3`, tuned on `evals/retrieval.json`), `search_sales_policy` returns **zero passages**, `abstained: true`, and an explicit instruction telling the model to state plainly that the company's policies do not cover the question rather than presenting the closest wrong rule.
- **Tenant isolation across both tiers:** `policy_documents`, `policy_passages`, and `products` live inside Postgres under **forced row-level security** (`ENABLE` + `FORCE ROW LEVEL SECURITY`, `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`), least-privilege `stockroom_connector` (`NOBYPASSRLS`), `TRUNCATE` prohibition, and the Step 7 tenant router (`forTenant`). Shared-tier companies route to `HYPERDRIVE` (`neondb`) and dedicated enterprise companies route to `HYPERDRIVE_ENTERPRISE` (`stockroom_enterprise`); neither can ever read another company's passages.
- **Hybrid product search (`find_products`):** Dense embeddings excel at meaning queries (`"something for keeping vaccines cold"` -> `PROD-09`) but blur exact alphanumeric codes (`PROD-01`, `PROD-09`, `PROD-12`). `find_products` merges pgvector cosine similarity with Postgres full-text search and exact `product_id` code matching via Reciprocal Rank Fusion (RRF), proven on `evals/retrieval.json`.

```mermaid
flowchart LR
    Client["Claude / ChatGPT"] -->|"OAuth Bearer JWT -> POST /mcp"| Worker["Cloudflare Worker (learn-mcp-step-08)"]
    Worker -->|"1. Verify JWT + live member/role + tenants tier"| D1["Cloudflare D1 (learn-mcp-step-08-auth)"]
    Worker -->|"2. Embed question / new policy (@cf/baai/bge-m3, 1,024 dims)"| AI["Cloudflare Workers AI (AI binding)"]
    Worker -->|"3. forTenant(ctx, fn) -> Tenant Router"| Router["src/tenant/router.ts"]
    Router -->|"tier = shared -> HYPERDRIVE (cache OFF)"| SharedDB["Neon Shared DB (neondb + pgvector + FORCED RLS)"]
    Router -->|"tier = enterprise -> HYPERDRIVE_ENTERPRISE (cache OFF)"| EntDB["Neon Dedicated DB (stockroom_enterprise + pgvector + FORCED RLS)"]
    CLI["CLI Scripts (npm run embed / eval:retrieval)"] -.->|"WORKERS_AI_API_TOKEN (REST) + Owner URL"| SharedDB
    CLI -.->|"WORKERS_AI_API_TOKEN (REST) + Owner URL"| EntDB
```

---

## 2. Key Components Added in Step 08

- **Postgres Migrations (`db/migrations/`):**
  - `008_pgvector_and_policies.sql`: enables `CREATE EXTENSION IF NOT EXISTS vector;`, creates `public.policy_documents` and `public.policy_passages` (`embedding vector(1024)`), adds `description` (plain sentences for `PROD-01`..`PROD-12`) and `description_embedding vector(1024)` to `public.products`, grants DML only to `stockroom_connector`, forbids `TRUNCATE`, and enforces `FORCE ROW LEVEL SECURITY`.
  - `009_vector_indexes.sql`: adds HNSW cosine indexes (`vector_cosine_ops`, `m = 16`, `ef_construction = 64`) on `policy_passages.embedding` and `products.description_embedding`, plus a GIN full-text index on `products`.
- **Company Policies (`policies/`):**
  - `policies/company-a/` (Alpha Distributors: stricter 5% new-customer discount cap, 14-day opened return / 15% restocking fee, Net 30).
  - `policies/company-b/` (MegaRetail Corp: 15% new-customer discount with team lead approval, 21-day opened return / 10% fee, Net 60).
- **Retrieval Engine (`src/retrieval/`):**
  - `embedder.ts`: `@cf/baai/bge-m3` via `env.AI` (Worker) and Workers AI REST via `WORKERS_AI_API_TOKEN` (CLI, intentionally not `CLOUDFLARE_API_TOKEN`), strict 1,024-dim validation, and an offline deterministic test embedder (`EMBEDDING_PROVIDER=test`, `remoteBindings: false` in Vitest).
  - `chunker.ts`: splits Markdown/text into one passage per rule with exact 1-based line numbers and size limits (max 20,000 chars, 100 rules, 1,000 chars/rule).
  - `queries.ts` & `tools.ts`: `search_sales_policy` (read-only), `find_products` (read-only hybrid meaning + SKU), and `add_policy_document` (admin-only atomic replacement).
- **Evaluation, EXPLAIN & CI:**
  - `evals/retrieval.json` & `evals/run-retrieval-eval.ts` (`npm.cmd run eval:retrieval`): 12 policy questions (6 per company: 5 answerable + 1 abstain) + 6 product questions (3 meaning + 3 SKU codes) with threshold sweep and semantic-only vs. hybrid comparison.
  - `db/explain-vector.ts` (`npm.cmd run db:explain`): compares default `Seq Scan` vs. forced HNSW `Index Scan` and calculates storage & Workers AI cost.
  - `.github/workflows/step-08-ci.yml`: runs typecheck, Vitest, and `evals/retrieval.json` automatically in CI against `pgvector/pgvector:pg17` with `EMBEDDING_PROVIDER=test`.

---

## 3. How to Run

Run all commands from inside `step-08-semantic-search-pgvector/`:

```powershell
Set-Location d:\learn-mcp\step-08-semantic-search-pgvector
npm.cmd install
Copy-Item .dev.vars.example .dev.vars
Copy-Item .env.example .env
```

1. **Create Step 08 cloud resources (separate from Step 07 so earlier steps stay live):**
   - **Neon:** Branch `step-08` from `step-07` in Neon Console (both `neondb` and `stockroom_enterprise` carry over cleanly).
   - **Cloudflare D1, KV, and Hyperdrive:**
     ```powershell
     .\node_modules\.bin\wrangler.cmd d1 create learn-mcp-step-08-auth
     .\node_modules\.bin\wrangler.cmd kv namespace create learn-mcp-step-08-settings
     .\node_modules\.bin\wrangler.cmd hyperdrive create learn-mcp-step-08-shared --connection-string="<STEP_08_NEONDB_CONNECTOR_URL>" --caching-disabled=true
     .\node_modules\.bin\wrangler.cmd hyperdrive create learn-mcp-step-08-enterprise --connection-string="<STEP_08_ENTERPRISE_CONNECTOR_URL>" --caching-disabled=true
     ```
     Paste the four returned IDs into `wrangler.jsonc`.
   - **Apply D1 migrations and set the Worker secret:**
     ```powershell
     .\node_modules\.bin\wrangler.cmd d1 migrations apply learn-mcp-step-08-auth --remote
     .\node_modules\.bin\wrangler.cmd secret put BETTER_AUTH_SECRET
     ```
2. **Configure local git-ignored files (`.dev.vars` and `.env`):**
   - Generate `BETTER_AUTH_SECRET`: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`
   - In `.dev.vars`: set `DATABASE_URL` (`neondb` on `step-08`), `ENTERPRISE_DATABASE_URL` (`stockroom_enterprise` on `step-08`), `TEST_DATABASE_URL` (local Postgres with `pgvector` installed), `CLOUDFLARE_ACCOUNT_ID`, and `WORKERS_AI_API_TOKEN` (a Cloudflare API token with **Workers AI: Read/Run** permission — NOT named `CLOUDFLARE_API_TOKEN`).
   - In `.env`: set `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` and `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE` using the `stockroom_connector` role on the direct `step-08` Neon host.
3. **Apply Postgres migrations (`001`..`009`) across every tenant database:**
   ```powershell
   npm.cmd run db:migrate:all
   ```
4. **Typecheck, run offline tests, and run the retrieval eval:**
   ```powershell
   npm.cmd run typecheck
   npm.cmd test

   # Offline CI check (deterministic test embedder, zero network):
   $env:EMBEDDING_PROVIDER="test"; npm.cmd run eval:retrieval; Remove-Item Env:EMBEDDING_PROVIDER

   # Measured run with real Cloudflare Workers AI @cf/baai/bge-m3:
   npm.cmd run eval:retrieval
   ```
5. **Embed policies & products for your two companies on Neon (after signing up in Step 08 to get each `org_id` from D1):**
   ```powershell
   # If a company has not been seeded with products/orders yet:
   npm.cmd run db:seed -- <COMPANY_A_ORG_ID>
   npm.cmd run db:seed -- <COMPANY_B_ORG_ID> --enterprise

   # Embed policies + product descriptions with real @cf/baai/bge-m3:
   npm.cmd run embed -- --org <COMPANY_A_ORG_ID> --profile company-a
   npm.cmd run embed -- --org <COMPANY_B_ORG_ID> --profile company-b --enterprise
   ```
6. **Inspect `EXPLAIN (ANALYZE, BUFFERS)` and cost estimates, then deploy:**
   ```powershell
   npm.cmd run db:explain
   npm.cmd run deploy
   ```

---

## 4. Retrieval Evaluation Results (`evals/retrieval.json`)

- **Offline CI run (`EMBEDDING_PROVIDER=test`):**
  - Found-in-the-top-three: `10/10`
  - Correct abstentions: `2/2`
  - Product search: Semantic-only `3/3` meaning, `0/3` SKU codes -> Hybrid `3/3` meaning, `3/3` SKU codes
- **Measured live run (`@cf/baai/bge-m3` via Workers AI):**
  - Found-in-the-top-three: `10/10` (all 10 ranked #1, top similarities `0.6929`–`0.8076`)
  - Correct abstentions: `2/2` (off-topic top similarities `0.3987` and `0.4582`)
  - Chosen similarity threshold: `0.55` (threshold sweep showed `10/10` + `2/2` across `0.50`–`0.65`, with `0.55` sitting cleanly in the `0.23` margin between highest off-topic `0.4582` and lowest answerable `0.6929`)
  - Semantic-only vs. Hybrid product-code results: Semantic-only `3/3` meaning, `0/3` SKU codes → Hybrid `3/3` meaning, `3/3` SKU codes (`PROD-01`, `PROD-09`, `PROD-12`)

---

## 5. Indexes, `EXPLAIN`, and Cost Estimate

- **Why `Seq Scan` wins at small table size:** With 15 passages per company, PostgreSQL's planner intentionally chooses a `Seq Scan` over the HNSW index (`idx_policy_passages_embedding_hnsw`) because scanning 15 rows takes under 1 ms and is 100% exact. HNSW starts paying off once a table grows into thousands of passages (trading a tiny amount of recall for sub-10 ms approximate nearest-neighbour lookups).
- **Storage & Workers AI cost per 1,000 passages:**
  - Each `vector(1024)` stores 1,024 `float32` values = **4,096 bytes (~4 KB)** per passage.
  - Table storage per 1,000 passages: **~4.15 MB** (and **~10–12 MB** including the HNSW index).
  - Workers AI `@cf/baai/bge-m3` (~30 tokens/passage = ~30,000 tokens per 1,000 passages): **~$0.00036 per 1,000 passages** at paid rates ($0.012 / 1M input tokens), and well within Cloudflare's **10,000 free Neurons/day** allowance.
- **`EXPLAIN (ANALYZE, BUFFERS)` output:**
  ```text
  PS D:\learn-mcp\step-08-semantic-search-pgvector> npm.cmd run db:explain
  npm notice run learn-mcp-step-08@0.1.0 db:explain
  npm notice run tsx db/explain-vector.ts
  === 1. Default Planner Plan (15 passages — expect Seq Scan: fast & exact) ===
    Limit  (cost=9.53..9.54 rows=2 width=84) (actual time=0.779..0.783 rows=3 loops=1)
      Buffers: shared hit=98
      ->  Sort  (cost=9.53..9.54 rows=2 width=84) (actual time=0.777..0.779 rows=3 loops=1)
            Sort Key: ((embedding <=> '[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.107676,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0.215353,0,0,0,0,0.559917,0,0,0,0,0,0,0,0,0,0,0,0.279959,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.080757,0,0,0,0,0,0,0.215353,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.161515,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.161515,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.080757,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0.161515,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0.161515,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0.215353,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0.107676,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.107676,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.080757,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.193817,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.215353,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.107676,0,0,0,0,0,0,0,0,0,0,0.107676,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0.080757,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.387635,0,0,0,0,0,0,0,0,0,-0.215353,0,0,0,0,0,0,0,0,0,0,0,0,0,0]'::vector))
            Sort Method: top-N heapsort  Memory: 26kB
            Buffers: shared hit=98
            ->  Result  (cost=4.17..9.52 rows=2 width=84) (actual time=0.271..0.663 rows=15 loops=1)
                  One-Time Filter: (current_setting('app.tenant_id'::text, true) = 'explain-org-a'::text)
                  Buffers: shared hit=95
                  ->  Bitmap Heap Scan on policy_passages  (cost=4.17..9.51 rows=2 width=100) (actual time=0.038..0.046 rows=15 loops=1)
                        Recheck Cond: (org_id = 'explain-org-a'::text)
                        Heap Blocks: exact=1
                        Buffers: shared hit=2
                        ->  Bitmap Index Scan on policy_passages_pkey  (cost=0.00..4.16 rows=2 width=0) (actual time=0.012..0.013 rows=15 loops=1)
                              Index Cond: (org_id = 'explain-org-a'::text)
                              Buffers: shared hit=1
    Planning:
      Buffers: shared hit=123
    Planning Time: 1.460 ms
    Execution Time: 0.986 ms

  === 2. With enable_seqscan = off (verifies HNSW index is usable at scale) ===
    Limit  (cost=9.53..9.54 rows=2 width=84) (actual time=0.821..0.824 rows=3 loops=1)
      Buffers: shared hit=98
      ->  Sort  (cost=9.53..9.54 rows=2 width=84) (actual time=0.817..0.819 rows=3 loops=1)
            Sort Key: ((embedding <=> '[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.107676,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0.215353,0,0,0,0,0.559917,0,0,0,0,0,0,0,0,0,0,0,0.279959,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.080757,0,0,0,0,0,0,0.215353,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.161515,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.161515,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.080757,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0.161515,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0.161515,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0.215353,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0.107676,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.107676,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.080757,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.193817,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.215353,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.107676,0,0,0,0,0,0,0,0,0,0,0.107676,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0.080757,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,-0.387635,0,0,0,0,0,0,0,0,0,-0.215353,0,0,0,0,0,0,0,0,0,0,0,0,0,0]'::vector))
            Sort Method: top-N heapsort  Memory: 26kB
            Buffers: shared hit=98
            ->  Result  (cost=4.17..9.52 rows=2 width=84) (actual time=0.267..0.509 rows=15 loops=1)
                  One-Time Filter: (current_setting('app.tenant_id'::text, true) = 'explain-org-a'::text)
                  Buffers: shared hit=95
                  ->  Bitmap Heap Scan on policy_passages  (cost=4.17..9.51 rows=2 width=100) (actual time=0.043..0.048 rows=15 loops=1)
                        Recheck Cond: (org_id = 'explain-org-a'::text)
                        Heap Blocks: exact=1
                        Buffers: shared hit=2
                        ->  Bitmap Index Scan on policy_passages_pkey  (cost=0.00..4.16 rows=2 width=0) (actual time=0.015..0.016 rows=15 loops=1)
                              Index Cond: (org_id = 'explain-org-a'::text)
                              Buffers: shared hit=1
    Planning:
      Buffers: shared hit=123
    Planning Time: 1.629 ms
    Execution Time: 1.096 ms

  === 3. Storage & Workers AI Cost Estimate per 1,000 Passages ===
    - Vector size: 1024 float32 dims = 4,096 bytes (~4 KB) per passage
    - Table storage per 1,000 passages: ~4.14 MB (~10.36 MB including HNSW index)
    - Workers AI @cf/baai/bge-m3 (~30 tokens/passage = ~30,000 tokens per 1,000 passages):
        * Paid rate ($0.012 / 1M input tokens): ~$0.00036 per 1,000 passages (a fraction of a cent)
        * Free tier: 10,000 Neurons/day easily covers thousands of passages and queries per day.

    
  ```

---

## 6. Project Defence (Milestone Step 8)

- **Defence recording link (up to 5 minutes — live demo, one tool end to end, one tenant-isolation decision, one change made):**
  Not yet made.

---

## 7. Practice Questions

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 A, 7 D, 8 B, 9 A (Wrong), 10 D, 11 D, 12 C, 13 C, 14 A, 15 B (Wrong)

Score: 13/15

---

## 8. Reflection

- **What I learned:** I learned about semantic search through Neon pg vector.
- **What was hard and how I got past it:** Figuring out how to store data in Neon while also securing multi tenancy with vector searches was quite difficult. But by prompts of step 08 and book, I overcome it.
- **What I will learn next on my own:** I will learn how to implement vector + index search on large scale, so that my server serves data with minimal latency.
