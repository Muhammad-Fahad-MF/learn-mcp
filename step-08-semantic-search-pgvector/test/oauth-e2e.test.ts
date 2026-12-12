/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { beforeAll, describe, expect, it } from "vitest";
import { SELF, applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Env } from "../src/auth/index";

const testEnv = env as unknown as Env & { TEST_MIGRATIONS: any[] };

function parseBody(body: string): any {
  const trimmed = body.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return JSON.parse(trimmed);
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  if (!dataLine) throw new Error(`No JSON or SSE data line in: ${body}`);
  return JSON.parse(dataLine.slice("data: ".length));
}

async function mcpJson(method: string, params: Record<string, unknown>, token: string) {
  const res = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Host: "localhost",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: "1", method, params }),
  });
  if (res.status !== 200) {
    throw new Error(`mcpJson ${method} failed with ${res.status}: ${await res.text()}`);
  }
  return parseBody(await res.text());
}

function extractCookies(headers: Headers): string {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const list = typeof getSetCookie === "function" ? getSetCookie.call(headers) : [];
  const raw = list.length > 0 ? list : [headers.get("set-cookie") ?? ""].filter(Boolean);
  return raw.map((c) => c.split(";")[0]).filter(Boolean).join("; ");
}

async function makePkcePair(seed: string): Promise<{ codeVerifier: string; codeChallenge: string }> {
  const codeVerifier = `${seed}-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  const codeChallenge = Buffer.from(digest)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
  return { codeVerifier, codeChallenge };
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

describe("Full end-to-end OAuth browser flow (authorize -> /login -> /select-company -> /consent -> /token -> /mcp)", () => {
  it("completes DCR, PKCE authorize, /login signup, /consent Allow, /token exchange, and /mcp tool calls", async () => {
    const regRes = await SELF.fetch("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "E2E Claude Test",
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect([200, 201]).toContain(regRes.status);
    const client = (await regRes.json()) as { client_id: string };
    expect(client.client_id).toBeTruthy();

    const { codeVerifier, codeChallenge } = await makePkcePair("e2e-verifier");

    const authorizeUrl = new URL("http://localhost/api/auth/oauth2/authorize");
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", client.client_id);
    authorizeUrl.searchParams.set("redirect_uri", "https://claude.ai/api/mcp/auth_callback");
    authorizeUrl.searchParams.set("code_challenge", codeChallenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("state", "e2e-state-123");
    authorizeUrl.searchParams.set("scope", "openid profile email offline_access");
    authorizeUrl.searchParams.set("resource", "http://localhost/mcp");
    authorizeUrl.searchParams.set("prompt", "consent");

    const authzRes = await SELF.fetch(authorizeUrl.toString(), { redirect: "manual" });
    expect(authzRes.status).toBe(302);
    const loginLocation = authzRes.headers.get("Location") ?? "";
    expect(loginLocation).toContain("/login?");
    expect(loginLocation).toContain("sig=");

    const loginUrl = new URL(loginLocation, "http://localhost");
    const loginGetRes = await SELF.fetch(loginUrl.toString());
    expect(loginGetRes.status).toBe(200);
    const loginHtml = await loginGetRes.text();
    const signupHrefMatch = loginHtml.match(/href="(\/login\?action=signup[^"]+)"/);
    expect(signupHrefMatch).toBeTruthy();
    const signupPath = signupHrefMatch![1]!.replace(/&amp;/g, "&");
    expect(signupPath).toContain("oauth_query=");

    const signupForm = new FormData();
    signupForm.set("action", "signup");
    signupForm.set("name", "E2E User");
    signupForm.set("email", "e2e-oauth@example.com");
    signupForm.set("password", "super-secret-password-123");

    const signupPostRes = await SELF.fetch(new URL(signupPath, "http://localhost").toString(), {
      method: "POST",
      body: signupForm,
      redirect: "manual",
    });
    expect(signupPostRes.status).toBe(302);
    const cookieHeader = extractCookies(signupPostRes.headers);
    expect(cookieHeader).toBeTruthy();

    let nextLoc = signupPostRes.headers.get("Location") ?? "";
    expect(nextLoc).toBeTruthy();

    if (nextLoc.includes("/select-company")) {
      const selRes = await SELF.fetch(new URL(nextLoc, "http://localhost").toString(), {
        headers: { Cookie: cookieHeader },
        redirect: "manual",
      });
      expect(selRes.status).toBe(302);
      nextLoc = selRes.headers.get("Location") ?? "";
    }

    expect(nextLoc).toContain("/consent?");
    const consentUrl = new URL(nextLoc, "http://localhost").toString();
    const consentGetRes = await SELF.fetch(consentUrl, {
      headers: { Cookie: cookieHeader },
    });
    expect(consentGetRes.status).toBe(200);
    const consentHtml = await consentGetRes.text();
    expect(consentHtml).toContain("Selected company:");
    const hiddenOAuthQueryMatch = consentHtml.match(
      /name="oauth_query"\s+value="([^"]+)"/
    );
    expect(hiddenOAuthQueryMatch).toBeTruthy();
    const consentOAuthQuery = hiddenOAuthQueryMatch![1]!
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#039;/g, "'");

    const consentForm = new FormData();
    consentForm.set("oauth_query", consentOAuthQuery);
    consentForm.set("accept", "true");
    const consentPostRes = await SELF.fetch(consentUrl, {
      method: "POST",
      headers: { Cookie: cookieHeader },
      body: consentForm,
      redirect: "manual",
    });
    expect(consentPostRes.status).toBe(302);

    const callbackLocation = consentPostRes.headers.get("Location") ?? "";
    expect(callbackLocation.startsWith("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    const callbackUrl = new URL(callbackLocation);
    const code = callbackUrl.searchParams.get("code");
    expect(code).toBeTruthy();
    expect(callbackUrl.searchParams.get("state")).toBe("e2e-state-123");

    const tokenRes = await SELF.fetch("http://localhost/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        client_id: client.client_id,
        code_verifier: codeVerifier,
        resource: "http://localhost/mcp",
      }),
    });
    expect(tokenRes.status).toBe(200);
    const tokenBody = (await tokenRes.json()) as { access_token: string };
    expect(tokenBody.access_token).toBeTruthy();

    const members = await mcpJson(
      "tools/call",
      { name: "list_company_members", arguments: {} },
      tokenBody.access_token
    );
    expect(members.result?.isError).toBeFalsy();
    expect(members.result?.structuredContent?.members).toHaveLength(1);
    expect(members.result?.structuredContent?.members[0].role).toBe("admin");
    expect(members.result?.content?.[0]?.text).toContain("e2e-oauth@example.com");
  });

  it("enforces verified email on /accept-invitation before allowing invite acceptance", async () => {
    // 1. Admin signs up and creates an invitation
    const adminSignupForm = new FormData();
    adminSignupForm.set("action", "signup");
    adminSignupForm.set("name", "Admin Owner");
    adminSignupForm.set("email", "admin-inviter@example.com");
    adminSignupForm.set("password", "AdminPass123!");
    const adminSignupRes = await SELF.fetch("http://localhost/login?action=signup", {
      method: "POST",
      body: adminSignupForm,
      redirect: "manual",
    });
    expect(adminSignupRes.status).toBe(302);
    const adminCookies = extractCookies(adminSignupRes.headers);
    expect(adminCookies).toBeTruthy();

    const inviteForm = new FormData();
    inviteForm.set("email", "new-member@example.com");
    inviteForm.set("role", "member");
    const inviteRes = await SELF.fetch("http://localhost/invite", {
      method: "POST",
      headers: { Cookie: adminCookies },
      body: inviteForm,
    });
    expect(inviteRes.status).toBe(200);
    const inviteHtml = await inviteRes.text();
    const linkMatch = inviteHtml.match(/\/accept-invitation\?code=([^"&<\s]+)/);
    expect(linkMatch).toBeTruthy();
    const acceptPath = linkMatch![0];
    const inviteCode = linkMatch![1];

    // 2. Logged-out invitee is redirected to /login?redirect=...
    const unauthAcceptRes = await SELF.fetch(`http://localhost${acceptPath}`, {
      redirect: "manual",
    });
    expect(unauthAcceptRes.status).toBe(302);
    const loginLocation = unauthAcceptRes.headers.get("Location") ?? "";
    const loginUrl = new URL(loginLocation, "http://localhost");
    expect(loginUrl.pathname).toBe("/login");
    expect(loginUrl.searchParams.get("redirect")).toBe(acceptPath);

    // 3. Invitee signs up with email+password (emailVerified starts false because server sends no email)
    const signupUrl = new URL("/login", "http://localhost");
    signupUrl.searchParams.set("action", "signup");
    signupUrl.searchParams.set("redirect", acceptPath);
    const inviteeForm = new FormData();
    inviteeForm.set("action", "signup");
    inviteeForm.set("redirect", acceptPath);
    inviteeForm.set("name", "New Member");
    inviteeForm.set("email", "new-member@example.com");
    inviteeForm.set("password", "MemberPass123!");
    const inviteeSignupRes = await SELF.fetch(signupUrl.toString(), {
      method: "POST",
      body: inviteeForm,
      redirect: "manual",
    });
    expect(inviteeSignupRes.status).toBe(302);
    expect(inviteeSignupRes.headers.get("Location")).toBe(acceptPath);
    const inviteeCookies = extractCookies(inviteeSignupRes.headers);

    // 4. Before email is verified, /accept-invitation MUST refuse with 403
    const unverifiedRes = await SELF.fetch(`http://localhost${acceptPath}`, {
      headers: { Cookie: inviteeCookies },
    });
    expect(unverifiedRes.status).toBe(403);
    expect(await unverifiedRes.text()).toContain("not verified");

    // 5. Once the user's email is verified (e.g. via SSO/IdP or admin verification), acceptance succeeds
    await testEnv.DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "email" = ?')
      .bind("new-member@example.com")
      .run();

    const acceptGetRes = await SELF.fetch(`http://localhost${acceptPath}`, {
      headers: { Cookie: inviteeCookies },
    });
    expect(acceptGetRes.status).toBe(200);
    expect(await acceptGetRes.text()).toContain("Accept invitation");

    const acceptForm = new FormData();
    acceptForm.set("code", inviteCode!);
    acceptForm.set("accept", "true");
    const acceptPostRes = await SELF.fetch(`http://localhost${acceptPath}`, {
      method: "POST",
      headers: { Cookie: inviteeCookies },
      body: acceptForm,
    });
    expect(acceptPostRes.status).toBe(200);
    expect(await acceptPostRes.text()).toContain("joined");
  });

  it("lets a user in two companies pick each company in turn via /select-company without looping", async () => {
    // 1. Register a public OAuth client
    const regRes = await SELF.fetch("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Multi-Company Picker Test",
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    const client = (await regRes.json()) as { client_id: string };

    // 2. Sign up a user -> gets personal org #1, then add them to org #2
    const signupForm = new FormData();
    signupForm.set("action", "signup");
    signupForm.set("name", "Dual Company User");
    signupForm.set("email", "dual-company@example.com");
    signupForm.set("password", "DualPass123!");
    const signupRes = await SELF.fetch("http://localhost/login?action=signup", {
      method: "POST",
      body: signupForm,
      redirect: "manual",
    });
    expect(signupRes.status).toBe(302);
    const userCookies = extractCookies(signupRes.headers);

    const userRow = await testEnv.DB.prepare('SELECT "id" FROM "user" WHERE "email" = ?')
      .bind("dual-company@example.com")
      .first<{ id: string }>();
    const org1Row = await testEnv.DB.prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?')
      .bind(userRow!.id)
      .first<{ organizationId: string }>();
    const org1Id = org1Row!.organizationId;

    const org2Id = `dual-org-2-${crypto.randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    await testEnv.DB.prepare(
      'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)'
    )
      .bind(org2Id, "Second Distributor LLC", `second-dist-${org2Id}`, nowIso)
      .run();
    await testEnv.DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)'
    )
      .bind(`mem-dual-${org2Id}`, org2Id, userRow!.id, "member", nowIso)
      .run();

    // Helper: run a full authorize -> /select-company (pick targetOrg) -> /consent -> /token flow
    const connectAsCompany = async (targetOrgId: string, state: string): Promise<string> => {
      const { codeVerifier, codeChallenge } = await makePkcePair(`dual-${state}`);
      const authzUrl = new URL("http://localhost/api/auth/oauth2/authorize");
      authzUrl.searchParams.set("response_type", "code");
      authzUrl.searchParams.set("client_id", client.client_id);
      authzUrl.searchParams.set("redirect_uri", "https://claude.ai/api/mcp/auth_callback");
      authzUrl.searchParams.set("code_challenge", codeChallenge);
      authzUrl.searchParams.set("code_challenge_method", "S256");
      authzUrl.searchParams.set("state", state);
      authzUrl.searchParams.set("scope", "openid profile email offline_access");
      authzUrl.searchParams.set("resource", "http://localhost/mcp");
      authzUrl.searchParams.set("prompt", "consent");

      const authzRes = await SELF.fetch(authzUrl.toString(), {
        headers: { Cookie: userCookies },
        redirect: "manual",
      });
      expect(authzRes.status).toBe(302);
      const selectLoc = authzRes.headers.get("Location") ?? "";
      expect(selectLoc).toContain("/select-company?");

      const selectUrl = new URL(selectLoc, "http://localhost").toString();
      const selectGet = await SELF.fetch(selectUrl, { headers: { Cookie: userCookies } });
      expect(selectGet.status).toBe(200);
      const selectHtml = await selectGet.text();
      expect(selectHtml).toContain(org1Id);
      expect(selectHtml).toContain(org2Id);

      const qMatch = selectHtml.match(/name="oauth_query"\s+value="([^"]+)"/);
      expect(qMatch).toBeTruthy();
      const oauthQuery = qMatch![1]!.replace(/&amp;/g, "&");

      const pickForm = new FormData();
      pickForm.set("oauth_query", oauthQuery);
      pickForm.set("organizationId", targetOrgId);
      const pickPost = await SELF.fetch(selectUrl, {
        method: "POST",
        headers: { Cookie: userCookies },
        body: pickForm,
        redirect: "manual",
      });
      expect(pickPost.status).toBe(302);
      const afterPick = pickPost.headers.get("Location") ?? "";
      // Must proceed to /consent (NEVER loop back to /select-company!)
      expect(afterPick).not.toContain("/select-company");
      expect(afterPick).toContain("/consent?");

      const consentUrl = new URL(afterPick, "http://localhost").toString();
      const consentGet = await SELF.fetch(consentUrl, { headers: { Cookie: userCookies } });
      const consentHtml = await consentGet.text();
      const cqMatch = consentHtml.match(/name="oauth_query"\s+value="([^"]+)"/);
      const consentQuery = cqMatch![1]!.replace(/&amp;/g, "&");

      const consentForm = new FormData();
      consentForm.set("oauth_query", consentQuery);
      consentForm.set("accept", "true");
      const consentPost = await SELF.fetch(consentUrl, {
        method: "POST",
        headers: { Cookie: userCookies },
        body: consentForm,
        redirect: "manual",
      });
      expect(consentPost.status).toBe(302);
      const callbackUrl = new URL(consentPost.headers.get("Location") ?? "");
      const code = callbackUrl.searchParams.get("code")!;

      const tokenRes = await SELF.fetch("http://localhost/api/auth/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: "https://claude.ai/api/mcp/auth_callback",
          client_id: client.client_id,
          code_verifier: codeVerifier,
          resource: "http://localhost/mcp",
        }),
      });
      expect(tokenRes.status).toBe(200);
      return ((await tokenRes.json()) as { access_token: string }).access_token;
    };

    // Connect as Company 1, then reconnect as Company 2 — each token speaks strictly for the chosen company
    const token1 = await connectAsCompany(org1Id, "state-org1");
    const comp1 = await mcpJson("tools/call", { name: "list_my_companies", arguments: {} }, token1);
    expect(comp1.result?.structuredContent?.currentOrgId).toBe(org1Id);
    expect(comp1.result?.structuredContent?.companies).toHaveLength(2);

    const token2 = await connectAsCompany(org2Id, "state-org2");
    const comp2 = await mcpJson("tools/call", { name: "list_my_companies", arguments: {} }, token2);
    expect(comp2.result?.structuredContent?.currentOrgId).toBe(org2Id);
  });

  it("ignores unsafe external redirect targets on /login", async () => {
    const form = new FormData();
    form.set("action", "signup");
    form.set("redirect", "https://evil.example/phish");
    form.set("name", "Redirect Test");
    form.set("email", "redirect-safe@example.com");
    form.set("password", "SafePass123!");
    const res = await SELF.fetch(
      "http://localhost/login?action=signup&redirect=https%3A%2F%2Fevil.example%2Fphish",
      {
        method: "POST",
        body: form,
        redirect: "manual",
      }
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");
  });
});
