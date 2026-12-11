/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { beforeAll, describe, expect, it } from "vitest";
import { SELF, applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { type Env } from "../src/auth/index";
import { fetchClientMetadataResource } from "../src/auth/cimd";

const testEnv = env as unknown as Env & { TEST_MIGRATIONS: any[] };

let testSigningKey: CryptoKey | null = null;
let testKeyId: string | null = null;

async function ensureTestJwksKey(): Promise<{ privateKey: CryptoKey; kid: string }> {
  if (testSigningKey && testKeyId) {
    return { privateKey: testSigningKey, kid: testKeyId };
  }
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
  const publicJwk = await exportJWK(publicKey);
  const privateJwk = await exportJWK(privateKey);
  const kid = `test-kid-${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();

  await testEnv.DB.prepare(
    'INSERT INTO "jwks" ("id", "publicKey", "privateKey", "createdAt", "alg", "crv") VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(kid, JSON.stringify(publicJwk), JSON.stringify(privateJwk), now, "EdDSA", "Ed25519")
    .run();

  testSigningKey = privateKey;
  testKeyId = kid;
  return { privateKey, kid };
}

function parseBody(body: string): any {
  const trimmed = body.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return JSON.parse(trimmed);
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  if (!dataLine) throw new Error(`No JSON or SSE data line in: ${body}`);
  return JSON.parse(dataLine.slice("data: ".length));
}

async function mcpFetch(
  method: string,
  params: Record<string, unknown> = {},
  token?: string,
  extraHeaders: Record<string, string> = {}
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Host: "localhost",
    ...extraHeaders,
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  return SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: "1", method, params }),
  });
}

async function mcpJson(method: string, params: Record<string, unknown>, token: string) {
  const res = await mcpFetch(method, params, token);
  if (res.status !== 200) {
    const text = await res.text();
    const parts = token.split(".");
    const payload = parts.length === 3 ? Buffer.from(parts[1]!, "base64url").toString("utf8") : "(non-jwt)";
    throw new Error(`mcpJson ${method} failed with ${res.status}: ${text} | token payload=${payload}`);
  }
  return parseBody(await res.text());
}

/**
 * Mint a real JWT signed with Better Auth's own JWKS private key in D1,
 * so requireMcpAuth verifies it through the exact production JWKS path
 * (signature, issuer, audience, expiry, azp).
 */
async function mintAccessToken(claims: {
  sub: string;
  org_id?: string | null;
  aud?: string;
  iss?: string;
  azp?: string;
  exp?: number;
  scope?: string;
}): Promise<string> {
  const { privateKey, kid } = await ensureTestJwksKey();

  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    sub: claims.sub,
    azp: claims.azp ?? "test-client",
    scope: claims.scope ?? "openid profile email",
  };
  if (claims.org_id !== undefined) {
    payload.org_id = claims.org_id;
  }

  return new SignJWT(payload)
    .setProtectedHeader({ alg: "EdDSA", kid, typ: "JWT" })
    .setIssuedAt(now)
    .setIssuer(claims.iss ?? "http://localhost/api/auth")
    .setAudience(claims.aud ?? "http://localhost/mcp")
    .setExpirationTime(claims.exp ?? now + 3600)
    .sign(privateKey);
}

async function seedUserAndCompany(opts: {
  email: string;
  name: string;
  orgId?: string;
  role?: "admin" | "member";
}) {
  const now = new Date().toISOString();
  const userId = `user-${crypto.randomUUID().slice(0, 8)}`;
  const orgId = opts.orgId ?? `org-${crypto.randomUUID().slice(0, 8)}`;

  await testEnv.DB.prepare(
    'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)'
  )
    .bind(userId, opts.name, opts.email, now, now)
    .run();

  if (!opts.orgId) {
    await testEnv.DB.prepare(
      'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)'
    )
      .bind(orgId, `${opts.name} Co`, `slug-${orgId}`, now)
      .run();
  }

  const memberId = `mem-${crypto.randomUUID().slice(0, 8)}`;
  await testEnv.DB.prepare(
    'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)'
  )
    .bind(memberId, orgId, userId, opts.role ?? "admin", now)
    .run();

  return { userId, orgId, memberId };
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe("HTTP auth and discovery metadata", () => {
  it("returns 401 with WWW-Authenticate resource_metadata when token is missing", async () => {
    const res = await mcpFetch("tools/list");
    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("WWW-Authenticate");
    expect(wwwAuth).toBeTruthy();
    expect(wwwAuth).toContain("Bearer");
    expect(wwwAuth).toContain("resource_metadata=");
    expect(wwwAuth).toContain("/.well-known/oauth-protected-resource/mcp");
  });

  it("serves RFC 9728 protected-resource metadata at /.well-known/oauth-protected-resource/mcp", async () => {
    const res = await SELF.fetch("http://localhost/.well-known/oauth-protected-resource/mcp");
    expect(res.status).toBe(200);
    const metadata = (await res.json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(metadata.resource).toBe("http://localhost/mcp");
    expect(metadata.authorization_servers.length).toBeGreaterThan(0);
  });

  it("rejects invalid, expired, wrong-audience, wrong-issuer, untrusted-key, and org-less tokens with 401", async () => {
    const badRes = await mcpFetch("tools/list", {}, "not-a-valid-jwt");
    expect(badRes.status).toBe(401);

    const { userId, orgId } = await seedUserAndCompany({
      email: "aud-check@example.com",
      name: "Aud Check",
    });

    const wrongAudToken = await mintAccessToken({
      sub: userId,
      org_id: orgId,
      aud: "https://other-mcp.example.com/mcp",
    });
    expect((await mcpFetch("tools/list", {}, wrongAudToken)).status).toBe(401);

    const wrongIssToken = await mintAccessToken({
      sub: userId,
      org_id: orgId,
      iss: "https://evil-issuer.example.com/api/auth",
    });
    expect((await mcpFetch("tools/list", {}, wrongIssToken)).status).toBe(401);

    const expiredToken = await mintAccessToken({
      sub: userId,
      org_id: orgId,
      exp: Math.floor(Date.now() / 1000) - 60,
    });
    expect((await mcpFetch("tools/list", {}, expiredToken)).status).toBe(401);

    // Token signed by an untrusted key not in D1 JWKS
    const { privateKey: rogueKey } = await generateKeyPair("EdDSA");
    const now = Math.floor(Date.now() / 1000);
    const rogueToken = await new SignJWT({ sub: userId, org_id: orgId, azp: "test-client" })
      .setProtectedHeader({ alg: "EdDSA", kid: "rogue-kid", typ: "JWT" })
      .setIssuedAt(now)
      .setIssuer("http://localhost/api/auth")
      .setAudience("http://localhost/mcp")
      .setExpirationTime(now + 3600)
      .sign(rogueKey);
    expect((await mcpFetch("tools/list", {}, rogueToken)).status).toBe(401);

    // Token missing org_id claim
    const noOrgToken = await mintAccessToken({ sub: userId, org_id: null });
    expect((await mcpFetch("tools/list", {}, noOrgToken)).status).toBe(401);
  });

  it("disables /api/auth/token so session JWTs cannot be minted or replayed on /mcp", async () => {
    const res = await SELF.fetch("http://localhost/api/auth/token");
    expect(res.status).toBe(404);
  });

  it("creates a personal company with admin role on email sign-up", async () => {
    const res = await SELF.fetch("http://localhost/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost" },
      body: JSON.stringify({
        name: "Signup User",
        email: "signup-user@example.com",
        password: "super-secret-password-123",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { user: { id: string } };
    expect(body.user?.id).toBeTruthy();

    const member = await testEnv.DB.prepare(
      'SELECT "organizationId", "role" FROM "member" WHERE "userId" = ?'
    )
      .bind(body.user.id)
      .first<{ organizationId: string; role: string }>();
    expect(member).toBeTruthy();
    expect(member!.role).toBe("admin");

    const session = await testEnv.DB.prepare(
      'SELECT "activeOrganizationId" FROM "session" WHERE "userId" = ?'
    )
      .bind(body.user.id)
      .first<{ activeOrganizationId: string | null }>();
    expect(session?.activeOrganizationId).toBe(member!.organizationId);
  });
});

describe("Tenant context, per-request role lookup, and isolation", () => {
  it("scopes notes to the verified token's userId and orgId and isolates tenants", async () => {
    const alice = await seedUserAndCompany({ email: "alice@acme.test", name: "Alice", role: "admin" });
    const bob = await seedUserAndCompany({ email: "bob@globex.test", name: "Bob", role: "admin" });
    const carol = await seedUserAndCompany({
      email: "carol@acme.test",
      name: "Carol",
      orgId: alice.orgId,
      role: "member",
    });

    const aliceToken = await mintAccessToken({ sub: alice.userId, org_id: alice.orgId });
    const bobToken = await mintAccessToken({ sub: bob.userId, org_id: bob.orgId });
    const carolToken = await mintAccessToken({ sub: carol.userId, org_id: carol.orgId });

    // Alice creates a note
    const created = await mcpJson(
      "tools/call",
      { name: "create_note", arguments: { title: "Alice Secret", body: "Only for Alice" } },
      aliceToken
    );
    const noteId = created.result?.structuredContent?.id as string;
    expect(noteId).toBeTruthy();

    // Verify the exact Workers KV key format: org:<orgId>:user:<userId>:note:<noteId>
    const expectedKey = `org:${alice.orgId}:user:${alice.userId}:note:${noteId}`;
    const rawKv = await testEnv.NOTES.get(expectedKey);
    expect(rawKv).toBeTruthy();

    // Alice can list and read her note (both tool and resource)
    const aliceList = await mcpJson("tools/call", { name: "list_notes", arguments: {} }, aliceToken);
    expect(aliceList.result?.structuredContent?.notes.some((n: any) => n.id === noteId)).toBe(true);

    const aliceRes = await mcpJson("resources/read", { uri: `note://${noteId}` }, aliceToken);
    expect(aliceRes.result?.contents?.[0]?.text).toBe("Only for Alice");

    // Bob (other company) cannot see or read Alice's note
    const bobList = await mcpJson("tools/call", { name: "list_notes", arguments: {} }, bobToken);
    expect(bobList.result?.structuredContent?.notes).toHaveLength(0);

    const bobGet = await mcpJson("tools/call", { name: "get_note", arguments: { id: noteId } }, bobToken);
    expect(bobGet.result?.isError).toBe(true);

    const bobRead = await mcpJson("resources/read", { uri: `note://${noteId}` }, bobToken);
    expect(bobRead.error?.message).toContain("not found");

    // Carol (same company, different user) also cannot read or delete Alice's note
    const carolGet = await mcpJson("tools/call", { name: "get_note", arguments: { id: noteId } }, carolToken);
    expect(carolGet.result?.isError).toBe(true);

    const carolDelete = await mcpJson("tools/call", { name: "delete_note", arguments: { id: noteId } }, carolToken);
    expect(carolDelete.result?.isError).toBe(true);

    // Alice's note is still intact
    const aliceStillHasIt = await mcpJson("tools/call", { name: "get_note", arguments: { id: noteId } }, aliceToken);
    expect(aliceStillHasIt.result?.isError).toBeFalsy();
    expect(aliceStillHasIt.result?.structuredContent?.body).toBe("Only for Alice");
  });

  it("looks up current role in D1 on every request (admin -> member takes effect immediately)", async () => {
    const admin = await seedUserAndCompany({
      email: "role-check@acme.test",
      name: "Role Check",
      role: "admin",
    });
    const token = await mintAccessToken({ sub: admin.userId, org_id: admin.orgId });

    // As admin: list_company_members succeeds
    const asAdmin = await mcpJson(
      "tools/call",
      { name: "list_company_members", arguments: {} },
      token
    );
    expect(asAdmin.result?.isError).toBeFalsy();
    expect(asAdmin.result?.structuredContent?.members).toEqual([
      {
        userId: admin.userId,
        name: "Role Check",
        email: "role-check@acme.test",
        role: "admin",
        status: "active",
      },
    ]);
    expect(asAdmin.result?.content?.[0]?.text).toContain("Role Check <role-check@acme.test>");
    expect(asAdmin.result?.content?.[0]?.text).toContain(admin.userId);

    // Demote in D1 to "member" — SAME unexpired token must immediately be refused
    await testEnv.DB.prepare('UPDATE "member" SET "role" = ? WHERE "id" = ?')
      .bind("member", admin.memberId)
      .run();

    const asMember = await mcpJson(
      "tools/call",
      { name: "list_company_members", arguments: {} },
      token
    );
    expect(asMember.result?.isError).toBe(true);
    expect(asMember.result?.content?.[0]?.text).toContain("403 Forbidden");
    expect(asMember.result?.content?.[0]?.text).toContain("Admin role required");
  });

  it("returns clean 403 (not 500) when membership is revoked while token is still valid", async () => {
    const user = await seedUserAndCompany({
      email: "revoked@acme.test",
      name: "Revoked User",
      role: "member",
    });
    const token = await mintAccessToken({ sub: user.userId, org_id: user.orgId });

    // Works before removal
    const before = await mcpFetch("tools/list", {}, token);
    expect(before.status).toBe(200);

    // Delete membership row in D1
    await testEnv.DB.prepare('DELETE FROM "member" WHERE "id" = ?').bind(user.memberId).run();

    // Same unexpired token now returns clean 403
    const after = await mcpFetch("tools/list", {}, token);
    expect(after.status).toBe(403);
    const body = (await after.json()) as { error: string };
    expect(body.error).toContain("not a member");
  });
});

describe("CORS preflight and security headers", () => {
  it("allows OPTIONS preflight without a token for allowed origins and exposes WWW-Authenticate", async () => {
    for (const origin of ["http://localhost:6274", "http://127.0.0.1:6274", "https://claude.ai", "https://chatgpt.com"]) {
      const res = await SELF.fetch("http://localhost/mcp", {
        method: "OPTIONS",
        headers: { Origin: origin },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(origin);
      expect(res.headers.get("Access-Control-Expose-Headers")).toContain("WWW-Authenticate");
      expect(res.headers.get("Vary")).toContain("Origin");
    }
  });

  it("rejects disallowed browser origins on OPTIONS and POST /mcp", async () => {
    const optRes = await SELF.fetch("http://localhost/mcp", {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });
    expect(optRes.status).toBe(403);

    const postRes = await mcpFetch("tools/list", {}, undefined, { Origin: "https://evil.example" });
    expect(postRes.status).toBe(403);
  });

  it("never emits wildcard Access-Control-Allow-Origin and always sends security headers", async () => {
    const res = await mcpFetch("tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");

    const notFound = await SELF.fetch("http://localhost/does-not-exist");
    expect(notFound.status).toBe(404);
  });
});

describe("Auth page hardening (CSRF, XSS, invitation email binding)", () => {
  it("rejects mismatched oauth_query on POST /consent (CSRF protection)", async () => {
    const form = new FormData();
    form.set("accept", "true");
    form.set("oauth_query", "tampered-query");
    const res = await SELF.fetch("http://localhost/consent?oauth_query=original-query", {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(400);
  });

  it("escapes untrusted query parameters on GET /login (no reflected XSS)", async () => {
    const payload = '"><script>alert(1)</script>';
    const res = await SELF.fetch(
      `http://localhost/login?error=${encodeURIComponent(payload)}&email=${encodeURIComponent(payload)}`
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("forbids accepting an invitation addressed to a different email", async () => {
    const admin = await seedUserAndCompany({
      email: "inviter@acme.test",
      name: "Inviter",
      role: "admin",
    });

    // Sign up a different user (wrong email) to obtain a real session cookie
    const signupRes = await SELF.fetch("http://localhost/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost" },
      body: JSON.stringify({
        name: "Wrong User",
        email: "wrong-user@evil.test",
        password: "super-secret-password-123",
      }),
    });
    expect(signupRes.status).toBe(200);
    const cookie = signupRes.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(cookie).toBeTruthy();

    // Seed a pending invitation addressed to intended@acme.test
    const inviteId = `inv-${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date();
    const expires = new Date(now.getTime() + 3600_000);
    await testEnv.DB.prepare(
      'INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId") VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(inviteId, admin.orgId, "intended@acme.test", "member", "pending", expires.toISOString(), now.toISOString(), admin.userId)
      .run();

    const res = await SELF.fetch(`http://localhost/accept-invitation?code=${inviteId}`, {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(403);
  });
});

describe("CIMD metadata transport", () => {
  it.each([301, 302, 303, 307, 308])("refuses HTTP %i redirect", async (status) => {
    await expect(
      fetchClientMetadataResource("https://client.example/oauth/client.json", undefined, async () =>
        new Response(null, { status, headers: { Location: "https://other.example/x" } })
      )
    ).rejects.toThrow(`redirect ${status}`);
  });

  it("allows 304 Not Modified and forwards If-None-Match", async () => {
    let seenIfNoneMatch: string | null = null;
    const notModified = await fetchClientMetadataResource(
      "https://client.example/oauth/client.json",
      { headers: { "If-None-Match": '"etag-v1"' } },
      async (_input, init) => {
        seenIfNoneMatch = new Headers(init?.headers).get("If-None-Match");
        return new Response(null, { status: 304 });
      }
    );
    expect(notModified.status).toBe(304);
    expect(seenIfNoneMatch).toBe('"etag-v1"');
  });

  it("rejects non-HTTPS, credentials in URL, localhost, IPv4/IPv6/metadata IPs, internal hosts, and oversized bodies", async () => {
    await expect(
      fetchClientMetadataResource("http://client.example/client.json")
    ).rejects.toThrow("HTTPS required");

    await expect(
      fetchClientMetadataResource("https://user:pass@client.example/client.json")
    ).rejects.toThrow("credentials");

    await expect(
      fetchClientMetadataResource("https://localhost/client.json")
    ).rejects.toThrow("localhost");

    await expect(
      fetchClientMetadataResource("https://10.0.0.1/client.json")
    ).rejects.toThrow("IP");

    await expect(
      fetchClientMetadataResource("https://169.254.169.254/latest/meta-data")
    ).rejects.toThrow("IP");

    await expect(
      fetchClientMetadataResource("https://[::1]/client.json")
    ).rejects.toThrow("localhost");

    await expect(
      fetchClientMetadataResource("https://[fc00::1]/client.json")
    ).rejects.toThrow("IPv6");

    await expect(
      fetchClientMetadataResource("https://service.internal/client.json")
    ).rejects.toThrow("internal");

    await expect(
      fetchClientMetadataResource("https://client.example/client.json", undefined, async () =>
        new Response("x".repeat(100_001), { status: 200 })
      )
    ).rejects.toThrow("too large");
  });
});

describe("Enterprise SSO (@better-auth/sso)", () => {
  it("renders the company SSO sign-in form on GET /login", async () => {
    const res = await SELF.fetch("http://localhost/login");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Sign in with your company (SSO)");
    expect(html).toContain('name="action" value="sso"');
  });

  it("lets a company admin register an OIDC provider, refuses non-admins, and redirects staff on /login SSO", async () => {
    // 1. Sign up an admin user (auto-creates their personal company with role = "admin")
    const adminSignup = await SELF.fetch("http://localhost/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost" },
      body: JSON.stringify({
        name: "SSO Admin",
        email: "sso-admin@acme-sso.test",
        password: "super-secret-password-123",
      }),
    });
    expect(adminSignup.status).toBe(200);
    const adminCookie = adminSignup.headers.get("set-cookie")?.split(";")[0] ?? "";
    const adminBody = (await adminSignup.json()) as { user: { id: string } };
    expect(adminCookie).toBeTruthy();

    const adminMembership = await testEnv.DB.prepare(
      'SELECT "organizationId" FROM "member" WHERE "userId" = ?'
    )
      .bind(adminBody.user.id)
      .first<{ organizationId: string }>();
    expect(adminMembership?.organizationId).toBeTruthy();
    const orgId = adminMembership!.organizationId;

    // 2. Sign up a second user and add them as a plain "member" of the same company
    const memberSignup = await SELF.fetch("http://localhost/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost" },
      body: JSON.stringify({
        name: "SSO Member",
        email: "sso-member@acme-sso.test",
        password: "super-secret-password-123",
      }),
    });
    expect(memberSignup.status).toBe(200);
    const memberCookie = memberSignup.headers.get("set-cookie")?.split(";")[0] ?? "";
    const memberBody = (await memberSignup.json()) as { user: { id: string } };

    await testEnv.DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)'
    )
      .bind(`mem-sso-${crypto.randomUUID().slice(0, 8)}`, orgId, memberBody.user.id, "member", new Date().toISOString())
      .run();

    const providerPayload = {
      providerId: "acme-oidc",
      issuer: "https://idp.acme-sso.test",
      domain: "acme-sso.test",
      organizationId: orgId,
      oidcConfig: {
        clientId: "acme-client-id",
        clientSecret: "acme-client-secret",
        authorizationEndpoint: "https://idp.acme-sso.test/oauth2/authorize",
        tokenEndpoint: "https://idp.acme-sso.test/oauth2/token",
        jwksEndpoint: "https://idp.acme-sso.test/oauth2/jwks",
        discoveryEndpoint: "https://idp.acme-sso.test/.well-known/openid-configuration",
        skipDiscovery: true,
      },
    };

    // 3. A plain member cannot register an SSO provider for the company (403)
    const memberAttempt = await SELF.fetch("http://localhost/api/auth/sso/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        Cookie: memberCookie,
      },
      body: JSON.stringify(providerPayload),
    });
    expect(memberAttempt.status).toBe(403);

    // 4. The company admin registers the OIDC provider (200)
    const registerRes = await SELF.fetch("http://localhost/api/auth/sso/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        Cookie: adminCookie,
      },
      body: JSON.stringify(providerPayload),
    });
    expect(registerRes.status).toBe(200);

    // 5. Staff enters their work email in /login SSO form -> redirects to company IdP
    const form = new FormData();
    form.set("action", "sso");
    form.set("email", "employee@acme-sso.test");
    const ssoLoginRes = await SELF.fetch("http://localhost/login", {
      method: "POST",
      body: form,
      redirect: "manual",
    });
    expect(ssoLoginRes.status).toBe(302);
    const location = ssoLoginRes.headers.get("Location") ?? "";
    expect(location).toContain("https://idp.acme-sso.test/oauth2/authorize");
    expect(location).toContain("client_id=acme-client-id");

    // 6. Unknown domain returns an HTML error without redirecting
    const badForm = new FormData();
    badForm.set("action", "sso");
    badForm.set("email", "someone@unregistered.test");
    const badRes = await SELF.fetch("http://localhost/login", {
      method: "POST",
      body: badForm,
      redirect: "manual",
    });
    expect(badRes.status).toBe(200);
    expect(await badRes.text()).toContain("No company SSO provider was found");
  });
});
