Live MCP URL: `https://learn-mcp-step-09.imperial-king.workers.dev/mcp`

# Step 09 Notes: Generative UI with MCP Apps

## 1. Architecture & Key Concepts

Step 09 adds interactive React widgets to Stockroom's remote MCP server using **only** standard MCP Apps APIs (`@modelcontextprotocol/ext-apps` and `@modelcontextprotocol/ext-apps/server`), with zero Claude-specific or ChatGPT-specific APIs (no `window.openai`).

```mermaid
flowchart LR
    Host["Claude / ChatGPT Host"] -->|"1. tools/call (Bearer JWT)"| Worker["Cloudflare Worker (learn-mcp-step-09)"]
    Worker -->|"2. Verify JWT + D1 role + tenants tier"| D1["Cloudflare D1 (learn-mcp-step-09-auth)"]
    Worker -->|"3. forTenant(ctx, fn) + FORCED RLS"| Neon["Neon Postgres (shared / enterprise via Hyperdrive)"]
    Worker -->|"4. text fallback + structuredContent + _meta.ui.resourceUri"| Host
    Host -->|"5. resources/read (ui://stockroom/*.html)"| Worker
    Worker -->|"6. Self-contained HTML/JS/CSS (text/html;profile=mcp-app)"| Host
    Host -->|"7. Mount sandboxed iframe + ontoolresult"| Iframe["React Widget (OrdersTable / SalesChart / OrderForm)"]
    Iframe -->|"8. app.callServerTool(list_orders / get_order / get_sales_summary / create_order)"| Host
```

### Three Ways to Make a Screen (Book Lesson 20.10)

1. **Fixed screens (Step 09 — built here):** The server ships three fixed, vetted React widgets (`OrdersTable`, `SalesChart`, `OrderForm`). The model selects the right screen through tool names and descriptions and fills it with live tenant-scoped data.
2. **Approved-parts composition (Step 19):** The model composes a dashboard at runtime from an approved component vocabulary.
3. **Open / model-written HTML screens (out of scope):** Letting the model author arbitrary HTML/JS at runtime is hard to keep safe against injection and CSP failures, so Stockroom keeps fixed or approved-part screens.

### Widget-to-Tool Mapping

| Widget | `ui://` Resource URI | Linked Tool | Two-Way Widget Callbacks (`app.callServerTool` / Host) |
| --- | --- | --- | --- |
| **OrdersTable** (`widgets/orders-table/`) | `ui://stockroom/orders-table.html` | `list_orders` | Filters & cursor pagination (`list_orders`), expandable line items (`get_order`), "+ New Order" (`sendMessage`), context sync (`updateModelContext`) |
| **SalesChart** (`widgets/sales-chart/`) | `ui://stockroom/sales-chart.html` | `get_sales_summary` | Switch grouping Month/Product/Customer & toggle cancelled (`get_sales_summary`), accessible Chart/Table toggle, drill-down (`sendMessage`), context sync (`updateModelContext`) |
| **OrderForm** (`widgets/order-form/`) | `ui://stockroom/order-form.html` | `open_order_form` | Preloads company's customers & catalog prices (read-only), submits new order atomically via `create_order` through the host, confirmation view + "View in orders list" (`sendMessage`) |

### Build Pipeline, Security & Portability

- **Single-file React bundle (`scripts/build-widgets.ts`):** Uses `esbuild` to bundle React 19, `@modelcontextprotocol/ext-apps`, widget TSX, and `widgets/shared/theme.css` into self-contained HTML files in `dist/widgets/*.html` (zero CDN links, zero external fonts) and generates `dist/widgets/bundles.ts` so Cloudflare Workers can import the HTML strings without runtime filesystem access.
- **Strict sandbox CSP:** Every `ui://` resource declares empty `connectDomains: []`, `resourceDomains: []`, and `baseUriDomains: []` under `_meta.ui.csp`.
- **Host theming & accessibility (`widgets/shared/theme.css` + `useStockroomApp.ts`):** Applies `applyDocumentTheme`, `applyHostStyleVariables`, `applyHostFonts`, `safeAreaInsets`, and `autoResize: true`. Uses transparent backgrounds, light/dark fallback variables, semantic HTML tables/forms, keyboard focus rings, and text labels alongside every status color dot.
- **Untrusted text & tenant isolation:** All customer names, cities, product names, and IDs render via React text nodes (never `innerHTML` or `dangerouslySetInnerHTML`). Widgets hold no tokens; every `app.callServerTool` call runs through the host as the signed-in user and re-verifies JWT, live D1 membership/role, tenant router, and Postgres FORCED RLS.
- **Payload budgeting (`src/widgets/payload.ts`):** Caps structured payloads at 130 KB (safely below Claude's ~150 KB cap) with explicit `{ truncated, omittedCount }` metadata if trimmed, while every tool also returns a full readable text answer in `content[0].text` for text-only clients (lesson 20.9).

---

## 2. How to Run

Run all commands from inside `step-09-generative-ui-mcp-apps/` (Windows PowerShell with `.cmd` shims):

```powershell
Set-Location d:\learn-mcp\step-09-generative-ui-mcp-apps
npm.cmd install
Copy-Item .dev.vars.example .dev.vars
Copy-Item .env.example .env
```

1. **Create Step 09 cloud resources (separate from Step 08 so earlier steps stay live):**
   - **Neon:** Branch `step-09` from `step-08` in Neon Console (both `neondb` and `stockroom_enterprise` carry over with all 9 migrations and embeddings intact).
   - **Cloudflare D1, KV, and Hyperdrive:**
     > If your Cloudflare free plan is near the 10-D1 database limit, check `docs/costs-and-cleanup.md` before creating another D1 database.
     ```powershell
     .\node_modules\.bin\wrangler.cmd d1 create learn-mcp-step-09-auth
     .\node_modules\.bin\wrangler.cmd kv namespace create learn-mcp-step-09-settings
     .\node_modules\.bin\wrangler.cmd hyperdrive create learn-mcp-step-09-shared --connection-string="<STEP_09_NEONDB_CONNECTOR_URL>" --caching-disabled=true
     .\node_modules\.bin\wrangler.cmd hyperdrive create learn-mcp-step-09-enterprise --connection-string="<STEP_09_ENTERPRISE_CONNECTOR_URL>" --caching-disabled=true
     ```
     Paste the four returned IDs into `wrangler.jsonc`.
   - **Apply D1 migrations and set the Worker secret:**
     ```powershell
     .\node_modules\.bin\wrangler.cmd d1 migrations apply learn-mcp-step-09-auth --remote
     .\node_modules\.bin\wrangler.cmd secret put BETTER_AUTH_SECRET
     ```

2. **Configure local git-ignored files (`.dev.vars` and `.env`):**
   - Generate a fresh `BETTER_AUTH_SECRET`:
     ```powershell
     node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
     ```
   - Update `.dev.vars` with `BETTER_AUTH_SECRET`, `DATABASE_URL` (`neondb` on `step-09`), `ENTERPRISE_DATABASE_URL` (`stockroom_enterprise` on `step-09`), `TEST_DATABASE_URL` (local Postgres with `pgvector`), `CLOUDFLARE_ACCOUNT_ID`, and `WORKERS_AI_API_TOKEN`.
   - Update `.env` with `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` and `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE` pointing to the `step-09` Neon branch as `stockroom_connector`.

3. **Build widgets, typecheck (Worker + React widgets), and run automated tests:**
   ```powershell
   npm.cmd run build:widgets
   npm.cmd run typecheck
   npm.cmd test
   ```

4. **Preview widgets standalone in a browser before deploying (book Field Guide F1):**
   ```powershell
   npm.cmd run dev
   ```
   Open each URL in your browser and inspect states (`populated`, `empty`, `error`, `xss`) and themes (`light`, `dark`):
   - `http://localhost:8787/widget-preview/orders-table?theme=light&state=populated`
   - `http://localhost:8787/widget-preview/orders-table?theme=dark&state=xss` (verify `<img src=x onerror=...>` renders as harmless text)
   - `http://localhost:8787/widget-preview/orders-table?theme=light&state=empty`
   - `http://localhost:8787/widget-preview/sales-chart?theme=dark&state=populated`
   - `http://localhost:8787/widget-preview/order-form?theme=light&state=populated`
   - `http://localhost:8787/widget-preview/order-form?theme=light&state=error`

5. **Deploy to Cloudflare Workers (automatically rebuilds widgets first):**
   ```powershell
   npm.cmd run deploy
   ```
   After first OAuth sign-in on Step 09, seed/embed your Step 09 company org IDs on the `step-09` Neon branch if they are newly created D1 organizations:
   ```powershell
   npm.cmd run db:seed -- <COMPANY_A_ORG_ID>
   npm.cmd run db:seed -- <COMPANY_B_ORG_ID> --enterprise
   ```

---

## 3. Model-Choice Test Prompts (Prompt 6)

Try each of these in a fresh chat in Claude and ChatGPT to verify the model picks a different widget for each intent:

1. **OrdersTable (`list_orders` -> `ui://stockroom/orders-table.html`):**
   - *"Show me our recent orders so I can browse and filter them."*
   - *"List our pending orders from this year."*
2. **SalesChart (`get_sales_summary` -> `ui://stockroom/sales-chart.html`):**
   - *"Show me a monthly sales revenue chart."*
   - *"Chart our top products by revenue."*
3. **OrderForm (`open_order_form` -> `ui://stockroom/order-form.html` -> `create_order`):**
   - *"I want to place a new order for a customer."*
   - *"Open the order entry form so I can add items and submit an order."*

---

## 4. Cross-Client Portability Test Checklist (Prompt 7)

Test your deployed `https://learn-mcp-step-09.imperial-king.workers.dev/mcp` connector in **claude.ai**, **Claude Desktop**, and **ChatGPT (Plugins / custom MCP server)**:

| Check | claude.ai | Claude Desktop | ChatGPT | Notes / Client Differences |
| --- | --- | --- | --- | --- |
| `OrdersTable` renders from "Show me our recent orders" | ✅ | ✅ | ✅ | Both are rendered exactly same. But ChatGPT for some gave full table again with its own UI. |
| `OrdersTable` status filter & Next/Previous pagination call `list_orders` | ✅ | ✅ | ✅ | Pagination worked fine on both clients. |
| `OrdersTable` "View (N)" expands line items via `get_order` | ✅ | ✅ | ✅ | No difference. |
| `SalesChart` renders from "Show me a monthly sales revenue chart" | ✅ | ✅ | ✅ | Both shows same chart without difference. But GPT still has that issue to present its own overview table. I think we can avoid this by adding an instruction in tool description not to use its own UI for the same widget, But I am not sure so I will leave it for now. |
| `SalesChart` Month/Product/Customer tabs & Table view toggle work | ✅ | ✅ | ✅ | No Difference. |
| `OrderForm` opens from "I want to place a new order" with company catalog | ✅ | ✅ | ✅ | No Difference. |
| `OrderForm` submits via `create_order` and displays server-priced total | ✅ | ✅ | ✅ | No Difference. |
| Light and Dark mode switching adapts colors with no white box glare | ✅ | ✅ | ✅ | No Difference. |
| Error state displays clearly without losing form fields (e.g. duplicate product validation or invalid date) | ✅ | ✅ | ✅ | No Difference. |
| Tenant isolation: Company A and Company B widgets show only their own records | ✅ | ✅ | ✅ | No Difference. |

---

## 5. Practice Questions

Practice: 1 B (Wrong), 2 B, 3 C, 4 D, 5 C (Wrong), 6 B, 7 D, 8 C, 9 B, 10 C, 11 A (Wrong), 12 A, 13 B (Wrong), 14 C, 15 B (Wrong)

Score: 10/15
---

## 6. Reflection

- **What I learned:** I learned about MCP Apps, and how to provide interactive UI in chat of client for users.
- **What was hard and how I got past it:** figuring out how to bundle fully functional react and how to use MCP specific functions like user theme was not easy at first but got past it by reading agent factory book. 
- **What I will learn next on my own:** I will learn how to add animations in these widgets for better User Experience. 
