Live MCP URL: `https://learn-mcp-step-06.imperial-king.workers.dev/mcp`

# Step 06 Notes: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security

## 1. Architecture: Hyperdrive, Least Privilege, and Forced RLS

```mermaid
flowchart LR
    Client["Claude / ChatGPT"] -->|"OAuth Bearer JWT -> POST /mcp"| Worker["Cloudflare Worker (learn-mcp-step-06)"]
    Worker -->|"Verify JWT & re-check membership/role"| D1["Cloudflare D1 (learn-mcp-step-06-auth)"]
    Worker -->|"forTenant(ctx, fn): BEGIN + set_config('app.tenant_id', $1, true)"| HD["Cloudflare Hyperdrive (pooling ON, query caching OFF)"]
    HD -->|"Pooled TCP as stockroom_connector (NOBYPASSRLS)"| Neon["Neon Postgres (step-06 branch, FORCED RLS on all 5 tables)"]
    CLI["Owner CLI (db:migrate / db:seed)"] -.->|"Direct owner URL (neondb_owner, never bound to Worker)"| Neon
```

---

## 2. Why Hyperdrive Pooling Matters — and Why Query Caching Is Off

### Connection pooling for Workers (Book Lesson 19.17)
- Cloudflare Workers are short-lived, stateless isolates that cannot keep a module-level Postgres connection pool across requests.
- Opening a brand-new TCP + TLS + Postgres authentication handshake directly to Neon on every MCP tool call adds round-trip latency and quickly exhausts Neon's connection limit when multiple staff call tools concurrently.
- **Cloudflare Hyperdrive** keeps a warm pool of Postgres connections close to Neon and multiplexes many short Worker requests onto those pooled connections via `env.HYPERDRIVE.connectionString`.
- The Worker holds **no `DATABASE_URL` secret** — all runtime traffic goes exclusively through the `HYPERDRIVE` binding.

### Why Hyperdrive query caching MUST be disabled (Book Lesson 19.9 & 19.10)
- Hyperdrive's query cache keys entries on the **SQL text and bind parameters**. It does **not** include PostgreSQL session/transaction settings such as `current_setting('app.tenant_id', true)` in the cache key.
- If query caching were enabled and Company A and Company B executed the same SQL text (for example, a query filtered by RLS), Hyperdrive could return Company A's cached rows to Company B.
- Therefore, the Step 06 Hyperdrive configuration is created with `--caching-disabled=true` (connection pooling **on**, query caching **off**).

---

## 3. Branches per Environment & Two Database Roles

### Neon branching
- **`step-06` branch (production):** Branched from `step-05` so earlier steps stay untouched while graded. Hyperdrive points to this branch.
- **`step-06-dev` branch (local development):** Branched from `step-06` so local migrations and write tests never touch production data.
- **Local PostgreSQL 18.4 (`TEST_DATABASE_URL`):** Used by Vitest, which creates and drops a disposable database per test file so automated tests never touch any Neon branch.

### Two roles (Least Privilege)
| Role | Created where | Capabilities | Used by |
| --- | --- | --- | --- |
| `neondb_owner` (owner) | Neon default | Owns tables, applies numbered SQL migrations, runs `db:seed` | CLI scripts only (`DATABASE_URL` in git-ignored `.dev.vars`, never bound to Worker) |
| `stockroom_connector` | SQL migration [`005_connector_role_and_grants.sql`](./db/migrations/005_connector_role_and_grants.sql) | `LOGIN`, `rolbypassrls = false`, `rolsuper = false`; `SELECT, INSERT, UPDATE, DELETE` on the 5 business tables (+ read-only `SELECT` on `staging.flat_sales`). No DDL, no `TRUNCATE`, no `schema_migrations`. | Worker via Hyperdrive (`env.HYPERDRIVE`) |

- **Why the role is created in SQL, never in the Neon Console or API:** Roles created via the Neon Console/API automatically join `neon_superuser`, which grants `BYPASSRLS` and silently skips every row-level security policy. Migration `005` creates `stockroom_connector` in SQL and explicitly fails if `rolbypassrls` or `rolsuper` is `true`, and `test/rls-matrix.test.ts` asserts both remain `false`.

---

## 4. Production MCP Tools

Every sales tool in [`src/sales/tools.ts`](./src/sales/tools.ts) routes through the single `forTenant(tenant, fn)` helper in [`src/db/worker.ts`](./src/db/worker.ts), returns full readable output in `content[0].text` alongside `structuredContent`, and never accepts SQL, `orgId`, or `unitPrice` as input.

| Tool | Purpose | Key safeguards & design choices | Annotations |
| --- | --- | --- | --- |
| `list_orders` | Browse and filter orders (`fromDate`, `toDate`, `customerId`, `productId`, `status`) | Keyset cursor pagination on `(order_date DESC, order_id DESC)` backed by `idx_orders_org_date_id`; capped at 25 rows/page (default 10) to fit model context | `readOnlyHint: true`, `idempotentHint: true` |
| `get_sales_summary` | Totals grouped by `month`, `product`, or `customer` with optional date range & `includeCancelled` | Reuses the exact shared parameterized queries (`queryMonthlySales`, `queryProductSales`, `queryCustomerSales`) behind `answer_business_question`; capped at 25 rows + overall totals block | `readOnlyHint: true`, `idempotentHint: true` |
| `get_order` | Fetch one order header + line items by `orderId` | Returns identical `"Order not found."` whether the order is missing or belongs to another company | `readOnlyHint: true`, `idempotentHint: true` |
| `create_order` | Record a new order and its `order_items` | Strict Zod + calendar-date + duplicate-product validation; runs inside `forTenant`'s transaction so header + lines commit or roll back atomically; copies current `products.catalog_price` into `order_items.unit_price` | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` |
| `describe_schema`, `answer_business_question`, `compare_designs` | Step 5 read-only schema, analytics, and normalization comparison tools | Preserved and routed through `forTenant` + `stockroom_connector` | `readOnlyHint: true`, `idempotentHint: true` |

---

## 5. Forced Row-Level Security & Closing Lesson 19.10 Gaps

Migration [`006_row_level_security.sql`](./db/migrations/006_row_level_security.sql) enables **and forces** RLS on all five business tables (`categories`, `customers`, `products`, `orders`, `order_items`) with one policy `FOR ALL TO PUBLIC`:

```sql
USING      (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true))
```

- **Failing closed:** When no company is set, `current_setting('app.tenant_id', true)` returns `NULL`; `org_id = NULL` evaluates to `UNKNOWN` (false), so reads return 0 rows and writes are rejected.
- **One company per transaction (Lesson 19.9):** `forTenant(ctx, fn)` opens a transaction (`BEGIN`), executes `SELECT set_config('app.tenant_id', $1, true)` with the verified token's `orgId` as a bound parameter (`is_local = true`), runs the tool's queries, and commits (or rolls back). Because `is_local` is `true`, PostgreSQL clears `app.tenant_id` when the transaction ends — a pooled Hyperdrive connection never leaks a tenant setting to the next request.
- **Owner scripts respect forced RLS:** [`db/seed-org.ts`](./db/seed-org.ts) sets `app.tenant_id` to `sourceOrgId` to read demo rows, then switches `app.tenant_id` to `targetOrgId` inside the transaction before inserting.

### Lesson 19.10 gaps closed
| Gap outside RLS | Mitigation in Step 06 |
| --- | --- |
| Foreign/composite keys | Every table has `org_id` leading its `PRIMARY KEY`, `UNIQUE`, and `FOREIGN KEY` constraints (`004_normalize_3nf.sql`) |
| Existence leaks in errors | `get_order` and `create_order` return identical `"not found"` errors whether a record does not exist or belongs to another company |
| Roles skipping RLS | `stockroom_connector` created in SQL (`rolbypassrls = false`, `rolsuper = false`), verified by migration `005` and automated tests; `FORCE ROW LEVEL SECURITY` covers table owners too |
| `SECURITY DEFINER` functions, views, materialized views | Default `EXECUTE` revoked; zero `SECURITY DEFINER` functions, non-`security_invoker` views, or materialized views reachable by `stockroom_connector` (verified in `test/rls-matrix.test.ts`) |
| `TRUNCATE` (bypasses RLS) | `TRUNCATE` revoked from `PUBLIC`, `stockroom_connector`, and the owner role **plus** a `BEFORE TRUNCATE` (`SECURITY INVOKER`) trigger on all 5 business tables blocking `TRUNCATE` for every role |
| Shared query cache | Hyperdrive created with `--caching-disabled=true` |
| Row data in logs/errors | `safeDbErrorMessage` and `logSafeDbError` in [`src/shared/errors.ts`](./src/shared/errors.ts) map PG SQLSTATE codes to safe messages and never log row contents, parameters, or `err.detail` |

---

## 6. Data Matrix, Planted Bugs & Which Check Catches Which Bug (Lesson 19.12)

[`test/rls-matrix.test.ts`](./test/rls-matrix.test.ts) seeds two companies (`org-alpha` and `org-beta`, including unique canary rows in `org-beta`), runs the full data matrix as `stockroom_connector`, and verifies three planted bugs:

| Planted Bug | Caught by RLS Data Matrix? | Caught by Bypass-RLS Query Check & Static Guard? | Why |
| --- | --- | --- | --- |
| **1. Policy with `WITH CHECK (true)` on `public.orders`** | **Yes** | No (Bypass-RLS role skips policies) | Under `stockroom_connector` acting as `org-alpha`, the matrix attempts a cross-tenant `INSERT` with `org_id = 'org-beta'`. Normally `WITH CHECK` blocks it; with `WITH CHECK (true)` the insert succeeds and the matrix immediately fails. |
| **2. Query run outside `forTenant` (or using session-level `SET`)** | **Yes** | Yes (Static Guard flags `withDb`/direct `pg` in `src/sales/tools.ts`) | Without `forTenant`, `app.tenant_id` is unset so the query fails closed (0 rows instead of `org-alpha`'s rows). If buggy code used session-level `SET` (`is_local = false`), the pooled-connection reuse test catches `org-beta` leaking into the next query on the same connection. |
| **3. Tool query omitting `WHERE org_id = $1`** | **No** | **Yes** | **Why the matrix misses it:** RLS still filters `public.orders` to `app.tenant_id = 'org-alpha'`, so `org-beta`'s canary rows remain hidden even when the SQL forgot `WHERE org_id = $1`. **Why the query check catches it:** Running every tool query as a role that bypasses RLS (with both `org-alpha` and `org-beta` present and no `app.tenant_id` set) immediately leaks `ORD-BETA-SECRET` if any query omits `WHERE org_id = $1`, and the static guard in `test/rls-matrix.test.ts` also fails if any SQL template referencing a `public.*` business table lacks `org_id`. |

---

## 7. How to Confirm Requests Go Through Hyperdrive

1. **No `DATABASE_URL` secret on the Worker:** Confirm in Cloudflare Dashboard (**Workers & Pages → `learn-mcp-step-06` → Settings → Variables and Secrets**) that `HYPERDRIVE` is bound and there is no `DATABASE_URL` secret.
2. **Hyperdrive metrics:** Open **Cloudflare Dashboard → Storage & Databases → Hyperdrive → `learn-mcp-step-06-db` → Metrics** after running prompts in Claude and ChatGPT — you will see active **Queries**, **Client connections**, and **Cache hit rate = 0%** (confirming query caching is disabled).
3. **Worker Logs:** Run `.\node_modules\.bin\wrangler.cmd tail learn-mcp-step-06` while calling `list_orders`, `get_sales_summary`, and `create_order` to observe live `/mcp` invocations.

---

## 8. Practice Questions
Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 A, 7 D, 8 C, 9 C, 10 B, 11 A, 12 C (Wrong), 13 D, 14 B, 15 C

Score: 14/15

---

## 9. Reflection

- What I learned: I learned about hyperdrive, connection pooling, and row level security.
- What was hard and how I got past it: Understanding how RLS was hard, but soon I realized its just WHERE on each query by default.
- What I will learn next on my own: I will learn Neon roles, and their relation to migrations on my own.
