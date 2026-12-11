# How Auth Works in Step 04 (`Auth-Flow.md`)

This guide explains, in plain English, what happens from the moment Claude or ChatGPT connects to your server until a tool runs and returns your notes.

---

## The Big Picture (in 30 seconds)

Think of your server like an office building with a front desk and private lockers:

1. **No badge? Go to the front desk.** When Claude or ChatGPT calls `/mcp` without a pass (an **access token**), the server says `401` and hands it a map showing where the sign-in desk is.
2. **Sign in & pick a company.** You prove who you are (with email + password, or with your company's SSO login like Okta / Entra), pick which company you are working for, and click **Allow**.
3. **Get a pass made only for this building.** Better Auth hands Claude or ChatGPT a signed pass stamped with **your user ID**, **your chosen company**, and **this server's exact URL** (so a pass made for another server never works here).
4. **Every visit is checked fresh.** On **every single `/mcp` call**, the server checks the pass signature and expiry, then checks the **D1 database** to confirm you are *still* in that company and to read your *current* role (`member` or `admin`).
5. **Private lockers.** Every note in Workers KV is saved under `org:<companyId>:user:<userId>:note:<noteId>`, using only the IDs from your verified pass — never from anything the AI model typed.

---

## Full Flow Chart

```mermaid
flowchart TD
    A["AI App (Claude / ChatGPT) calls POST /mcp"] --> B{"Is Origin allowed?"}
    B -- "No (unknown website)" --> B1["Return 403 Origin not allowed"]
    B -- "OPTIONS preflight" --> B2["Return 204 with allowed headers"]
    B -- "Yes" --> C{"Valid Bearer pass<br/>for THIS /mcp URL?"}

    C -- "Missing / Expired / Wrong server" --> D["Return 401 + WWW-Authenticate<br/>pointing to discovery URL"]
    D --> E["AI App reads<br/>/.well-known/oauth-protected-resource/mcp<br/>and /.well-known/oauth-authorization-server/api/auth"]
    E --> F["Browser opens /login"]

    F --> G{"How does the user sign in?"}
    G -- "Email + Password" --> H1["POST /api/auth/sign-in/email<br/>or /sign-up/email"]
    H1 --> H2["First sign-up auto-creates:<br/>Personal Company + admin role"]
    G -- "Company SSO (Okta / Entra)" --> S1["POST /api/auth/sign-in/sso"]
    S1 --> S2["Company IdP verifies user + MFA"]
    S2 --> S3["Callback creates local session +<br/>adds user to company as member"]

    H2 --> I["/select-company<br/>(auto-continues if only 1 company)"]
    S3 --> I
    I --> J["/consent<br/>User clicks Allow"]
    J --> K["Better Auth mints signed pass<br/>with sub (user), org_id (company),<br/>and aud (this /mcp URL)"]
    K --> A

    C -- "Valid pass" --> L["resolveTenant: Look up (org_id, sub)<br/>in D1 member table on EVERY call"]
    L --> M{"Still a member?"}
    M -- "No (removed)" --> M1["Return clean 403 JSON<br/>(never 500)"]
    M -- "Yes" --> N["Attach TenantContext<br/>(userId, orgId, current role)<br/>to authInfo.extra"]
    N --> O["handleMcp -> buildServer(authInfo)"]
    O --> P{"Which tool was called?"}
    P -- "Notes tools / resources" --> Q["Read/write Workers KV under<br/>org:orgId:user:userId:note:id"]
    P -- "list_company_members" --> R{"current role === admin?"}
    R -- "No (member)" --> R1["Return tool error (isError: true)<br/>403 Forbidden: Admin role required"]
    R -- "Yes (admin)" --> R2["Query D1 member table for orgId<br/>and return member list"]
```

---

## Step-by-Step Walkthrough of Each Journey

### Journey 1: First-time Sign-In (Email & Password)

1. **Blocked at the door (`401`):** Claude or ChatGPT tries `/mcp` with no token. `createProtectedMcpHandler` rejects it with `401` and adds a `WWW-Authenticate` header telling the client to read `/.well-known/oauth-protected-resource/mcp`.
2. **Finding the sign-in desk (Discovery):** The AI app reads that metadata, learns our sign-in server lives at `/api/auth`, identifies itself (using a Client ID Metadata Document or fallback registration), and opens `/login` in your browser.
3. **Signing up / Signing in:** You submit your email and password on `/login`. Instead of echoing your password back into HTML, `loginPage` sends it server-side to Better Auth, which hashes/verifies it using Web Crypto PBKDF2 (fast and safe on Cloudflare's Free plan).
   - If you are signing up for the first time, the `user.create.after` hook automatically creates a personal company for you and makes you its `admin`.
   - When your session is created, `session.create.after` sets that company as your session's active company.
4. **Picking a company (`/select-company`):**
   - If you belong to **one** company, `selectCompanyPage` picks it automatically and continues.
   - If you belong to **more than one**, you choose which company to connect, and your session's `activeOrganizationId` is updated in D1.
5. **Approving access (`/consent`):** You click **Allow**. `consentPage` checks that the hidden form value matches the URL (stopping cross-site request tricks) and forwards your approval to Better Auth.
6. **Issuing the pass:** Better Auth generates a signed access token carrying:
   - `sub` — your user ID
   - `org_id` — the company you picked (stamped by `customAccessTokenClaims`)
   - `aud` — this exact `/mcp` URL

### Journey 2: Signing In with a Company Account (SSO)

1. A company **admin** registers their company's login service (Okta, Microsoft Entra ID, etc., using OIDC or SAML 2.0) at `POST /api/auth/sso/register` linked to their company (`organizationId`). Plain `member` accounts are blocked with `403`.
2. When a staff member connects from Claude or ChatGPT and lands on `/login`, they enter their work email in **Sign in with your company (SSO)**.
3. `loginPage` asks Better Auth for the company's login URL and redirects the browser to the company's identity provider (where corporate password + MFA happen).
4. When the company confirms who they are, Better Auth creates a local session and adds them to that company with `defaultRole: "member"` (never `admin` or `owner`).
5. From there, the flow rejoins `/select-company` → `/consent` → Better Auth mints **our own** `/mcp` pass. The company IdP's token is **never** forwarded to `/mcp`.

### Journey 3: What Happens on Every `/mcp` Request

```mermaid
flowchart LR
    Req["Incoming Request<br/>Authorization: Bearer <pass>"] --> Origin["src/index.ts<br/>Check Origin allowlist"]
    Origin --> Verify["requireMcpAuth<br/>Check signature, issuer,<br/>audience (/mcp), expiry"]
    Verify --> Tenant["resolveTenant<br/>Query D1 member table<br/>for (org_id, sub)"]
    Tenant --> Server["handleMcp -> buildServer<br/>Pass (userId, orgId, role)<br/>into tool & resource closures"]
    Server --> Store["KV / D1<br/>Scoped strictly to<br/>orgId + userId"]
```

Why does it check D1 on **every** request instead of trusting a role inside the token?
- Because tokens can stay valid for minutes or an hour. If an admin demotes someone to `member` or removes them from the company, the **very next request** sees the change in D1:
  - **Demoted to `member`:** `list_company_members` immediately returns `403 Forbidden: Admin role required` (as a clean tool error).
  - **Removed from company:** `resolveTenant` immediately blocks `/mcp` with HTTP `403` (before any tool runs).

### Journey 4: Inviting a Teammate

1. An `admin` opens `/invite` in a browser (signed in with a session cookie), enters a colleague's email and role (`member` or `admin`), and gets a shareable `/accept-invitation?code=...` link.
2. The colleague opens the link, signs in (or signs up) with **that exact invited email**, and clicks **Accept**. (`acceptInvitationPage` returns `403` if a different email tries to claim the invite.)
3. They are added to the company's `member` table in D1 and can now select that company when connecting Claude or ChatGPT.

---

## Function Reference (What Every File & Function Does)

### 1. Request Router — `src/index.ts`

| Function | What it does |
| --- | --- |
| `default.fetch(request, env, ctx)` | The front door of the Worker. Sends requests in strict order: (1) `OPTIONS` browser preflight first (no login needed), (2) `/.well-known/*` and `/api/auth/*` to Better Auth, (3) `/mcp` through origin check + token check + MCP handler, (4) HTML auth pages (`/login`, `/consent`, `/select-company`, `/invite`, `/accept-invitation`, `/`), else `404`. Wraps every response with CORS and security headers. |

### 2. CORS & Security Headers — `src/auth/cors.ts`

| Function | What it does |
| --- | --- |
| `allowedOrigins(env)` | Lists allowed browser sites: `https://claude.ai`, `https://chatgpt.com`, and this Worker's own origin. |
| `isAllowedOrigin(origin, env)` | Returns `true` if there is no browser `Origin` (native apps like Claude Desktop), or if `origin` is in `allowedOrigins` or is `http://localhost:<port>` / `http://127.0.0.1:<port>` (MCP Inspector). |
| `resolveAllowOrigin(origin, env)` | Echoes back the exact allowed browser `origin`, or `null` if none/disallowed. Never returns wildcard `*`. |
| `corsPreflight(request, env)` | Answers `OPTIONS` preflight checks with `204` for allowed origins (or `403` for disallowed sites) and exposes `WWW-Authenticate` so browser tools can see sign-in challenges. |
| `addCorsAndSecurityHeaders(response, origin, env)` | Adds CORS headers (when an allowed browser `Origin` is present) and safety headers (`X-Frame-Options: DENY`, `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`) to **every** response. |

### 3. Auth Configuration & Protection — `src/auth/options.ts`, `src/auth/index.ts`, `src/auth/cimd.ts`, `src/auth/cli.ts`

| File & Function | What it does |
| --- | --- |
| `options.ts` → `resourceUrl(baseURL)` | Builds the canonical `/mcp` URL that tokens must be stamped for (e.g. `https://learn-mcp-step-04.imperial-king.workers.dev/mcp`). |
| `options.ts` → `constantTimeEqual(a, b)` | Compares password hashes byte-by-byte in constant time so attackers cannot guess hashes by measuring response timing. |
| `options.ts` → `authOptions(input)` | Central Better Auth setup shared by both the Worker and CLI. Configures Web Crypto PBKDF2 password hashing, disables `/token` (so session JWTs can never be replayed on `/mcp`), sets up `databaseHooks` (`user.create.after` creates personal company + admin row; `session.create.after` sets default active company), and enables the 5 plugins: `jwt()`, `mcp()`, `cimd()`, `organization()`, and `sso()`. |
| `index.ts` → `createAuth(env)` | Creates (and caches per D1 binding via `WeakMap`) the Better Auth instance for the current request's `env`. |
| `index.ts` → `createProtectedMcpHandler(env)` | Wraps `/mcp` with `requireMcpAuth`. Verifies the Bearer token against D1's signing keys (checking signature, issuer, audience, expiry), copies `sub` and `org_id` into `authInfo.extra`, calls `resolveTenant` to verify live D1 membership, turns `TenantError` into a clean `403`/`401` JSON response, and forwards verified requests to `handleMcp`. |
| `cimd.ts` → `fetchClientMetadataResource(input, init, fetchImpl)` | Safely downloads an AI client's metadata JSON (such as ChatGPT's client file). Blocks non-HTTPS, credentials in URLs, localhost, literal IPv4/IPv6 and cloud metadata IPs (`169.254.169.254`), `.local`/`.internal`, >100 KB bodies, and all HTTP redirects (`301/302/303/307/308`), while allowing `304 Not Modified` (with `If-None-Match` forwarded) for cache checks. |
| `cli.ts` | Standalone Better Auth instance backed by in-memory SQLite, used only by `npx auth generate` to produce D1 SQL migrations. Never imported by the Worker. |

### 4. Per-Request Tenant & Role Checks — `src/auth/tenant.ts`

| Function | What it does |
| --- | --- |
| `resolveTenant(auth, authInfo)` | Reads `userId` (`sub`) and `orgId` (`org_id`) strictly from the verified token claims, then queries D1's `member` table for `(organizationId, userId)` on **every request**. Throws `TenantError(403)` if the row is missing (removed user) and returns `{ userId, orgId, role }` with the user's **current** role from D1. |
| `requireAdmin(ctx)` | Checks `ctx.role === "admin"`; throws `TenantError("Admin role required", 403)` otherwise. Called inside `list_company_members` on every call. |
| `kvPrefix(ctx)` / `noteKey(ctx, id)` | Builds `org:<orgId>:user:<userId>:` and `org:<orgId>:user:<userId>:note:<id>` so every KV lookup stays inside one user's private space. |

### 5. MCP Server, Tools, Resources & KV Store — `src/mcp.ts`, `src/server.ts`, `src/notes/*`

| File & Function | What it does |
| --- | --- |
| `mcp.ts` → `handleMcp(request, authInfo)` | Forwards an already-verified request + `authInfo` into the single module-level `createMcpHandler` singleton (which also wires up `setNotifier` for list-changed hints). |
| `server.ts` → `buildServer(authInfo)` | Runs once per HTTP request. Pulls `tenant` from `authInfo.extra.tenant`, creates a fresh `McpServer`, and registers all tools, resources, and prompts closed over that `tenant`. |
| `notes/tools.ts` → `registerNotesTools(server, tenant)` | Registers `list_notes`, `get_note`, `create_note`, `delete_note`, and admin-only `list_company_members`. Every tool uses the verified `tenant` (never tool arguments). `list_company_members` runs `requireAdmin(tenant)` and returns a `403 Forbidden` tool error for members, or lists the company's members from D1 for admins. |
| `notes/resources.ts` → `registerNotesResources(server, tenant)` | Publishes each user's notes as `note://<id>` resources, scoped to `tenant`. Another user's note ID returns "not found" without leaking whether it exists. |
| `notes/store.ts` → `listNotes`, `getNote`, `putNote`, `deleteNote` | Reads and writes Workers KV (`env.NOTES`) strictly under `org:<orgId>:user:<userId>:note:<id>`. |
| `notes/model.ts` → `noteKey`, `noteUri` | Single source of truth for internal KV keys (`org:...:user:...:note:...`) vs public resource URIs (`note://...`). |

### 6. Browser Auth Pages — `src/auth/pages/*`

| File & Function | What it does |
| --- | --- |
| `pages/index.ts` → `handlePages(request, env)` | Routes `/login`, `/consent`, `/select-company`, `/invite`, `/accept-invitation`, and `/` (short status page); returns `404` for anything else. |
| `pages/login.ts` → `loginPage(request, env)` | Renders **Sign In / Sign Up** and **Sign in with your company (SSO)**. On POST, sends email/password or SSO lookup to Better Auth server-side (never echoes passwords in HTML), validates SSO redirect URLs, forwards `Set-Cookie` headers, and redirects to `/select-company` or the company IdP. |
| `pages/select-company.ts` → `selectCompanyPage(request, env)` | Loads the signed-in user's companies from D1. Auto-selects if they have 1 company, or shows a picker if they have multiple. Verifies membership, updates `session.activeOrganizationId` in D1, and auto-submits `/api/auth/oauth2/continue` to resume OAuth. |
| `pages/consent.ts` → `consentPage(request, env)` | Shows which AI app is asking to connect. On POST, verifies the URL and form `oauth_query` match (CSRF check), posts the Allow/Deny choice server-side to `/api/auth/oauth2/consent` with the user's cookie, and redirects back to the AI app. |
| `pages/invite.ts` → `invitePage(request, env)` | Session-protected page for company **admins** to invite a teammate (`member` or `admin`) and generate a `/accept-invitation?code=...` link. Blocks non-admins with `403`. |
| `pages/accept-invitation.ts` → `acceptInvitationPage(request, env)` | Lets the invited user accept or decline a pending invite. Confirms the signed-in user's email matches the invited email (`403` otherwise), adds them to D1's `member` table, sets their active company, and marks the invite accepted. |
