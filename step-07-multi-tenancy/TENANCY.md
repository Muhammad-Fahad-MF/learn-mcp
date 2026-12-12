# Multi-Tenant Architecture Decision Record (`TENANCY.md`)

**Client:** Stockroom
**Server:** `learn-mcp-step-07`
**Decision date:** 2026-12-12

---

## 1. Context

Stockroom serves two distinct customer segments from one MCP deployment:

1. **Many small distributors (Shared plan):** Price-sensitive teams that sign up quickly and need strong logical isolation without per-tenant infrastructure overhead.
2. **Large enterprise retailers (Enterprise plan):** High-volume or regulated buyers who contractually require their business records in a dedicated database and staff sign-in through their own OIDC/SAML identity provider.

A single cross-tenant leak between any two customers would end Stockroom's business. At the same time, maintaining separate Worker codebases or deployments per customer would multiply release risk and operational cost.

---

## 2. Isolation Model Comparison

| Dimension | Shared Schema + Forced RLS (Pool) | Schema per Tenant (Bridge) | Database / Neon Project per Tenant (Silo) |
| --- | --- | --- | --- |
| **Isolation** | Logical isolation inside shared tables, enforced by PostgreSQL `ENABLE` + `FORCE ROW LEVEL SECURITY` using transaction-local `app.tenant_id`, composite `(org_id, ...)` keys, and a `NOBYPASSRLS` connector role. A misconfigured policy or bypass role can affect multiple tenants. | Namespace separation (`tenant_a.orders`, `tenant_b.orders`) within one database. Stronger than bare shared tables without RLS, but still shares one database catalog, extensions, connections, and roles. | Physical database boundary (separate Neon database, or separate Neon project for full compute/storage/key separation). Even a missing `WHERE` clause or policy bug cannot read another database's tables. |
| **Cost** | Lowest marginal cost per customer — hundreds of small distributors share one Neon database and one Hyperdrive connection pool. | Low compute cost, but PostgreSQL catalog bloat (`pg_class`, `pg_attribute`) and connection pooling complexity grow linearly with tenant count. | Highest marginal cost per tenant — each dedicated database needs its own Hyperdrive configuration (and its own compute/storage if isolated at the Neon project level). |
| **Migrations** | One migration run updates every shared-tier customer atomically; zero schema drift between shared tenants. | Every migration must iterate over `N` schemas. At hundreds of tenants, schema DDL locks and partial failures create drift and slow deploys. | Every migration must run across every dedicated database (automated via `npm run db:migrate:all`). Manageable when only enterprise customers have dedicated databases, painful at thousands of small tenants. |
| **Noisy neighbours** | Shared CPU, I/O, and connection pool; one tenant's heavy workload can degrade others unless mitigated with per-company rate limits and pagination caps. | Same shared database CPU/I/O and connection pool as shared schema; does not solve compute contention. | Dedicated database (and dedicated Neon project/branch when compute isolation is needed) isolates storage, indexes, and connection pools from shared-tier traffic. |
| **Backups & restore** | Point-in-time recovery (PITR) restores the whole database; restoring a single tenant requires restoring to a temporary Neon branch and extracting that `org_id`'s rows. | Per-schema `pg_dump` is possible, though PITR still operates at the database/branch level. | Straightforward per-tenant backup, export, PITR, and clean cryptographic/physical deletion when a customer closes their account. |
| **Compliance** | Meets standard SaaS security requirements when paired with forced RLS, least-privilege roles, and automated cross-tenant tests, but may not satisfy strict enterprise contracts demanding dedicated storage or region pinning. | Rarely satisfies strict "dedicated database" compliance clauses despite the extra operational complexity. | Directly satisfies contractual "dedicated database" requirements, data residency (via dedicated Neon project in the required region), and clean offboarding. |

---

## 3. Decision

**Adopt a hybrid two-tier model behind ONE stateless Worker deployment and ONE tenant router:**

1. **Default tier (`shared`):** Small distributors live in the shared Neon database (`neondb`), routed through the `HYPERDRIVE` binding (query caching disabled) as `stockroom_connector` (`NOBYPASSRLS`), protected by `FORCE ROW LEVEL SECURITY` on every business table (`categories`, `customers`, `products`, `orders`, `order_items`, `company_settings`) and transaction-local `set_config('app.tenant_id', $1, true)`.
2. **Enterprise tier (`enterprise`):** Large retailers that pay for or require physical isolation get a dedicated Neon database (`stockroom_enterprise` on Neon, or a dedicated Neon project for full compute/region isolation), routed through a dedicated Hyperdrive binding (`HYPERDRIVE_ENTERPRISE`, query caching disabled). The exact same numbered SQL migrations (`001`..`007`), `stockroom_connector` role, and forced RLS policies are applied to every dedicated database via `npm run db:migrate:all` as defense in depth.
3. **Why we skipped Schema per Tenant:** It adds migration fan-out and catalog overhead without solving noisy-neighbour compute contention or satisfying enterprise "dedicated database" contracts.
4. **Routing transparency & fail-closed behavior:**
   - D1 stores the `tenants` table (`org_id`, `tier`, `db_binding`) alongside `organization` and `member`.
   - `resolveTenant()` resolves `{ orgId, userId, role, tier, dbBinding, requestId }` once per request from the verified JWT plus live D1 queries.
   - `resolveHyperdriveBinding()` in `src/tenant/router.ts` maps `shared` -> `HYPERDRIVE` and `enterprise` -> `HYPERDRIVE_ENTERPRISE`. If an enterprise tenant's dedicated binding is missing or misconfigured, the router **fails closed** and refuses to fall back to the shared database.
   - **No tool code ever inspects `tenant.tier` or `tenant.dbBinding`.** Tools simply call `forTenant(tenant, fn)`.

---

## 4. Inventory of Every Surface That Touches Company Data

| Surface | Component / Name | Store(s) Touched | How Tenant Context Arrives & Is Enforced |
| --- | --- | --- | --- |
| **Auth / Request Entry** | `createProtectedMcpHandler` (`src/auth/index.ts`) -> `resolveTenant` (`src/tenant/context.ts`) | Cloudflare D1 (`jwks`, `member`, `tenants`) | Verifies JWT via JWKS (`sub`, `org_id`), re-queries D1 `member` on EVERY request (immediate removal/demotion enforcement), reads `tenants` tier/binding, attaches frozen `TenantContext` to `authInfo.extra.tenant`. |
| **Sales Tools (7)** | `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `get_order`, `create_order` (`src/sales/tools.ts`) | Neon Postgres (via Tenant Router + Hyperdrive) | Closed over `tenant` in `buildServer()`. Every query runs through `forTenant(tenant, fn)` with `set_config('app.tenant_id', $1, true)` AND explicit `WHERE org_id = $1`. Zero tools accept `org_id`, `user_id`, SQL, or `unitPrice`. |
| **Company Tools (6)** | `list_my_companies`, `list_company_members`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member` (`src/auth/tools.ts`) | Cloudflare D1 (`member`, `organization`, `invitation`, `session`), Neon Postgres (`company_settings`), Workers KV (`SETTINGS_KV`) | Closed over `tenant`. Admin-only tools call `requireAdmin(tenant)` on every call (returning `403 Forbidden` for members or demoted admins). No `switch_company` tool exists; `remove_member` accepts `email` (never `userId` or `orgId`) and scopes deletion to `tenant.orgId`. |
| **MCP Resources (2)** | `stockroom://company/settings`, `stockroom://orders/{orderId}` (`src/company/resources.ts`) | Workers KV (`SETTINGS_KV`), Neon Postgres (via `forTenant`) | Closed over `tenant`. Reads only `tenantKey(tenant, "settings")` or `forTenant(tenant, (c) => getOrderById(c, tenant.orgId, orderId))`. Guessed foreign URIs return identical `"Order not found."` errors. |
| **MCP Prompts (1)** | `sales_review` (`src/company/prompts.ts`) | Workers KV (`SETTINGS_KV`), Neon Postgres (via `getCompanySettings`) | Closed over `tenant`. Accepts only optional `focus` enum (never `orgId` or `userId`) and loads only the caller's company settings. |
| **Workers KV Cache** | `SETTINGS_KV` (`src/company/settings.ts`) | Cloudflare Workers KV | Every key is built with `tenantKey(ctx, "settings")` -> `org:<orgId>:settings`. Cached payloads double-check `cached.orgId === ctx.orgId`, and `update_company_settings` immediately deletes `org:<orgId>:settings`. |
| **Auth Browser Pages** | `/login`, `/select-company`, `/consent`, `/invite`, `/accept-invitation` (`src/auth/pages/`) | Cloudflare D1 | Identity comes only from signed Better Auth session cookies and signed `oauth_query`. `/select-company` verifies membership before updating `activeOrganizationId`. |
| **Structured Logs** | `tenantLogPrefix` (`src/tenant/helpers.ts`), `logSafeDbError` (`src/shared/errors.ts`), `[tenant-router]` (`src/db/worker.ts`) | Cloudflare Worker Logs | Logs only `org=<orgId>`, `req=<requestId>`, `tier`, `binding`, and Postgres SQLSTATE code — never business rows, query parameters, secrets, or `err.detail`. |
| **Future Primitives (Steps 11–15)** | `tenantObjectName(ctx)` & `TenantEnvelope` (`src/tenant/helpers.ts`) | Durable Objects, Queues, Workflows, MCP Tasks, Events | Pre-built and unit-tested in Step 07 so every stateful object uses `org:<orgId>:user:<userId>` (or `org:<orgId>`) and every background message carries `{ orgId, userId, requestId }` for runtime re-verification. |

---

## 5. Known Limitation: Invitations Without Outbound Email

Because this bootcamp server does not integrate an outbound email provider:

- `invite_member` writes a 7-day pending invitation through Better Auth's database adapter (`organizationId = tenant.orgId`, `inviterId = tenant.userId`) and returns a `/accept-invitation?code=<id>` link for the admin to share directly.
- **Verified-email gate:** `/accept-invitation` refuses any request unless the visitor has an active session **and** `session.user.emailVerified === true` **and** `session.user.email` matches `invitation.email` (case-insensitive).
- **Why this gate is required:** Without email delivery or `emailVerified` enforcement, an attacker who saw or guessed an invitation link could self-register an unverified email/password account with the colleague's address and hijack membership in the target company.
- **How accounts get verified:** Staff signing in through a company's OIDC/SAML SSO provider receive verified emails from their IdP. For email/password test accounts in this bootcamp, an administrator marks the test user's email verified in D1 before they accept an invitation. In production, Stockroom will enable Better Auth's email verification flow backed by a transactional email provider (e.g. Resend or Postmark).

---

## 6. Per-Company Single Sign-On (OIDC / SAML)

Better Auth's `@better-auth/sso` plugin is enabled with `organizationProvisioning: { disabled: false, defaultRole: "member" }`:

- **Linking a company's IdP:** An admin of an enterprise company registers their company's OIDC (or SAML 2.0) provider bound to their `organizationId` (plain members receive `403`). When staff enter their work email or company domain on `/login`, Better Auth redirects them to their company's IdP, verifies the assertion, and provisions them into that linked organization with `role = "member"` (never `admin`).
- **How this differs from Step 4's SSO setup:** Step 4 introduced `@better-auth/sso` to prove that an IdP authenticates *who* a person is while D1 still controls company membership and roles. In Step 07, that same per-company organization link plugs into the multi-tenant architecture: once provisioned into the enterprise organization, the user's OAuth token carries that organization's `org_id`, `resolveTenant` resolves `tier = "enterprise"` and `dbBinding = "HYPERDRIVE_ENTERPRISE"` from D1 `tenants`, and every MCP call routes automatically to the company's dedicated Neon database with zero extra endpoints or deployments.
- **When someone belongs to two companies:** If an employee already has a personal company (or belongs to another distributor) and also joins an enterprise company via SSO or invitation, they now hold multiple `member` rows in D1. On initial OAuth sign-in (`!isContinuation && rows.length > 1`), `postLogin.shouldRedirect` sends them to `/select-company` so they explicitly choose which company the new OAuth token will speak for. Because `isContinuation` is `true` after `/select-company` posts to `/api/auth/oauth2/continue`, the picker advances cleanly to `/consent` without looping. To switch companies later, the user disconnects and reconnects in Claude or ChatGPT.

---

## 7. Cross-Tenant Isolation Test Suite Coverage & Results

The cross-tenant suite lives in `test/tenancy/` and runs automatically with `npm test` (`vitest run`), alongside `test/rls-matrix.test.ts`, `test/auth.test.ts`, `test/oauth-e2e.test.ts`, `test/sales.test.ts`, `test/sales-queries.test.ts`, `test/migrations.test.ts`, and `test/stateless.test.ts`.

| Test File | Scenario / Attack Vector | Expected Outcome |
| --- | --- | --- |
| `test/tenancy/database-isolation.test.ts` | `tenantKey`, `tenantObjectName`, `createTenantEnvelope` unit tests + injection (`:`, `..`, empty) | Distinct prefixed keys/names; injection inputs throw |
| `test/tenancy/database-isolation.test.ts` | `resolveHyperdriveBinding` shared vs. enterprise + missing dedicated binding | Routes accurately; enterprise fails closed (never falls back to shared) |
| `test/tenancy/database-isolation.test.ts` | `runMigrationsAcrossDatabases` across disposable shared + dedicated Postgres DBs | All 7 migrations (`001`..`007`) applied identically; idempotent on rerun |
| `test/tenancy/database-isolation.test.ts` | Shared Company A querying across all sales & settings queries vs. Shared C & Dedicated B | Zero cross-tenant rows; identical `"Order not found."` for foreign order IDs |
| `test/tenancy/database-isolation.test.ts` | Planted bug: query with `WHERE org_id = $1` removed on `public.orders` and `public.company_settings` | Blocked by forced RLS under `stockroom_connector`; caught under Bypass-RLS check |
| `test/tenancy/worker-isolation.test.ts` | Schema audit across all 13 tools and `sales_review` prompt | Zero tools/prompts accept `org_id`/`user_id`; no `switch_company` tool exists |
| `test/tenancy/worker-isolation.test.ts` | Company A calling `list_orders`, `get_order`, `create_order`, `get_sales_summary`, `answer_business_question`, `describe_schema`, `compare_designs` (including injected `org_id` arg) | Sees only Company A's data; guessed Enterprise B & Shared C order IDs return `"Order not found."` |
| `test/tenancy/worker-isolation.test.ts` | Guessed resource URIs (`stockroom://orders/ORD-ENT-B-SECRET`, `stockroom://orders/ORD-SHARED-C-SECRET`, `note://...`, `stockroom://org/.../settings`) & `sales_review` prompt | All foreign URIs rejected; static settings resource & prompt reflect only caller's company |
| `test/tenancy/worker-isolation.test.ts` | `SETTINGS_KV` caching under `org:<orgId>:settings`, cache invalidation on `update_company_settings`, member refusal (`403`) | Separate KV keys per company; updating Company A clears only Company A's key; member receives `403` |
| `test/tenancy/worker-isolation.test.ts` | Forged cross-company token + `/select-company` POST to non-member company | Both refused with HTTP `403` |
| `test/tenancy/worker-isolation.test.ts` | `invite_member` & `remove_member` role checks, cross-company removal attempt, demoted admin & removed member calling with unexpired token | Member gets `403`; cross-company removal returns `"Member not found in your company."`; demoted admin gets `403` on next admin call; removed member gets HTTP `403` on next `/mcp` call |
| `test/oauth-e2e.test.ts` | Verified-email gate on `/accept-invitation` + dual-company `/select-company` connect/reconnect flow | Unverified invitee gets `403`; dual-company user picks Company 1 then Company 2 cleanly with no redirect loop |

### Recorded Run Results

> **TODO (User):** Run `npm.cmd test` inside `step-07-multi-tenancy/` and paste the date and summary output below before tagging `step-07-done`.

- **Date run:** 12/12/2026
- **Command:** `npm.cmd test`
- **Result:**  
``` 
   Test Files  9 passed (9)
   Tests  76 passed (76)
   Start at  22:01:47
   Duration  89.77s (transform 40%, tests 36%, import 24%)

   Isolate  9 workers spawned · ~3.43s startup each (spawn + environment, per file)
             at least ~6.86s faster with isolate: false — reuses workers across files instead of one per file

```

