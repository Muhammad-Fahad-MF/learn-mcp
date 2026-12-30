/**
 * Pure Better Auth config factory for step 07.
 *
 * No `cloudflare:workers` import — takes `database`, `baseURL`, `secret` as
 * plain arguments. Used by the Worker (`src/auth/index.ts`) and the CLI
 * (`src/auth/cli.ts` for `npx auth generate`).
 */

import { jwt } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { sso } from "@better-auth/sso";
import { organization } from "better-auth/plugins/organization";
import type { D1Database } from "@cloudflare/workers-types";
import { fetchClientMetadataResource } from "./cimd";

export interface AuthOptionsInput {
  database: D1Database | unknown;
  baseURL: string;
  secret: string;
}

export function resourceUrl(baseURL: string): string {
  return new URL("/mcp", baseURL).href;
}

function isD1Database(db: unknown): db is D1Database {
  return typeof db === "object" && db !== null && "prepare" in db && typeof (db as any).prepare === "function";
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function authOptions(input: AuthOptionsInput) {
  const { database, baseURL, secret } = input;
  const resource = resourceUrl(baseURL);
  const baseOrigin = new URL(baseURL).origin;

  return {
    database,
    baseURL,
    secret,
    trustedOrigins: [baseOrigin, "https://claude.ai", "https://chatgpt.com"],

    // --- email/password ---
    // PBKDF2-SHA256 via Web Crypto (off-CPU, safe for Workers Free 10 ms limit).
    // verify receives { hash, password } per Better Auth v1.7.30 types.
    emailAndPassword: {
      enabled: true,
      password: {
        hash: async (password: string) => {
          const encoder = new TextEncoder();
          const salt = crypto.getRandomValues(new Uint8Array(16));
          const key = await crypto.subtle.importKey(
            "raw", encoder.encode(password), { name: "PBKDF2" }, false, ["deriveBits"]
          );
          const hash = await crypto.subtle.deriveBits(
            { name: "PBKDF2", salt, iterations: 100_000, hash: "SHA-256" }, key, 256
          );
          return `${Buffer.from(salt).toString("base64")}.${Buffer.from(hash).toString("base64")}`;
        },
        verify: async (data: any) => {
          const { password, hash: stored } = data;
          if (!stored || typeof stored !== "string") return false;
          const encoder = new TextEncoder();
          const parts = stored.split(".");
          if (parts.length !== 2) return false;
          const saltB64 = parts[0]!;
          const hashB64 = parts[1]!;
          const salt = Uint8Array.from(atob(saltB64), (c) => c.charCodeAt(0));
          const expected = Uint8Array.from(atob(hashB64), (c) => c.charCodeAt(0));
          const key = await crypto.subtle.importKey(
            "raw", encoder.encode(password), { name: "PBKDF2" }, false, ["deriveBits"]
          );
          const hash = new Uint8Array(
            await crypto.subtle.deriveBits(
              { name: "PBKDF2", salt, iterations: 100_000, hash: "SHA-256" }, key, 256
            )
          );
          return constantTimeEqual(hash, expected);
        },
      },
    },

    // Disable /token so a Better Auth session JWT can never be replayed as an MCP access token.
    disabledPaths: ["/token"],

    // --- Database hooks (top-level, not inside organization()) ---
    // After every user creation: personal org + admin member + default shared-tier tenant row.
    // On session creation: default activeOrganizationId to the user's first company.
    databaseHooks: {
      user: {
        create: {
          after: async (user: any, context: any) => {
            const adapter = context?.context?.adapter ?? context?.adapter;
            if (!adapter) return;
            const now = new Date();
            const org = await adapter.create({
              model: "organization",
              data: {
                name: `${user.name || user.email}'s Company`,
                slug: `personal-${user.id.slice(0, 8)}-${crypto.randomUUID().slice(0, 6)}`,
                createdAt: now,
              },
            });
            await adapter.create({
              model: "member",
              data: {
                organizationId: org.id,
                userId: user.id,
                role: "admin",
                createdAt: now,
              },
            });
            if (isD1Database(database)) {
              const nowIso = now.toISOString();
              await database
                .prepare(
                  'INSERT OR IGNORE INTO "tenants" ("org_id", "tier", "db_binding", "created_at", "updated_at") VALUES (?, ?, ?, ?, ?)'
                )
                .bind(org.id, "shared", "HYPERDRIVE", nowIso, nowIso)
                .run();
            }
          },
        },
      },
      session: {
        create: {
          after: async (session: any, context: any) => {
            if (session.activeOrganizationId) return;
            const adapter = context?.context?.adapter ?? context?.adapter;
            if (adapter) {
              const memberships: any[] = await adapter.findMany({
                model: "member",
                where: [{ field: "userId", value: session.userId }],
              });
              if (memberships.length > 0) {
                await adapter.update({
                  model: "session",
                  where: [{ field: "id", value: session.id }],
                  update: { activeOrganizationId: memberships[0].organizationId },
                });
              }
            } else if (isD1Database(database)) {
              const row = await database
                .prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ? LIMIT 1')
                .bind(session.userId)
                .first<{ organizationId: string }>();
              if (row?.organizationId) {
                await database
                  .prepare('UPDATE "session" SET "activeOrganizationId" = ? WHERE "id" = ?')
                  .bind(row.organizationId, session.id)
                  .run();
              }
            }
          },
        },
      },
    },

    // --- Plugins ---
    // mcp() IS the OAuth server — do NOT add oauthProvider().
    // jwt({ disableSettingJwtHeader: true }) signs/verifies OAuth access tokens via JWKS.
    plugins: [
      jwt({
        disableSettingJwtHeader: true,
      }),
      mcp({
        resource,
        loginPage: "/login",
        consentPage: "/consent",
        postLogin: {
          page: "/select-company",
          consentReferenceId: async ({ session }: any) =>
            session.activeOrganizationId ?? undefined,
          shouldRedirect: async ({ user, session, isContinuation }: any): Promise<boolean> => {
            const activeOrgId = session?.activeOrganizationId;
            if (!activeOrgId) return true;
            if (!isD1Database(database)) return false;

            const memberships = await database
              .prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?')
              .bind(user.id)
              .all<{ organizationId: string }>();
            const rows = memberships.results ?? [];
            const isValidMember = rows.some((r) => r.organizationId === activeOrgId);
            if (!isValidMember) return true;
            // On initial login (never on continuation, to avoid a redirect loop on deployed Workers),
            // prompt company selection whenever the user belongs to multiple companies.
            if (!isContinuation && rows.length > 1) return true;
            return false;
          },
        },
        customAccessTokenClaims: async ({ referenceId }: any) => ({
          org_id: referenceId ?? null,
        }),
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
      }),
      cimd({
        fetchClientMetadataResource: (input: RequestInfo | URL, init?: RequestInit) =>
          fetchClientMetadataResource(input, init),
        metadataProfile: "mcp-2026-07-28",
      }),
      organization({
        creatorRole: "admin",
      }),
      // Per-company Enterprise SSO (OIDC + SAML 2.0): links a company's IdP
      // to its organizationId so staff land in that organization with
      // defaultRole: "member" (never admin). If the user belongs to multiple
      // companies, postLogin routes them to /select-company to choose one.
      sso({
        organizationProvisioning: {
          disabled: false,
          defaultRole: "member",
        },
      }),
    ],
  };
}
