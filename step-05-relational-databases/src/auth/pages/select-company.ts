/**
 * /select-company — Pick a company after sign-in, before OAuth continues.
 *
 * Skipped when the user has exactly one active company (auto-selects and
 * continues). With more than one, shows a selection form. Submitting sets the
 * active organization via the adapter, then auto-submits a POST form to
 * /api/auth/oauth2/continue with { postLogin: true, oauth_query } so the
 * OAuth flow can complete.
 *
 * Membership is re-verified before setting the active organization.
 */

import type { Env } from "../index";
import { createAuth } from "../index";
import { appendSetCookies, extractSignedOAuthQuery, isSafeRedirectTarget } from "./oauth-query";

function escapeHtml(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function securityHeaders(): HeadersInit {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'; default-src 'self'",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Content-Type-Options": "nosniff",
  };
}

function page(title: string, body: string, status = 200): Response {
  return new Response(
    `<!DOCTYPE html><html><head><title>${escapeHtml(title)}</title>` +
      `<meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<style>body{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:2rem auto;max-width:520px;padding:0 1rem}` +
      `h1{font-size:1.25rem;margin-bottom:1rem}.card{border:1px solid #ddd;border-radius:8px;padding:1.5rem;margin:1rem 0}` +
      `.err{color:#c00;margin:.75rem 0;font-size:.9rem}` +
      `button{width:100%;padding:.7rem;border:none;border-radius:4px;font-size:1rem;cursor:pointer;margin:.5rem 0}` +
      `button.primary{background:#1a73e8;color:#fff}button.primary:hover{background:#1557b0}` +
      `select{width:100%;padding:.6rem;border:1px solid #ccc;border-radius:4px;margin:.5rem 0}` +
      `.hint{font-size:.85rem;color:#666;margin:.5rem 0}</style></head><body>` +
      `<h1>Stockroom — ${escapeHtml(title)}</h1>${body}</body></html>`,
    { status, headers: securityHeaders() }
  );
}

export async function selectCompanyPage(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const oauthQuery = extractSignedOAuthQuery(url);

  const auth = createAuth(env)!;
  const authCtx = await auth.$context;

  // Get session from cookie
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    const loginTarget = oauthQuery ? `/login?${oauthQuery}` : "/login";
    return new Response(null, { status: 302, headers: { Location: loginTarget } });
  }

  // Get the user's memberships
  const memberships: any[] = await (authCtx.adapter as any).findMany({
    model: "member",
    where: [{ field: "userId", value: session.user.id }],
  });

  if (memberships.length === 0) {
    return page("No company", `<p>You are not a member of any company. Contact your administrator.</p>`);
  }

  // Single company: auto-select and continue the OAuth flow server-side.
  if (memberships.length === 1) {
    const orgId = memberships[0].organizationId;
    await (authCtx.adapter as any).update({
      model: "session",
      where: [{ field: "id", value: session.session.id }],
      update: { activeOrganizationId: orgId },
    });
    return continueOAuthFlow(request, env, auth, oauthQuery);
  }

  // Multiple companies: show selection form.
  if (request.method === "GET") {
    const orgs = await Promise.all(
      (memberships as any[]).map(async (m) => {
        const org: any = await (authCtx.adapter as any).findOne({
          model: "organization",
          where: [{ field: "id", value: m.organizationId }],
        });
        return { id: m.organizationId, name: org?.name ?? m.organizationId, role: m.role };
      })
    );

    const options = orgs
      .map((o: any) => `<option value="${escapeHtml(o.id)}">${escapeHtml(o.name)} (${escapeHtml(o.role)})</option>`)
      .join("");

    return page("Select Company", `
      <div class="card">
        <h2>Select your company</h2>
        <p class="hint">You belong to multiple companies. Choose one to connect to Stockroom.</p>
        <form method="POST">
          <input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}" />
          <label>Company</label>
          <select name="organizationId" required>${options}</select>
          <button type="submit" class="primary">Continue</button>
        </form>
      </div>
    `);
  }

  // POST: user selected a company.
  const formData = await request.formData();
  const orgId = String(formData.get("organizationId") ?? "");
  const bodyOAuthQuery = String(formData.get("oauth_query") ?? "");

  // CSRF: body oauth_query must match the signed query.
  if (!oauthQuery || bodyOAuthQuery !== oauthQuery) {
    return page("Invalid request", `<div class="err">Request verification failed.</div>`, 400);
  }

  // Verify the user is actually a member of the selected org.
  const member = memberships.find((m: any) => m.organizationId === orgId);
  if (!member) {
    return page("Access denied", `<div class="err">You are not a member of that company.</div>`, 403);
  }

  await (authCtx.adapter as any).update({
    model: "session",
    where: [{ field: "id", value: session.session.id }],
    update: { activeOrganizationId: orgId },
  });
  return continueOAuthFlow(request, env, auth, oauthQuery);
}

/**
 * Resume the OAuth flow server-side via POST /api/auth/oauth2/continue with
 * `{ postLogin: true, oauth_query }` (no inline <script> needed, 100% CSP-safe).
 */
async function continueOAuthFlow(
  request: Request,
  env: Env,
  auth: ReturnType<typeof createAuth>,
  oauthQuery: string
): Promise<Response> {
  if (!oauthQuery) {
    return new Response(null, { status: 302, headers: { Location: "/" } });
  }

  const continueUrl = new URL("/api/auth/oauth2/continue", env.BETTER_AUTH_URL);
  const res = await auth.handler(
    new Request(continueUrl.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: new URL(env.BETTER_AUTH_URL).origin,
        Cookie: request.headers.get("Cookie") ?? "",
      },
      body: JSON.stringify({
        postLogin: true,
        oauth_query: oauthQuery,
      }),
    })
  );

  if (!res.ok && res.status !== 302) {
    return page(
      "Sign-in could not continue",
      `<div class="err">Could not resume your sign-in session. Please try connecting again.</div>`,
      res.status
    );
  }

  let redirectTarget = res.headers.get("location") ?? "";
  if (!redirectTarget) {
    const data = (await res.json().catch(() => ({}))) as { url?: string; redirectURI?: string };
    redirectTarget = data.url ?? data.redirectURI ?? "";
  }
  if (!redirectTarget || !isSafeRedirectTarget(redirectTarget, env.BETTER_AUTH_URL)) {
    return page("Sign-in error", `<div class="err">Missing redirect target from authorization server.</div>`, 500);
  }

  const headers = new Headers({ Location: redirectTarget });
  appendSetCookies(res.headers, headers);
  return new Response(null, { status: 302, headers });
}
