# Step 04 — Adding Authorization with Better Auth and D1: my notes

### Live MCP URL: https://learn-mcp-step-04.imperial-king.workers.dev/mcp

> For a plain-English walkthrough and full flowchart of every route and function, see [Auth-Flow.md](./Auth-Flow.md).

## What changed from step 3

- **OAuth 2.1 authorization server (`src/auth/options.ts`, `src/auth/index.ts`):** Added Better Auth (`better-auth`, `@better-auth/mcp`, `@better-auth/cimd`, `jwt()`, `organization()`, and `@better-auth/sso`) backed by Cloudflare D1 (`learn-mcp-step-04-auth`).
- **Protected `/mcp` endpoint (`src/index.ts`, `src/auth/index.ts`):** `createProtectedMcpHandler` wraps `requireMcpAuth`. Missing or invalid Bearer tokens return `401 Unauthorized` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`, and Better Auth exposes RFC 9728 / OAuth 2.1 discovery endpoints under `/.well-known/*` and `/api/auth/*`.
- **Companies (tenants) and per-request roles (`src/auth/tenant.ts`):** On sign-up, a `user.create.after` hook creates a personal company with `role: "admin"`. On every `/mcp` call, `resolveTenant` reads `sub` and `org_id` from the verified token and queries D1's `member` table for the caller's live role (`member` or `admin`).
- **Per-user, per-company KV isolation (`src/notes/store.ts`, `src/notes/resources.ts`):** Every note key is now prefixed `org:<orgId>:user:<userId>:note:<noteId>` using the verified `TenantContext`. Notes tools and `note://<id>` resources only list and read keys under that caller's prefix.
- **Admin-only tool (`src/notes/tools.ts`):** Added `list_company_members`, which calls `requireAdmin(tenant)` on every invocation and returns a `403 Forbidden` tool error (`isError: true`) for `member` callers. Admins receive the formatted member list (`name`, `email`, `userId`, `role`, `status`) in both `content[0].text` and `structuredContent.members`.
- **Custom auth UI pages (`src/auth/pages/`):** Implemented `/login` (email sign-in, sign-up, and company SSO), `/select-company`, `/consent`, `/invite` (admin-only), and `/accept-invitation` (email-matched), preserving signed `oauth_query` parameters and safe relative `?redirect=` targets across login/signup redirects.
- **Security & transport hardening (`src/auth/cimd.ts`, `src/auth/cors.ts`):** Added SSRF protections and manual redirect rejection (`301/302/303/307/308` blocked, `304 Not Modified` allowed) for CIMD fetches, pre-auth CORS preflight and strict Origin allowlisting, `disabledPaths: ["/token"]`, and security headers (`X-Frame-Options: DENY`, `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`).

## Why auth data lives in D1 and notes stay in KV

Auth records (`user`, `session`, `account`, `jwks`, `oauthClient`, `oauthAccessToken`, `oauthRefreshToken`, `oauthConsent`, `organization`, `member`, `invitation`, `ssoProvider`) belong to **Better Auth**, whereas notes (and starting in step 05, business tables on Neon) belong to **Stockroom's domain**:

- Keeping sign-in data in D1 isolates auth migrations (`migrations/0001_auth.sql`, `migrations/0002_sso.sql`) from later business schema changes.
- Every request can still look up live membership in D1 by `(organizationId, userId)` in one fast SQL query, so removing or demoting a user takes effect immediately on the very next `/mcp` call even before their access token expires.
- Keeping secrets (`BETTER_AUTH_SECRET`) in `.dev.vars` locally and Wrangler secrets in production prevents auth signing material from ever entering source control or KV.

## How identity, company (tenant) and role reach tools

1. **`requireMcpAuth`** verifies the Bearer JWT locally against D1's `jwks` keys—checking signature, issuer, audience (`https://.../mcp`), and expiry—without trusting unverified headers or tool arguments.
2. **Company from the token (`org_id`):** `customAccessTokenClaims` embeds the company chosen at `/select-company` into the minted token as `org_id`. Tool schemas (`inputSchema`) do **not** accept `orgId` or `userId` from the model.
3. **Role from D1 on every call (`resolveTenant`):** Role is deliberately **not** frozen inside the JWT. `resolveTenant` queries the `member` table before calling `handleMcp`; removed users get an HTTP `403`, and members calling `list_company_members` fail `requireAdmin(tenant)` inside the tool handler (because hiding a tool from `tools/list` never stops a direct `tools/call`).
4. **No session-JWT replay (`disabledPaths: ["/token"]`):** Better Auth's `/api/auth/token` endpoint is disabled so a user's browser session JWT cannot be minted or replayed against `/mcp`.

## Client registration (CIMD vs. DCR) and security choices

| Mechanism | Role in this server | Security controls |
| --- | --- | --- |
| **CIMD (`@better-auth/cimd`)** | Preferred path under MCP `2026-07-28` (`client_id` is an HTTPS URL such as `https://claude.ai/oauth/mcp-oauth-client-metadata` or `https://chatgpt.com/oauth/client.json`). | `fetchClientMetadataResource` requires `https:`, blocks credentials, `localhost`, `.local`/`.internal`, literal IPs and private/metadata ranges, enforces a 5s timeout + 100 KB size limit, refuses `301/302/303/307/308` redirects, and lets `304 Not Modified` through for `If-None-Match` cache revalidation. |
| **DCR fallback (`allowDynamicClientRegistration`)** | Allowed for clients that do not publish a CIMD URL. | Redirect URIs must satisfy `isSafeRedirectTarget` (HTTPS, or `localhost` / `127.0.0.1` for local tools/Inspector). |
| **CORS & Security headers (`src/auth/cors.ts`)** | `corsPreflight` handles `OPTIONS` before auth checks; `addCorsAndSecurityHeaders` wraps every response. | Never emits `*` when `Origin` is present; echoes only allowlisted origins (`https://claude.ai`, `https://chatgpt.com`, Worker origin, `localhost:*` / `127.0.0.1:*`), exposes `WWW-Authenticate` and `mcp-session-id`, and rejects unknown browser origins with `403`. |
| **Page redirects (`src/auth/pages/oauth-query.ts`)** | `/login` preserves `?redirect=...` (such as `/accept-invitation?code=...`) across sign-in/sign-up. | `sanitizeRelativeRedirect` accepts only same-origin relative paths starting with `/` (rejecting `//`, `/\`, control chars, and external origins). |

## How SSO (`@better-auth/sso`) and the connector's OAuth sign-in fit together

We added `@better-auth/sso` alongside `jwt()`, `mcp()`, `cimd()`, and `organization()` in `src/auth/options.ts`, backed by the new `ssoProvider` table (`migrations/0002_sso.sql`).

SSO and the MCP connector's OAuth flow solve **two different jobs** inside the same connection flow:

| Component | Job |
| --- | --- |
| **Company IdP (Okta, Entra ID, etc.) + `@better-auth/sso`** | **Authentication ("Who is this person?")** — verifies the employee's corporate identity (including MFA) via OIDC or SAML 2.0, creates/updates their Better Auth session, and provisions them into the linked company with `defaultRole: "member"`. |
| **Better Auth `mcp()` plugin (OAuth 2.1 provider)** | **Delegation ("Which AI app may act for them, and for which server?")** — completes the PKCE OAuth flow with Claude or ChatGPT, captures company selection (`/select-company`) and user consent (`/consent`), and mints a short-lived JWT access token bound to `aud = https://.../mcp` and `org_id`. |
| **Our `/mcp` resource server (`requireMcpAuth` + `resolveTenant`)** | **Authorization ("What may they do?")** — verifies the MCP access token's signature, issuer, audience, and expiry on every request, then queries D1's `member` table for `(organizationId, userId)` to enforce active membership and current role (`member` vs `admin`). |

### End-to-end flow for an SSO employee connecting from Claude or ChatGPT

1. Claude or ChatGPT calls `POST /mcp` without a token and receives `401` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
2. The client discovers our authorization server (`/.../api/auth`), identifies itself via CIMD (or DCR fallback), and starts an OAuth 2.1 + PKCE flow in the browser.
3. On `/login`, the employee uses **Sign in with your company (SSO)** and enters their work email or company domain.
4. Better Auth redirects the browser to the company's registered OIDC or SAML 2.0 IdP. The employee signs in with their corporate credentials (and MFA).
5. The IdP returns a signed proof to Better Auth's SSO callback (`/api/auth/sso/callback/:providerId` or `/api/auth/sso/saml2/sp/acs/:providerId`). Better Auth creates a local session and provisions the user into the company's organization with `defaultRole: "member"` (never `admin` or `owner`).
6. The user lands on `/select-company` (picking their company if they belong to more than one) and approves `/consent`.
7. Better Auth's `mcp()` plugin mints **our own** MCP access token with `aud = https://.../mcp` and `org_id = <chosen company>`.
8. **We never forward the company IdP's token to `/mcp`.** The IdP's ID token/assertion was issued for Better Auth's sign-in server, not for `/mcp`. Forwarding it would violate RFC 8707 audience binding.
9. On every `/mcp` tool or resource call, our server still enforces our own rules: KV keys are scoped to `org:<orgId>:user:<userId>:note:<id>`, and `list_company_members` checks `role === "admin"` from D1 on every call.

### Registering a company's OIDC or SAML provider

Only an existing organization **admin** can register an SSO provider for their company (`POST /api/auth/sso/register` with their session cookie and `organizationId`; Better Auth rejects non-admins with `403`):

- **OIDC:** supply `providerId`, `issuer`, `domain`, `organizationId`, and `oidcConfig` (`clientId`, `clientSecret`, `discoveryEndpoint` or explicit endpoints).
- **SAML 2.0:** supply `providerId`, `issuer`, `domain`, `organizationId`, and `samlConfig` (IdP metadata / entryPoint / cert). Service Provider metadata is exposed at `GET /api/auth/sso/saml2/sp/metadata`.
- **Production note:** Before letting untrusted self-serve tenants register arbitrary domains in production, enable `domainVerification: { enabled: true }` in `sso(...)` so each company proves DNS ownership of its domain before SSO matching activates.

---

## Enterprise-Managed Authorization (EMA) vs. SSO

### How Enterprise-Managed Authorization differs from SSO

| Dimension | Interactive SSO (`@better-auth/sso`) | Enterprise-Managed Authorization (`io.modelcontextprotocol/enterprise-managed-authorization`) |
| --- | --- | --- |
| **Who decides who may connect?** | Each employee signs in via their company IdP and clicks **Allow** on the MCP server's `/consent` screen. | The company's **IT/security admin** decides once in the IdP (using group membership, RBAC, and conditional access policies) which employees and AI clients may access which MCP servers. |
| **User experience** | Browser redirect to `/login` → company IdP → `/select-company` → `/consent` per MCP server. | **No per-server browser consent screen.** The employee signs in once to the MCP client with their corporate IdP; the client obtains an **ID-JAG** from the IdP behind the scenes and trades it for an MCP access token. |
| **Protocol flow** | Standard OAuth 2.1 Authorization Code + PKCE between client and MCP Auth Server, with OIDC/SAML login federated to the IdP. | Two-hop server-to-server token exchange: (1) Client exchanges the user's IdP identity assertion at the IdP using **OAuth 2.0 Token Exchange (RFC 8693)** with `requested_token_type=urn:ietf:params:oauth:token-type:id-jag`; (2) Client submits that ID-JAG to the MCP Auth Server's token endpoint using **JWT Bearer Grant (RFC 7523)** (`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`). |
| **Offboarding & revocation** | Removing the employee from the IdP stops new sign-ins, while existing sessions/refresh tokens on each MCP server must also expire or be revoked. | Revoking access at the IdP immediately blocks new ID-JAG issuance across all MCP clients and servers (and EMA servers typically omit long-lived refresh tokens, relying on fresh ID-JAG exchanges instead). |
| **What stays the same** | The MCP server (`/mcp`) still verifies our own audience-bound access token and enforces per-tenant/per-role permissions on every call. | The MCP server (`/mcp`) **still** verifies our own audience-bound access token and enforces per-tenant/per-role permissions on every call. |

### What our authorization server would need to accept an ID-JAG

To act as an MCP Authorization Server that accepts an **Identity Assertion JWT Authorization Grant (ID-JAG, `draft-ietf-oauth-identity-assertion-authz-grant`)** at `/api/auth/oauth2/token` under `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`, our auth server would need to:

1. **Advertise support & authenticate the client**
   - Advertise `urn:ietf:params:oauth:grant-type:jwt-bearer` in Authorization Server metadata and declare the `io.modelcontextprotocol/enterprise-managed-authorization` extension.
   - Authenticate the calling MCP client (`client_id` + client authentication method) and verify it is allowed to use the JWT bearer grant.
2. **Validate the ID-JAG cryptographically and semantically**
   - Parse the JWT header and verify `typ` (e.g. `oauth-id-jag+jwt` per draft revision) and allowed signing algorithms (no `none`, no symmetric confusion).
   - Resolve the enterprise IdP's **published JWKS** (from the tenant's registered trusted issuer configuration, never from an untrusted URL inside the token) and verify the JWT signature.
   - Verify **`iss`** matches a registered, trusted enterprise IdP issuer bound to a specific company (`organizationId`).
   - Verify **`aud`** matches our MCP Authorization Server's issuer identifier (`https://learn-mcp-step-04.imperial-king.workers.dev/api/auth`), and if `resource` is present in the ID-JAG / request, verify it matches our MCP resource URL (`https://.../mcp`). Reject tokens minted for any other authorization server or resource.
   - Verify **`exp`** (not expired), **`iat`** / **`nbf`** (within allowed clock skew), and short lifetime, plus enforce **`jti`** replay protection if single-use assertions are required.
3. **Map identity (`sub` + `email`) to a user and company**
   - Use **`sub`** (paired with the verified `iss`) as the **primary stable identifier** for the user.
   - For pre-existing accounts created before EMA was enabled (for example, via email/password or interactive SSO), fall back to matching the verified **`email`** claim (restricted to the tenant's verified domain) to link the enterprise identity to the existing Better Auth user rather than creating a duplicate account.
   - Resolve the target company (`organizationId`) from the trusted IdP registration and verify (or provision with least-privilege `defaultRole: "member"`) the user's row in D1's `member` table — keeping our server's own role rules authoritative.
4. **Issue our own MCP access token**
   - Mint a short-lived JWT access token signed by **our own** JWKS, with `iss = our auth server`, `aud = https://.../mcp`, `sub = local userId`, `org_id = company organizationId`, and the granted scopes.
   - Do **not** forward the ID-JAG to `/mcp`, and avoid issuing traditional long-lived refresh tokens (clients obtain fresh short-lived access tokens via the IdP/ID-JAG flow so IdP revocation stays effective).

### Does Better Auth support Enterprise-Managed Authorization / ID-JAG yet?

**No — not built in as of Better Auth `1.7.30` (`@better-auth/mcp` `1.7.30` / `@better-auth/oauth-provider` `1.7.30`).**

- Checked the installed `@better-auth/oauth-provider` `1.7.30` type definitions directly: `BuiltInGrantType` is `"authorization_code" | "client_credentials" | "refresh_token"` only. There is no built-in `urn:ietf:params:oauth:grant-type:jwt-bearer` grant handler, no ID-JAG verification flow, and no EMA extension metadata helper.
- Checked the official MCP Enterprise-Managed Authorization implementation matrix: Better Auth is not currently listed as an ID-JAG issuer or acceptor.
- Although `@better-auth/oauth-provider` exposes a low-level `OAuthExtensionGrantHandler` hook that could theoretically host a custom grant handler, Better Auth does not ship official ID-JAG / EMA support yet — so per the bootcamp instructions, we **did not** build a custom ID-JAG implementation here.

## Client testing notes

- **claude.ai: When clicked Connect on plugin settings. It redirected to my MCP authorization page, if I am logged in that browser, it gave allow/deny buttons. But If I am not logged in it redirected to sing up page.**
- **Claude Desktop: Claude worked fine and loaded the OAuth from claude.ai**
- **ChatGPT (custom MCP server): ChatGPT worked same. Nothing different happened here.**
- **Project defense video link: Not attached yet.**

## How to run, test and deploy

- `npm install` — install dependencies
- Put `BETTER_AUTH_SECRET` in dev.vars by following dev.vars.example
- `npm run dev` — start local Worker at `http://localhost:8787/mcp`
- `npm run typecheck` — run `wrangler types && tsc`
- `npm test` — run Vitest suite in the Workers runtime (33 tests across `test/stateless.test.ts`, `test/auth.test.ts`, `test/oauth-e2e.test.ts`)
- `npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote` — apply D1 auth and SSO migrations to production
- `npx wrangler secret put BETTER_AUTH_SECRET` — set the production signing secret
- `npm run deploy` — deploy to Cloudflare Workers

## Practice

Practice: 1 B, 2 C, 3 C (Wrong), 4 A, 5 B, 6 C, 7 A, 8 D, 9 D (Wrong), 10 A, 11 B, 12 D, 13 C, 14 B, 15 D (Wrong)

Score: /15. 
3. I thought C is right for 3 as the user could be part of multiple organizations, but I was wrong.
9. All options felt wrong to me, except D felt half right. So, I chose it. To be honest C still doesn't feel right as I have many applications using same DB for both purposes. A better reason could be that SQLite are blocking and single threaded, So it would result in slow MCP as tools are called more often than auth.
15. It is obvious, but I read it wrong.
   
## Reflection

- What I learned: I learned how MCPs implement OAuth Architecture. To be honest this whole step was a rabbit hole, as things are never ending, and there are so many things in OAuth setup. And MCPs are very tight in security, so many protocols, and auth flows. And I learned about Cloudflare D1, which is simply SQLite in Cloudflare environment.
- What was hard and how I got past it: Understanding the flow of whole auth was very difficult. To understand it fully I asked my agent to generate Auth-Flow.md just to understand the Flow.
- What I will learn next on your own: I will learn that how to secure data in multi tenancy and how to provide better user experience for authentication/authorization. As I am not completely satisfied with it but we have other things to handle.
