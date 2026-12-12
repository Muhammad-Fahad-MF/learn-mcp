Live MCP URL: `https://learn-mcp-step-07.imperial-king.workers.dev/mcp`

# Step 07 Notes: Multi-Tenant MCP Servers and Databases

See [`TENANCY.md`](./TENANCY.md) for the full isolation-model comparison, architectural decision record, data-surface inventory, invitation verified-email limitation, per-company SSO notes, and cross-tenant test suite matrix.

---

## 1. Multi-Tenant Architecture

```mermaid
flowchart LR
    Client["Claude / ChatGPT"] -->|"OAuth Bearer JWT (bound to 1 org_id) -> POST /mcp"| Worker["Cloudflare Worker (learn-mcp-step-07)"]
    Worker -->|"1. Verify JWT + live member/role + tenants tier"| D1["Cloudflare D1 (learn-mcp-step-07-auth)"]
    Worker -->|"2a. Company settings cache (org:<orgId>:settings)"| KV["Workers KV (SETTINGS_KV)"]
    Worker -->|"2b. forTenant(ctx, fn) -> Tenant Router"| Router["src/tenant/router.ts"]
    Router -->|"tier = shared -> HYPERDRIVE (cache OFF)"| SharedDB["Neon Shared DB (neondb, FORCED RLS)"]
    Router -->|"tier = enterprise -> HYPERDRIVE_ENTERPRISE (cache OFF)"| EntDB["Neon Dedicated DB (stockroom_enterprise, FORCED RLS)"]
    CLI["Owner CLI (npm run db:migrate:all)"] -.->|"Applies 001..007 to ALL tenant DBs"| SharedDB
    CLI -.->|"Applies 001..007 to ALL tenant DBs"| EntDB
```

---

## 2. Key Components Built in Step 07

- **Single Tenant Module (`src/tenant/`):**
  - `resolveTenant()` (`src/tenant/context.ts`): resolves frozen `{ orgId, userId, role, tier, dbBinding, requestId }` once per request from the verified JWT + live D1 `member` and `tenants` tables. Removal or admin demotion takes effect on the very next request.
  - `tenantKey(ctx, ...parts)` (`src/tenant/helpers.ts`): builds `org:<orgId>:<parts...>` KV keys and rejects empty or separator-injection inputs.
  - `tenantObjectName(ctx, scope)` (`src/tenant/helpers.ts`): builds `org:<orgId>:user:<userId>` (or `org:<orgId>`) Durable Object names for Step 11+.
  - `TenantEnvelope` / `createTenantEnvelope(ctx)` (`src/tenant/helpers.ts`): carries `{ orgId, userId, requestId }` for Queues, Workflows, MCP Tasks, and Events in Steps 12–15.
  - `resolveHyperdriveBinding(env, ctx)` (`src/tenant/router.ts`): routes `shared` -> `HYPERDRIVE` and `enterprise` -> `HYPERDRIVE_ENTERPRISE`, failing closed if a dedicated binding is missing. No tool code inspects `tier` or `dbBinding`.
- **Migrations & Multi-DB Runner:**
  - D1 `migrations/0003_tenants.sql`: maps `org_id` -> `tier` (`shared` | `enterprise`) and `db_binding`.
  - Postgres `db/migrations/007_company_settings.sql`: adds `public.company_settings` with `stockroom_connector` DML grants, `TRUNCATE` forbidden, and `FORCE ROW LEVEL SECURITY`.
  - `db/migrate-all.ts` (`npm run db:migrate:all`): applies every numbered SQL migration across the shared database and every configured dedicated database in one run.
- **Company Tools, Resources & Prompts:**
  - Tools (`src/auth/tools.ts`): `list_my_companies` (explains reconnect-to-switch; no `switch_company` tool), `list_company_members` (admin), `get_company_settings`, `update_company_settings` (admin; updates Neon + clears `org:<orgId>:settings` in KV), `invite_member` (admin; writes via Better Auth adapter), `remove_member` (admin; takes `email`, never `userId` or `orgId`; immediate revocation).
  - Resources (`src/company/resources.ts`): `stockroom://company/settings` and `stockroom://orders/{orderId}` (tenant-scoped; foreign order URIs return identical `"Order not found."`).
  - Prompt (`src/company/prompts.ts`): `sales_review` (uses the signed-in company's settings; accepts no `orgId`/`userId`).
- **Hardened Invitation Acceptance (`src/auth/pages/accept-invitation.ts`):**
  - Enforces a signed-in session **and** `emailVerified === true` matching `invitation.email`.
- **Cross-Tenant Test Suite (`test/tenancy/`):**
  - `test/tenancy/database-isolation.test.ts` (Node + real local PostgreSQL 18.4: two disposable databases, `db:migrate:all`, planted missing-`WHERE` bug blocked by forced RLS).
  - `test/tenancy/worker-isolation.test.ts` (Workers runtime + D1 + `SETTINGS_KV` + both `HYPERDRIVE` and `HYPERDRIVE_ENTERPRISE` bindings).

---

## 3. How to Run

Run all commands from inside `step-07-multi-tenancy/`:

```powershell
Set-Location d:\learn-mcp\step-07-multi-tenancy
npm.cmd install
Copy-Item .dev.vars.example .dev.vars
Copy-Item .env.example .env
```

1. **Configure local env files (git-ignored):**
   - Generate `BETTER_AUTH_SECRET` with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` and paste it into `.dev.vars`.
   - In `.dev.vars`, set `DATABASE_URL` (`neondb`) and `ENTERPRISE_DATABASE_URL` (`stockroom_enterprise`) using the **`neondb_owner`** role on your **`step-07`** Neon branch, plus your local PostgreSQL 18.4 `TEST_DATABASE_URL`.
   - In `.env`, set `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` and `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE` using the least-privilege **`stockroom_connector`** role on the direct `step-07` Neon host (no `-pooler`).

2. **Typecheck and run tests:**
   ```powershell
   npm.cmd run typecheck
   npm.cmd test
   ```

3. **Apply migrations across all tenant databases (shared + enterprise):**
   ```powershell
   npm.cmd run db:migrate:all
   ```

4. **Seed a shared or enterprise company (after signing up to get `org_id` from D1):**
   ```powershell
   npm.cmd run db:seed -- <SHARED_ORG_ID>
   npm.cmd run db:seed -- <ENTERPRISE_ORG_ID> --enterprise
   ```

5. **Run locally or deploy:**
   ```powershell
   npm.cmd run dev          # local Worker at http://localhost:8787/mcp
   npm.cmd run deploy       # deploy learn-mcp-step-07
   ```

6. **Optional — set/rotate `stockroom_connector` password & verify remote resources:**
   ```powershell
   $env:CONNECTOR_ROLE_PASSWORD="<16+-char-password>"
   npm.cmd run db:set-connector-password
   Remove-Item Env:CONNECTOR_ROLE_PASSWORD

   .\node_modules\.bin\wrangler.cmd d1 migrations apply learn-mcp-step-07-auth --remote
   .\node_modules\.bin\wrangler.cmd secret put BETTER_AUTH_SECRET
   .\node_modules\.bin\wrangler.cmd tail learn-mcp-step-07
   ```

---

## 4. How to Confirm Which Database Each Company Reached

1. **Live Worker Logs (`wrangler tail`):**
   Run `.\node_modules\.bin\wrangler.cmd tail learn-mcp-step-07` while testing in Claude or ChatGPT. Every Postgres tool/resource call logs a safe routing line:
   - Shared company: `[tenant-router] [org=<sharedOrgId> req=...] tier=shared binding=HYPERDRIVE`
   - Enterprise company: `[tenant-router] [org=<enterpriseOrgId> req=...] tier=enterprise binding=HYPERDRIVE_ENTERPRISE`
2. **Cloudflare Hyperdrive Metrics:**
   In Cloudflare Dashboard (**Storage & Databases → Hyperdrive**), compare metrics for:
   - `learn-mcp-step-07-shared` (`HYPERDRIVE`) — query counter increments only on shared-tier company calls, with Cache hit rate = 0%.
   - `learn-mcp-step-07-enterprise` (`HYPERDRIVE_ENTERPRISE`) — query counter increments only on enterprise-tier company calls, with Cache hit rate = 0%.
3. **Neon Branch & Database Inspection:**
   Verify in Neon Console (`step-07` branch) that the enterprise company's newly created orders and `company_settings` rows appear only in `stockroom_enterprise` and **0 rows** for that `org_id` exist in `neondb`.

---

## 5. Client Screenshots

- `claude.png`: _[Save screenshot showing two users in different companies seeing only their own data + cross-company order/settings request refused in Claude]_
- `chatgpt.png`: _[Save screenshot showing two users in different companies seeing only their own data + cross-company order/settings request refused in ChatGPT]_

---

## 6. Practice Questions

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 D, 7 C, 8 A, 9 B, 10 C, 11 D (Wrong), 12 B, 13 D, 14 A, 15 D

Score: 14/15

---

## 7. Reflection
- What I learned: I learned about multi tenancy protocols, frameworks, and how to implement it correctly in one shared db and separate db.
- What was hard and how I got past it: Figuring out how to implement tools for both shared and separate db tenants was difficult, but I overcome with it, by resolving it in tenant module.
- What I will learn next on my own: I will learn how to improve the user experience for these operations of tenants.
