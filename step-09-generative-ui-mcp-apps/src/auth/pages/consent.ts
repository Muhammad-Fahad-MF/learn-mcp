/**
 * /consent — OAuth consent page.
 *
 * GET shows the client name, the selected company name (from the verified
 * session's activeOrganizationId), and the requested access.
 * POST forwards accept/deny + the signed oauth_query to Better Auth's
 * /api/auth/oauth2/consent endpoint.
 *
 * Hardened: HTML-escape all dynamic values, X-Frame-Options: DENY,
 * CSP frame-ancestors 'none', same-origin/relative redirect allowlist, and the
 * body oauth_query must match the signed query in the URL (CSRF protection).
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
      `button{padding:.7rem 1.5rem;border:none;border-radius:4px;font-size:1rem;cursor:pointer;margin:.5rem .5rem .5rem 0}` +
      `button.allow{background:#1a73e8;color:#fff}button.allow:hover{background:#1557b0}` +
      `button.deny{background:#f5f5f5;color:#111;border:1px solid #ccc}` +
      `button.deny:hover{background:#e8e8e8}</style></head><body>` +
      `<h1>Stockroom — ${escapeHtml(title)}</h1>${body}</body></html>`,
    { status, headers: securityHeaders() }
  );
}

export async function consentPage(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const oauthQuery = extractSignedOAuthQuery(url);

  if (request.method === "GET") {
    let clientName = "An application";
    const clientId = url.searchParams.get("client_id");
    if (clientId) {
      try {
        clientName = new URL(clientId).hostname;
      } catch {
        clientName = clientId;
      }
      try {
        const row = await env.DB.prepare('SELECT "name" FROM "oauthClient" WHERE "clientId" = ? LIMIT 1')
          .bind(clientId)
          .first<{ name: string | null }>();
        if (row?.name) clientName = row.name;
      } catch {
        // Fallback to hostname / clientId above.
      }
    }

    // Show which company the issued token will speak for.
    let companyLine = "";
    try {
      const auth = createAuth(env);
      const session = await auth.api.getSession({ headers: request.headers });
      const activeOrgId = (session?.session as { activeOrganizationId?: string } | undefined)
        ?.activeOrganizationId;
      if (activeOrgId) {
        const orgRow = await env.DB.prepare('SELECT "name" FROM "organization" WHERE "id" = ? LIMIT 1')
          .bind(activeOrgId)
          .first<{ name: string | null }>();
        const companyName = orgRow?.name ?? activeOrgId;
        companyLine = `<p>Selected company: <strong>${escapeHtml(companyName)}</strong> (this token will access only this company).</p>`;
      }
    } catch {
      // Non-fatal display enhancement.
    }

    return page("Authorize Access", `
      <div class="card">
        <h2>Authorize access to your Stockroom account</h2>
        <p><strong>${escapeHtml(clientName)}</strong> wants to connect to your Stockroom MCP server.</p>
        ${companyLine}
        <p>This will allow it to access your selected company's sales data, settings, and membership on your behalf.</p>
        <form method="POST">
          <input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}" />
          <button type="submit" name="accept" value="true" class="allow">Allow</button>
          <button type="submit" name="accept" value="false" class="deny">Deny</button>
        </form>
      </div>
    `);
  }

  // POST: forward consent decision server-side to Better Auth's POST endpoint.
  const formData = await request.formData();
  const accept = formData.get("accept") === "true";
  const scope = String(formData.get("scope") ?? "").trim();
  const bodyOAuthQuery = String(formData.get("oauth_query") ?? "");

  // CSRF: body oauth_query must match the signed query in the URL.
  if (!oauthQuery || bodyOAuthQuery !== oauthQuery) {
    return page("Invalid request", `<div class="err">The request could not be verified. Please start the connection again.</div>`, 400);
  }

  const auth = createAuth(env);
  const consentUrl = new URL("/api/auth/oauth2/consent", env.BETTER_AUTH_URL);
  const consentRes = await auth.handler(
    new Request(consentUrl.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: new URL(env.BETTER_AUTH_URL).origin,
        Cookie: request.headers.get("Cookie") ?? "",
      },
      body: JSON.stringify({
        accept,
        oauth_query: oauthQuery,
        ...(scope ? { scope } : {}),
      }),
    })
  );

  if (!consentRes.ok && consentRes.status !== 302) {
    return page("Consent failed", `<div class="err">Could not complete authorization. Please try connecting again.</div>`, consentRes.status);
  }

  let redirectTarget = consentRes.headers.get("location") ?? "";
  if (!redirectTarget) {
    const data = (await consentRes.json().catch(() => ({}))) as { redirectURI?: string; url?: string };
    redirectTarget = data.url ?? data.redirectURI ?? "";
  }
  if (!redirectTarget || !isSafeRedirectTarget(redirectTarget, env.BETTER_AUTH_URL)) {
    return page("Consent failed", `<div class="err">Missing redirect target from authorization server.</div>`, 500);
  }

  const headers = new Headers({ Location: redirectTarget });
  appendSetCookies(consentRes.headers, headers);

  return new Response(null, { status: 302, headers });
}
