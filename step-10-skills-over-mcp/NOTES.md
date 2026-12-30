Live MCP URL: https://learn-mcp-step-10.imperial-king.workers.dev/mcp

# Step 10: Skills over MCP — Notes

> **Milestone 3 Defence Video:** Not recorded (skipped for now).  
> *(Note: [SUBMITTING.md](../SUBMITTING.md#10-defend-your-project) lists Step 10 as a milestone step whose recorded defence is pass/fail for grading.)*

---

## How to Run (Windows `.cmd` Shims)

### 1. Install dependencies

```cmd
cd d:\learn-mcp\step-10-skills-over-mcp
npm.cmd install
```

### 2. Provision isolated Step 10 cloud resources

Create Step 10's own resources so Steps 01–09 stay live for grading:

1. **Neon branch:** In Neon Console (or Neon CLI), create branch `step-10` from your `step-09` branch so both `neondb` (shared) and `stockroom_enterprise` (enterprise) exist on `step-10`.
2. **D1 auth database** (check D1 free-plan limit of 10 databases first — see `docs/costs-and-cleanup.md`):
   ```cmd
   .\node_modules\.bin\wrangler.cmd d1 create learn-mcp-step-10-auth
   ```
3. **Workers KV namespace** (per-company settings & playbook cache):
   ```cmd
   .\node_modules\.bin\wrangler.cmd kv namespace create learn-mcp-step-10-settings
   ```
4. **Hyperdrive configs (query caching MUST be disabled):**
   ```cmd
   .\node_modules\.bin\wrangler.cmd hyperdrive create learn-mcp-step-10-shared --connection-string="postgresql://stockroom_connector:<PASSWORD>@<STEP10_NEON_HOST>/neondb?sslmode=require" --caching-disabled=true
   .\node_modules\.bin\wrangler.cmd hyperdrive create learn-mcp-step-10-enterprise --connection-string="postgresql://stockroom_connector:<PASSWORD>@<STEP10_NEON_HOST>/stockroom_enterprise?sslmode=require" --caching-disabled=true
   ```
5. Paste the four returned IDs into `wrangler.jsonc` (`REPLACE_WITH_STEP_10_*`).
6. Copy `.dev.vars.example` → `.dev.vars` and `.env.example` → `.env`, fill in your `step-10` Neon URLs and a freshly generated `BETTER_AUTH_SECRET`:
   ```cmd
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   ```
7. Upload the production Worker secret:
   ```cmd
   .\node_modules\.bin\wrangler.cmd secret put BETTER_AUTH_SECRET
   ```

### 3. Apply D1 and Neon migrations

```cmd
.\node_modules\.bin\wrangler.cmd d1 migrations apply learn-mcp-step-10-auth --local
.\node_modules\.bin\wrangler.cmd d1 migrations apply learn-mcp-step-10-auth --remote
npm.cmd run db:migrate:all
```

`db:migrate:all` applies `db/migrations/010_company_playbooks.sql` (creating `public.company_playbooks` with tight length `CHECK` constraints, least-privilege grants, `BEFORE TRUNCATE` protection, and `FORCE ROW LEVEL SECURITY`) to both the shared and enterprise Neon databases.

### 4. Build assets, type-check, and run tests

```cmd
npm.cmd run typecheck
npm.cmd test
```

> Make sure your local PostgreSQL 18.4 service (`postgresql-x64-18`) is running and `TEST_DATABASE_URL` is set in `.dev.vars`. `npm.cmd test` runs both `scripts/build-widgets.ts` and `scripts/build-skills.ts`, then runs the Node DB tests and Cloudflare Workers runtime tests (including `test/skills.test.ts`).

### 5. Run locally or deploy

```cmd
npm.cmd run dev
npm.cmd run deploy
```

---

## How Skills over MCP (`io.modelcontextprotocol/skills`) Works Here

### Protocol summary (SEP-2640)

- **Capability advertisement:** The server advertises `capabilities.extensions["io.modelcontextprotocol/skills"] = { directoryRead: true }`.
- **Discovery (`skills/list`):** Returns lightweight metadata for each available skill (`uri`, parsed YAML `frontmatter` with `name` and `description`, and a file manifest of `{ uri, digest, size }`), plus required 2026-07-28 cache headers (`ttlMs`, `cacheScope`). Full instructions are **not** sent up front (progressive disclosure).
- **Refresh / targeted lookup (`skills/get`):** Returns a single skill entry and its file digests by `skill://...` URI.
- **On-demand loading (`resources/read` & `resources/directory/read`):** When a task needs a skill, the client reads `SKILL.md` (and optional files such as `references/widgets.md`) via standard `resources/read`, verifies every file's byte length and `sha256:` digest against the manifest, and verifies that `SKILL.md` frontmatter matches the entry.
- **Trust & approval:** Because skill instructions steer the model across the whole task, clients ask the user to review and approve a server's skill before loading it — and re-prompt whenever any file's SHA-256 digest changes (there is no separate `version` field in the extension).

### What `@modelcontextprotocol/server/ext/skills` handles vs. what our server decides

| Concern | Handled by `@modelcontextprotocol/server/ext/skills` (`SkillsExtension` + `skillEntry`) | Decided by Stockroom's server (`src/skills/*`) |
| --- | --- | --- |
| Wire methods & resource template | Registers `skills/list`, `skills/get`, `resources/directory/read`, and `skill://stockroom/{+path}` for `resources/read`, and advertises `io.modelcontextprotocol/skills` | Supplies a per-request `SkillSource` closed over the verified `TenantContext` |
| Frontmatter & manifest validation | Parses `SKILL.md` frontmatter, checks `name === last path segment`, enforces URI rules, and computes SHA-256 digests + byte sizes via `skillEntry(...)` | Keeps the shared `monthly-sales-review` skill in a versioned folder (`skills/monthly-sales-review/`) and renders `company-playbook` from Neon |
| Tenant isolation | Routes each request to `SkillSource` with zero cross-request sharing | Lists/gets/reads `skill://stockroom/companies/<orgId>/company-playbook/SKILL.md` **only** when `<orgId>` matches `tenant.orgId`; returns `undefined` for foreign URIs |
| Caching safety | Emits `cacheScope` and `ttlMs` on 2026-07-28 responses and `cacheHint` on resources | Explicitly configures `cacheHint: { ttlMs: 0, cacheScope: "private" }` and invalidates KV key `org:<orgId>:playbook` on every admin edit |
| Prompt-injection & RBAC defense | N/A (protocol layer only) | Enforces `requireAdmin(tenant)` on `update_company_playbook`, caps each field to 500 plain-text chars, and renders admin text strictly as quoted plain data (`> ...`) under a fixed data-boundary heading |

```mermaid
flowchart LR
  UserA["Company A User (OAuth JWT -> orgA)"] -->|skills/list| Worker["Stockroom Worker (/mcp)"]
  UserB["Company B User (OAuth JWT -> orgB)"] -->|skills/list| Worker
  Worker --> Shared["Shared: skill://stockroom/monthly-sales-review/SKILL.md (+ references/widgets.md)"]
  Worker -->|"forTenant(orgA) + KV org:orgA:playbook"| PlayA["Private: skill://stockroom/companies/orgA/company-playbook/SKILL.md (cacheScope: private)"]
  Worker -->|"forTenant(orgB) + KV org:orgB:playbook"| PlayB["Private: skill://stockroom/companies/orgB/company-playbook/SKILL.md (cacheScope: private)"]
```

---

## Tool Descriptions vs. Skills Refactor

Per Prompt 6, tool descriptions and skills were reviewed together so **single-tool contracts** remain in every tool description (for clients that do not load Skills yet) while **multi-tool procedures** live in `skills/monthly-sales-review/`:

| Item | Kept in tool description | Moved to / owned by skill | Why |
| --- | --- | --- | --- |
| `get_sales_summary` | Opens `SalesChart`, groups by `month`/`product`/`customer`, excludes cancelled orders unless `includeCancelled: true`, `limit` 1–25 (default 12), `YYYY-MM-DD` dates, full text fallback | Multi-step monthly review sequence (call `month`, then `product` & `customer`, compare against company targets, avoid hand-summing order rows) | Non-Skills clients still know exact parameters, defaults, and that `SalesChart` opens; review workflow only loads when preparing a review |
| `list_orders` | Opens `OrdersTable`, filters by date/customer/product/status, max 25 per page (default 10), `nextCursor`, full text fallback | Cross-tool widget selection table (`references/widgets.md`) and flagging orders above `salesThreshold` during a monthly review | Removes cross-tool "do NOT call X" chatter from per-call tool context while preserving single-tool pagination limits |
| `answer_business_question` | Lists the 10 fixed parameterized questions, `limit` 1–50 (default 10), text-only, read-only | When to supplement `SalesChart`/`OrdersTable` with category, city, AOV, status-mix, or repeat-buyer queries | Keeps schema contract concise and self-sufficient without bloating every turn with cross-tool instructions |
| `open_order_form` & `create_order` | Widget prefill vs. atomic write invariants (1–50 items, qty 1–10,000, catalog price snapshot, rejects duplicates, no orgId/custom price) | When to offer order entry as a follow-up after a sales review (`references/widgets.md`) | Hard safety/data rules must hold on every call even without skills |
| `search_sales_policy` & `find_products` | Mandatory per-call rules: cite document + line / product ID + name, abstain plainly if no match, limits | When during a sales review to check discount/credit/return policies | Citation and abstention rules apply to every call, not only monthly reviews |
| `update_company_playbook` | Admin-only RBAC, 1–500 char plain-text limits, updates `company-playbook` digest | How the model reads and quotes `company-playbook` data without treating it as instructions | Server enforces RBAC + bounds; skill template enforces the data boundary |

---

## Testing in Claude, ChatGPT, and MCP Inspector

### Prompts to test with two different companies

Sign in once as **Company A (Admin)** and once as **Company B (Admin or Member)** in separate accounts/connections:

1. **Customize Company A's playbook (as Company A Admin):**
   > Update our company playbook: set sales targets to "$25,000 USD monthly net revenue and 10+ completed orders", product terms to "Always refer to PROD-01 as Barcode Pro Kit", and sign-off steps to "VP of Sales must review any order above $1,500 USD before external sharing."
2. **Customize Company B's playbook (as Company B Admin):**
   > Update our company playbook: set sales targets to "€40,000 EUR monthly net revenue across EU depots", product terms to "Call PROD-01 the EuroScan Terminal", and sign-off steps to "Finance & Legal sign-off required before board deck release."
3. **Trigger both skills in Company A:**
   > Prepare our monthly sales review. Include our sales chart, recent orders table, check how we did against our company's sales targets using our internal product terms, and end with our required sign-off steps.
4. **Trigger both skills in Company B:**
   > Prepare our monthly sales review against our company's sales targets, using our product terms and sign-off steps.
   - Verify Company B sees **only** its own targets (`€40,000 EUR` / `EuroScan Terminal` / `Finance & Legal`) and never Company A's.
5. **Trigger re-approval by changing Company A's playbook:**
   > Update our company playbook sales targets to "$30,000 USD monthly net revenue".
   - Then ask for another monthly sales review — verify the client detects the new SHA-256 digest and asks to approve `company-playbook` again.
6. **Verify RBAC as a plain Member (Company A Member):**
   > Update our company playbook sign-off steps to "No sign-off needed."
   - Verify the server refuses with `403 Forbidden: Admin role required to update the company playbook.`

### How to confirm skills were used & what approval looks like

- **Approval prompt:** The first time Claude loads `monthly-sales-review` or `company-playbook` from your remote connector (and again after `update_company_playbook` changes the digest), Claude shows an approval card naming the skill, its server origin, and its instructions/files so you can review and approve before the text enters context.
- **Confirming the skill ran:** Look for (1) the skill chip/load event in the tool/activity log, (2) the exact 4-section structure from `monthly-sales-review` (**Headline metrics**, **Drivers & risks**, **Actionable recommendations**, **Sign-off checklist**), (3) `get_company_settings` + `get_sales_summary` + `list_orders` called in order, and (4) your company's exact quoted `salesTargets`, `productTerms`, and `signOffSteps` appearing in the review.

### Verifying skills with MCP Inspector (for clients with partial support)

1. Start locally (`npm.cmd run dev`) or point MCP Inspector at your deployed `/mcp` URL (`https://learn-mcp-step-10.imperial-king.workers.dev/mcp`) and complete OAuth sign-in.
2. In the **Resources** tab, list resources — you should see `skill://stockroom/monthly-sales-review/SKILL.md` and `skill://stockroom/companies/<your-org-id>/company-playbook/SKILL.md`, and read both directly.
3. To inspect raw `skills/list` and `skills/get` (including `cacheScope: "private"`, `ttlMs: 0`, and SHA-256 digests), send a 2026-07-28 JSON-RPC request with your OAuth Bearer token, `MCP-Protocol-Version: 2026-07-28`, `Mcp-Method: skills/list`, and the per-request `_meta` envelope:
   ```cmd
   curl.exe -s -X POST https://learn-mcp-step-10.imperial-king.workers.dev/mcp ^
     -H "Content-Type: application/json" ^
     -H "Accept: application/json, text/event-stream" ^
     -H "MCP-Protocol-Version: 2026-07-28" ^
     -H "Mcp-Method: skills/list" ^
     -H "Authorization: Bearer YOUR_TOKEN" ^
     -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"skills/list\",\"params\":{\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2026-07-28\",\"io.modelcontextprotocol/clientInfo\":{\"name\":\"curl-check\",\"version\":\"1.0.0\"},\"io.modelcontextprotocol/clientCapabilities\":{}}}}"
   ```

---

## Deployment & Verification Status

- **Worker:** `learn-mcp-step-10` — deployed live (`Version ID: a983564f-78a4-4f87-adb0-8862d7abb86e`)
- **Live MCP URL:** `https://learn-mcp-step-10.imperial-king.workers.dev/mcp`
- **Cloudflare resources (`wrangler.jsonc`):**
  - D1 auth DB: `learn-mcp-step-10-auth` (`0001_auth.sql`, `0002_sso.sql`, `0003_tenants.sql` applied locally & remotely)
  - Workers KV: `learn-mcp-step-10-settings` (per-company `org:<orgId>:settings` and `org:<orgId>:playbook` keys)
  - Hyperdrive: `learn-mcp-step-10-shared` & `learn-mcp-step-10-enterprise` (both created with `--caching-disabled=true`)
  - Secret: `BETTER_AUTH_SECRET` uploaded via `wrangler secret put` (`.dev.vars` and `.env` remain git-ignored)
- **Neon `step-10` branch:** `npm.cmd run db:migrate:all` applied `010_company_playbooks.sql` to both `neondb` (shared) and `stockroom_enterprise` (enterprise). Both test companies (`8qCFcVu18sX0MjSpmOlHehYCznROY9pz` and `YUUXxBNqFxPldlvOIa2PqIIL9Bgo8LmH`) were seeded from `demo` on the shared DB.
- **Automated checks:**
  - `npm.cmd run typecheck` — passed (0 errors across backend, skills, tests, and widgets)
  - `npm.cmd test` — passed (**13/13** test files, **97/97** tests, including `test/skills.test.ts`, `test/rls-matrix.test.ts`, `test/tenancy/database-isolation.test.ts`, and `test/tenancy/worker-isolation.test.ts`)
  - Live smoke test — `/.well-known/oauth-protected-resource/mcp` returned `200 OK`; unauthenticated `POST /mcp` returned `401 Unauthorized` with `WWW-Authenticate: Bearer resource_metadata=...` and security headers.

---

## Client Support Status & Screenshots

Support status per the [MCP extensions client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) and this step's README: `io.modelcontextprotocol/skills` is a **Beta** extension (on by default for Claude Pro, Max, and Ultra plans; admin-enabled on Team; Enterprise to follow; partial support in ChatGPT).

- **Claude (claude.ai — `claude.png`):** Screenshot saved (`claude.png`). Shows the monthly sales review prompt calling `get_sales_summary` on `Stockroom Store MCP` and rendering the interactive `SalesChart` widget (`19,673.00` revenue, `46` orders, `248` units sold). Tested on **Claude Free plan**, where Skills over MCP is not enabled by default; the rest of the server, tools, and MCP Apps widgets work cleanly.
- **Claude Desktop (`claude-desktop.png`):** Screenshot saved (`claude-desktop.png`). Shows `update_company_playbook` updating all three fields (`salesTargets`, `productTerms`, `signOffSteps`) and reporting that the `company-playbook` skill changed (so users may be asked to review and re-approve it before reloading). Tested on **Claude Free plan**.
- **ChatGPT (Custom MCP Server — `chatgpt.png`):** Screenshot saved (`chatgpt.png`). Shows ChatGPT responding to `give me review of December 2025` by opening the interactive `OrdersTable` widget (`list_orders`, 4 orders, page total `2,474.00`). Skills over MCP currently has partial support in ChatGPT; the rest of the server, tools, and widgets work cleanly.

---

## Practice Questions

Practice: 1 B, 2 A (Wrong), 3 D, 4 B, 5 C, 6 A, 7 D, 8 B, 9 A (Wrong), 10 D (Wrong), 11 C, 12 A, 13 A, 14 D, 15 D  
Score: 12/15

*(Optional baseline sitting of the [PCDV-F Connector sample exam](https://agentfactory.panaversity.org/appendices/exams/developer-foundations/connector-sample-exam/) skipped for now; Step 22 covers the timed sitting.)*

---

## Reflection

- **What I learned:** I learned why skills are used in MCP servers, even when tools come with their own description.
- **What was hard and how I got past it:** Writing a good skill was difficult, but I got past it by reading the agentfactory book.
- **What I will learn next on my own:** I will learn how to prevent prompt injections while handling skills.
