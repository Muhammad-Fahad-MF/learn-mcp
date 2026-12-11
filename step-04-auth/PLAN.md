# Step 04 Auth — Final Implementation Plan

> **Status:** Ready to build. Every choice below was checked against the installed/declared
> versions: Better Auth `1.7.30`, `@better-auth/mcp` `1.7.30`, `@better-auth/cimd` `1.7.30`,
> `agents` `0.35.0`, `@modelcontextprotocol/server` `2.4.0`, and the 2026-07-28 MCP profile.
> Code below is a sketch that shows shape and wiring; the build step turns it into the real files.

---

## 1. Verified pushback (recorded so the build cannot quietly undo it)

| # | Topic | Decision | Evidence |
|---|-------|----------|----------|
| 1 | Password hashing on Workers Free | **PBKDF2-SHA256 through Web Crypto (`crypto.subtle`)**, not scrypt | Local timings: `scryptSync` N=16384 ≈ 170 ms, N=8192 ≈ 86 ms, N=4096 ≈ 53 ms. Cloudflare Free allows **10 ms CPU per request**, so scrypt (even native `node:crypto`) risks Error 1102. `crypto.subtle` runs off-CPU. |
| 2 | Company choice and refresh | `mcp({ postLogin: { page: "/select-company", consentReferenceId: ({ session }) => session.activeOrganizationId, shouldRedirect } })` | Verified in `@better-auth/mcp` / `@better-auth/oauth-provider` types: `postLogin.page`, `postLogin.consentReferenceId`, `shouldRedirect({ isContinuation })`. The chosen org becomes `referenceId`, which `customAccessTokenClaims` turns into `org_id`, and the reference survives refresh through the authorization code / refresh token. `isContinuation` does **not** prove a selection, so membership is re-checked on continuation. |
| 3 | Admin invite | **Session-authenticated `/invite` page**, not an MCP tool | `auth.api.inviteMember` runs behind `orgSessionMiddleware` and needs a session cookie; a Bearer-authenticated tool cannot call it. A Bearer tool would have to write the `invitation` row through the adapter, which is extra scope beyond the README. The page uses the official API with the admin's cookie. |
| 4 | CORS preflight | Explicit `OPTIONS` handling **before** `requireMcpAuth` | `requireMcpAuth` does no OPTIONS handling, so a tokenless preflight becomes `401`. Needs an origin allowlist, `Vary: Origin`, and `Access-Control-Expose-Headers: WWW-Authenticate` for MCP Inspector. |
| 5 | CIMD transport | Best-effort: HTTPS only, reject literal/special-use IPs, block 301/302/303/307/308, allow 304, size cap, timeout | `cimd.d.mts` says the transport MUST resolve the hostname once, pin the address, and refuse redirects — impossible with standard Workers `fetch`. We implement what `fetch` allows and **document the gap**. |
| 6 | Schema generation | CLI-only `src/auth/cli.ts` with `DatabaseSync(":memory:")`, plus a pure `authOptions(input)` split | `auth generate` needs a loadable Better Auth instance and an introspectable DB. `node:sqlite`'s `DatabaseSync` works on Node v26.14.0. |

Other confirmed decisions:

- `mcp()` is the OAuth server. **Do not add `oauthProvider()`.**
- Top-level `disabledPaths: ["/token"]` and `jwt({ disableSettingJwtHeader: true })`, so a Better Auth session JWT can never be replayed as an MCP access token.
- Keep DCR enabled (`allowDynamicClientRegistration: true`, `allowUnauthenticatedClientRegistration: true`) as the **fallback**; CIMD is the preferred path.
- `compatibility_date` = `2026-12-10`. No compatibility flags: Node.js compatibility is on by default from 2026-08-04.
- Step copy is already done (KV, Worker name, package name, server name, tests). This plan finishes it: new KV namespace, D1 database, auth code.

---

## 2. Step-copy completion

`wrangler.jsonc` (target shape):

```jsonc
{
  "name": "learn-mcp-step-04",
  "main": "src/index.ts",
  "compatibility_date": "2026-12-10",
  "compatibility_flags": [],
  "observability": { "enabled": true },
  "vars": {
    "BETTER_AUTH_URL": "https://learn-mcp-step-04.imperial-king.workers.dev"
  },
  "kv_namespaces": [
    {
      "binding": "NOTES",
      // New namespace, created for this step only:
      //   wrangler kv namespace create "learn-mcp-step-04-notes"
      "id": "<NEW_KV_ID>",
      "preview_id": "<NEW_PREVIEW_ID>"
    }
  ],
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "learn-mcp-step-04-auth",
      "database_id": "<D1_ID>",
      "migrations_dir": "migrations"
    }
  ]
}
```

Rules:
- **No `BETTER_AUTH_SECRET` in `wrangler.jsonc`.** It lives only in `.dev.vars` (local), `.dev.vars.example` (placeholder), and `wrangler secret put` (deployed).
- `BETTER_AUTH_URL` is a non-secret var because it is the public origin and tests need it.
- **Verify the subdomain before deploying.** `imperial-king` must be the learner's actual `workers.dev` subdomain (`wrangler whoami`); the value in `vars` must match the deployed origin exactly, or the token audience, protected-resource metadata and redirects point at the wrong host. *Checked for this account: `imperial.king42@gmail.com` → `imperial-king`, matching step 03's live URL.*
- Check `wrangler d1 list --json` before creating; the Free plan allows 10 D1 databases.

`.dev.vars.example`:

```bash
BETTER_AUTH_SECRET=replace-me-with-at-least-32-random-characters
BETTER_AUTH_URL=http://localhost:8787
```

`package.json` adds: `better-auth`, `@better-auth/mcp`, `@better-auth/cimd`, `@better-auth/utils` (all `1.7.30` / `0.5.2`). Keep `agents`, `@modelcontextprotocol/server`, `zod`. Scripts stay `dev`, `deploy`, `typecheck` (`wrangler types && tsc`), `test`.

---

## 3. Database access: Better Auth + D1

Better Auth's D1 support comes through its built-in Kysely adapter (`better-auth` ships `dist/adapters/kysely-adapter`, verified in the package). The Worker passes the D1 binding directly:

```ts
// inside authOptions(input), src/auth/options.ts
database: input.database,
```

The CLI config uses a different `database` (in-memory SQLite), so `authOptions` must accept the database as an input rather than reading `env` itself:

```ts
export function authOptions(input: {
  database: any;          // D1Database in the Worker, Kysely/DatabaseSync in the CLI
  baseURL: string;
  secret: string;
}) { ... }
```

This keeps one source of truth for plugins and hooks, and lets `auth generate` run outside Workers.

---

## 4. File-by-file plan

All auth-related code lives under `src/auth/`, so the auth surface is in one place and the notes/MCP code imports it from there:

```
src/
  auth/
    options.ts       # pure authOptions(input)
    index.ts         # createAuth, createProtectedMcpHandler
    cli.ts           # CLI-only Better Auth instance for schema generation
    cimd.ts          # CIMD fetch transport
    tenant.ts        # TenantContext, resolveTenant, requireAdmin
    cors.ts          # CORS preflight + security headers
    pages/           # login, consent, select-company, invite, accept-invitation
  mcp.ts             # module-level MCP handler
  server.ts          # buildServer(authInfo)
  notes/             # model, store, tools, resources, prompt
  shared/            # errors, notifications
  index.ts           # Worker router
```

### `src/auth/options.ts` — pure config factory (no `cloudflare:workers` import)

- `authOptions({ database, baseURL, secret })` returns the Better Auth config.
- `emailAndPassword.enabled: true` with `password.hash` / `password.verify` using PBKDF2-SHA256 (`crypto.subtle`, 100,000 iterations, 16-byte random salt, 32-byte output, `salt.hash` base64 string).
- `jwt({ disableSettingJwtHeader: true })`.
- `disabledPaths: ["/token"]`.
- `plugins: [ mcp({...}), cimd({...}), organization({...}) ]`.
- `mcp()`:
  - `resource: new URL("/mcp", baseURL).href`
  - `loginPage: "/login"`, `consentPage: "/consent"`
  - `postLogin.page: "/select-company"`
  - `postLogin.consentReferenceId: ({ session }) => session.activeOrganizationId`
  - `postLogin.shouldRedirect`: on `isContinuation`, verify the session's active org is still one of the user's memberships; redirect back to `/select-company` when it is not.
  - `customAccessTokenClaims: ({ referenceId }) => ({ org_id: referenceId })`
  - DCR enabled as fallback.
- `cimd()`:
  - `fetchClientMetadataResource` = the transport in `src/auth/cimd.ts`
  - `metadataProfile: "mcp-2026-07-28"`
  - revalidation interval, stale-if-error, fetch budget set explicitly.
- **Top-level `databaseHooks.user.create.after`** (it belongs to `betterAuth({...})`, not to the `organization()` plugin):
  - After every user creation, create a personal organization (`name`, `slug`), a `member` row with `role: "admin"`, and set the user's active organization.
  - Runs for email sign-up and any future provider, so steps 5+ always have a company.
- `organization({ creatorRole: "admin" })` supplies companies, members, roles and invitations only; no hooks inside it.

### `src/auth/cli.ts` — CLI only

- `new DatabaseSync(":memory:")` from `node:sqlite`.
- Calls `authOptions({ database: db, baseURL: "http://localhost:8787", secret: "cli-only-placeholder" })`.
- Default-exports the Better Auth instance so `npx auth generate --config src/auth/cli.ts` can load it.
- Never imported by Worker code.

### `src/auth/index.ts` — Worker factory and protected MCP handler

- `createAuth(env)` → `betterAuth(authOptions({ database: env.DB, baseURL: env.BETTER_AUTH_URL, secret: env.BETTER_AUTH_SECRET }))`.
- **No module-level `auth` export.** A `WeakMap<D1Database, Auth>` cache may memoise the instance per isolate, keyed by the binding object, so JWKS/signing keys are not rebuilt per request.
- `createProtectedMcpHandler(env)`:
  - Builds the auth instance and the MCP handler.
  - Calls `requireMcpAuth(auth, async (request, claims) => { ... }, { resource })`.
  - Inside the delegate, builds `AuthInfo` from the verified claims (`token`, `clientId`, `scopes`, `expiresAt`, `resource`) and passes `org_id` / `sub` through `extra`.
  - **Resolves the tenant (D1 `member` lookup) before `mcpHandler.fetch`.** A missing, removed or inactive membership returns a clean `403` with a short JSON body, so the error never escapes as an HTTP `500` from inside `buildServer`.
  - On success, calls `mcpHandler.fetch(request, { authInfo })` — strict pass-through, no header parsing.

### `src/mcp.ts` — one handler per isolate

- `createMcpHandler((ctx) => buildServer(ctx.authInfo), { route: "/mcp", corsOptions: false })` is created once per isolate (module-level lazy singleton), so `notify` owns the in-process `subscriptions/listen` bus.
- `createProtectedMcpHandler` resolves the tenant **before** this call and puts it on `authInfo.extra.tenant`; `buildServer` reads that synchronously, so there is no second D1 lookup and no throw path inside the factory.
- `handleMcp(request, env, authInfo)` calls `handler.fetch(request, { authInfo })`.
- CORS is **off** here; `src/index.ts` owns it so preflight runs before auth.

### `src/auth/tenant.ts` — per-request tenant resolution

- `TenantContext = { userId: string; orgId: string; role: "member" | "admin" }`. No `tier`.
- `resolveTenant(env, authInfo)`:
  - `userId` from `sub`, `orgId` from `org_id`; both must be present.
  - Query `member` in D1 for `(organizationId = orgId, userId)` **on every call**.
  - Reject when the row is missing, status is not active, or the token is for another org.
  - Return the **current** role from the row, never the token.
- `requireAdmin(ctx)` throws a typed `TenantError`; the **tool layer** catches it and returns `toolError(...)` (`isError: true`), so a non-admin call is a normal tool result, not an HTTP 500.
- `kvPrefix(ctx)` / `noteKey(ctx, id)` build `org:<orgId>:user:<userId>:note:<id>`.
- `noteUri(id)` stays `note://<id>`.

### `src/notes/model.ts`

- `Note` unchanged.
- `NOTE_PREFIX = "note:"`, `NOTE_SCHEME = "note://"` unchanged.
- `noteKey(orgId, userId, id)` prefixes company + user.
- `noteUri(id)` unchanged, so `ResourceTemplate` and prompts keep `note://{id}`.

### `src/notes/store.ts`

- `putNote`, `getNote`, `listNotes`, `deleteNote` take `TenantContext`.
- Keys come only from `noteKey` / `kvPrefix`; no caller-supplied prefix.
- `listNotes` uses `env.NOTES.list({ prefix: kvPrefix(ctx) + NOTE_PREFIX })`.

### `src/notes/tools.ts`

- Tools take tenant from the server factory (`buildServer` reads `authInfo.extra.tenant` and closes over it), not from tool arguments.
- `list_notes`, `create_note`, `get_note`, `delete_note` all use the tenant-scoped store.
- `list_company_members`:
  - `readOnlyHint: true`, empty input schema.
  - Checks `tenant.role === "admin"` **inside the handler on every call** and returns `toolError("Admin role required…")` (`isError: true`) for a member — never throws out of the tool.
  - Reads `member` rows for `tenant.orgId`; returns `userId`, `role`, `status` only.
- No invite tool (scope check); invites happen on `/invite`.

### `src/notes/resources.ts`

- `list` and `read` callbacks use the tenant resolved for the request (via the server factory / `ctx`), never a global.
- `read` ignores mismatched orgs: a `note://<id>` from another user resolves to “not found” (no existence leak).
- URIs stay `note://<id>`.

### `src/shared/notifications.ts`

- No tenant data crosses the wire: `resourcesChanged()` emits only “the list changed”, never note titles or IDs.
- Keep the existing module-level notifier bridge. Note in a comment that the notice is a hint, not an authorization signal.

### `src/auth/pages/` — login, consent, select-company, invite, accept-invitation

- All dynamic values are HTML-escaped.
- All pages send `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`.
- `/login`:
  - GET renders **Sign In** and **Sign Up** (email + password, min 8 chars).
  - POST calls Better Auth's email endpoints (`/api/auth/sign-in/email` / `sign-up/email`) with the same-origin cookie flow, then continues with the signed `oauth_query`.
- `/consent`:
  - GET looks up the public client name with the pre-login API and renders the scopes.
  - POST forwards `accept`, optional `scope`, and the signed `oauth_query` to `/api/auth/oauth2/consent`.
  - Rejects a body `oauth_query` that does not match the page's signed query.
- `/select-company`:
  - Skipped (auto-continue) when the user has **one** active company.
  - With more than one, POST re-verifies membership, calls `auth.api.setActiveOrganization` with the session cookie, then returns a small auto-submitting form to `POST /api/auth/oauth2/continue` with `{ postLogin: true, oauth_query }` (a redirect cannot carry that POST body).
  - Re-verifies membership before setting the active organization.
- `/invite` (session-authenticated):
  - Requires an admin membership in the active company.
  - Calls `auth.api.inviteMember` with the admin's cookie.
  - Renders the `/accept-invitation?code=...` link; no email sending required.
- `/accept-invitation`:
  - GET shows the company + role; requires a session (redirects to `/login` when absent).
  - POST accepts through `auth.api.acceptInvitation` with the invitee's cookie; decline deletes the pending row.

### `src/index.ts` — router

Order matters:

1. `OPTIONS` → CORS preflight (no auth).
2. `/.well-known/*` and `/api/auth/*` → `auth.handler` (covers `oauth-protected-resource`, `oauth-protected-resource/mcp`, `/api/auth/oauth2/*`).
3. `/mcp` → `createProtectedMcpHandler(env)`.
4. `/login`, `/consent`, `/select-company`, `/invite`, `/accept-invitation` → page handlers.
5. `/` → a short info page, 404 otherwise.

Every response goes through `addCorsAndSecurityHeaders`.

### `src/auth/cors.ts`

- Allowlist: no `Origin` (native clients), `http://localhost:*` and `http://127.0.0.1:*` (MCP Inspector), `https://claude.ai`, `https://chatgpt.com`, and the Worker's own origin.
- Preflight: `204`, allow `POST, GET, DELETE, OPTIONS`; allow headers `Content-Type, Authorization, Accept, MCP-Protocol-Version, mcp-session-id, Mcp-Method, Mcp-Name`; expose `WWW-Authenticate, MCP-Protocol-Version, mcp-session-id`; `Max-Age: 86400`; `Vary: Origin`. These match the `agents` built-in CORS defaults, which `src/mcp.ts` turns off with `corsOptions: false`.
- Non-preflight: echo the allowed origin, `Vary: Origin`, expose `WWW-Authenticate, MCP-Protocol-Version, mcp-session-id`.
- Never `*` when a browser `Origin` is present.

### `migrations/0001_auth.sql`

Generated, not hand-written:

```bash
npx auth generate --config src/auth/cli.ts --output migrations/0001_auth.sql --yes
```

Expected tables: `user`, `session`, `account`, `verification`, `organization`, `member`, `invitation`, plus the OAuth provider tables (`oauth_client`, `oauth_authorization_code`, `oauth_token`, etc.). `"user"` is quoted because it is a SQL keyword.

---

## 5. Tests

`vitest.config.ts`:
- `cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" }, miniflare: { bindings: { BETTER_AUTH_SECRET: "test-only-secret", BETTER_AUTH_URL: "http://localhost" } } })`.
- **Override `BETTER_AUTH_URL` to `http://localhost`** to match `SELF.fetch("http://localhost/...")`. This keeps the token audience/resource as `http://localhost/mcp`, makes origin checks pass, and lets session cookies be set without `Secure` on the local HTTP origin (the deployed var uses `https://…workers.dev`).
- `beforeAll` reads `migrations/` with `readD1Migrations` and applies them with `applyD1Migrations(env.DB, ...)`.

Test groups:

1. **Synthetic `authInfo` tool tests** — notes round-trip, per-user isolation, `note://` resources, admin vs member `list_company_members` (call the tool directly with a constructed `authInfo` and a seeded `member` row; a member gets `isError: true`, not an exception).
2. **HTTP auth** — `POST /mcp` without a token → `401` + `WWW-Authenticate` containing `resource_metadata=.../oauth-protected-resource/mcp`; invalid/expired token → `401`; token with the wrong `aud` → `401`.
3. **CORS** — `OPTIONS` with no Origin, with `http://localhost:6274` and `http://127.0.0.1:6274`, with a disallowed Origin; `WWW-Authenticate`, `MCP-Protocol-Version` and `mcp-session-id` exposed.
4. **One real end-to-end call** — run the full OAuth flow (sign-up → sign-in → authorize → consent → token with PKCE), then call `/mcp` with the minted Bearer token and read/write a note in D1-backed auth.
5. **Membership revocation** — mint a token, delete the `member` row, call `/mcp` → a clean `403` (not `500`) even though the token has not expired; the same applies to a token whose `org_id` no longer matches a membership.
6. **Cross-tenant** — two users in two companies: tools and `note://` resources never return the other company's/user's note.
7. **CIMD transport** — 301/302/303/307/308 rejected, 304 allowed, non-HTTPS rejected, private/literal IP rejected, oversized body rejected, timeout aborts. Tests call `fetchClientMetadataResource` with an injected `fetch` stub.

---

## 6. Manual commands (learner runs these)

```bash
# 1. New KV namespace for this step
npx.cmd wrangler kv namespace create "learn-mcp-step-04-notes"
npx.cmd wrangler kv namespace create "learn-mcp-step-04-notes" --preview

# 2. Auth database (check the 10-database limit first)
npx.cmd wrangler d1 list --json
npx.cmd wrangler d1 create learn-mcp-step-04-auth

# 3. Put the KV ids and D1 id into wrangler.jsonc, then:
npx.cmd wrangler types

# 4. Generate the auth schema (CLI-only config, in-memory SQLite)
npx.cmd auth generate --config src/auth/cli.ts --output migrations/0001_auth.sql --yes

# 5. Apply it
npx.cmd wrangler d1 migrations apply learn-mcp-step-04-auth --local
npx.cmd wrangler d1 migrations apply learn-mcp-step-04-auth --remote

# 6. Deployed secret
npx.cmd wrangler secret put BETTER_AUTH_SECRET

# 7. Build checks
npm install
npm run typecheck
npm test
npm run dev     # MCP Inspector + local sign-in
npm run deploy  # only when the learner asks
```

PowerShell note: use `npm.cmd` / `npx.cmd`; `.ps1` shims are blocked by policy.

---

## 7. Free-plan honesty

- D1 and KV stay inside the Free plan.
- Password hashing is Web Crypto PBKDF2, so sign-up/sign-in stay under 10 ms CPU.
- The remaining Free-plan risks are bundle size (Better Auth + OAuth + CIMD) and D1’s 10-database account cap, both checked during the build. Never create a paid resource or upgrade a plan; if Paid is ever needed, it is the learner’s decision in the dashboard and is written in `NOTES.md`.

---

## 8. Definition of done

- `npm run typecheck` and `npm test` pass.
- `/mcp` rejects missing/wrong-audience tokens with a correct `WWW-Authenticate`.
- A real sign-in from Claude or Claude Desktop completes and `list_notes` returns only that user’s notes.
- ChatGPT connects through CIMD (or DCR fallback) on the deployed Worker.
- `list_company_members` works for an admin and is refused for a member, on every call.
- A removed member with an unexpired token is refused with a clean `403` (not a `500`).
- `list_company_members` is refused for a member with a normal tool error (`isError: true`), not an exception.
- No secret is committed; only `.dev.vars.example` is in Git.
