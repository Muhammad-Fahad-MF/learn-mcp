/**
 * /login — Sign In and Sign Up (email + password).
 *
 * GET renders both forms. POST forwards to Better Auth's email endpoints with
 * a callbackURL that returns to /select-company (or /login on error) carrying
 * the signed oauth_query so the OAuth flow can continue after sign-in.
 *
 * All dynamic values are HTML-escaped. Security headers: X-Frame-Options: DENY,
 * CSP frame-ancestors 'none'.
 */

import type { Env } from "../index";
import { createAuth } from "../index";
import {
  appendSetCookies,
  extractSignedOAuthQuery,
  isSafeRedirectTarget,
  sanitizeRelativeRedirect,
} from "./oauth-query";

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

function page(title: string, body: string): Response {
  return new Response(
    `<!DOCTYPE html><html><head><title>${escapeHtml(title)}</title>` +
      `<meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<style>body{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:2rem auto;max-width:440px;padding:0 1rem}` +
      `h1{font-size:1.25rem;margin-bottom:1rem}.card{border:1px solid #ddd;border-radius:8px;padding:1.5rem;margin:1rem 0}` +
      `label{display:block;margin:.75rem 0 .25rem;font-weight:600}` +
      `input{width:100%;padding:.6rem;border:1px solid #ccc;border-radius:4px;box-sizing:border-box}` +
      `button{width:100%;padding:.7rem;border:none;border-radius:4px;background:#111;color:#fff;font-size:1rem;cursor:pointer}` +
      `button:hover{background:#333}.err{color:#c00;margin:.75rem 0;font-size:.9rem}` +
      `.sep{text-align:center;margin:.75rem 0;font-size:.85rem;color:#666}` +
      `.sep::before,.sep::after{content:"";display:inline-block;width:35%;height:1px;background:#ccc;vertical-align:middle}` +
      `a{color:#1a73e8;text-decoration:none}a:hover{text-decoration:underline}` +
      `.btn-alt{background:#f5f5f5;color:#111;border:1px solid #ccc}` +
      `.btn-alt:hover{background:#e8e8e8}</style></head><body>` +
      `<h1>Stockroom — ${escapeHtml(title)}</h1>${body}</body></html>`,
    { headers: securityHeaders() }
  );
}

function buildQuerySuffix(oauthQuery: string, redirect: string): string {
  const parts: string[] = [];
  if (oauthQuery) parts.push(`oauth_query=${encodeURIComponent(oauthQuery)}`);
  if (redirect) parts.push(`redirect=${encodeURIComponent(redirect)}`);
  return parts.length > 0 ? `&amp;${escapeHtml(parts.join("&"))}` : "";
}

export async function loginPage(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const oauthQuery = extractSignedOAuthQuery(url);
  const redirectParam = sanitizeRelativeRedirect(url.searchParams.get("redirect"));
  const error = url.searchParams.get("error") ?? undefined;
  const querySuffix = buildQuerySuffix(oauthQuery, redirectParam);

  if (request.method === "GET") {
    const isSignup = url.searchParams.get("action") === "signup";
    const emailValue = url.searchParams.get("email") ?? "";
    const nameValue = url.searchParams.get("name") ?? "";

    const form = `
      <div class="card">
        <h2>${isSignup ? "Create account" : "Sign in"}</h2>
        ${error ? `<div class="err">${escapeHtml(error)}</div>` : ""}
        <form method="POST" action="/login?action=${isSignup ? "signup" : "signin"}${querySuffix}">
          <input type="hidden" name="action" value="${isSignup ? "signup" : "signin"}" />
          <input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}" />
          <input type="hidden" name="redirect" value="${escapeHtml(redirectParam)}" />
          ${!isSignup ? "" : `<label>Full name</label><input type="text" name="name" value="${escapeHtml(nameValue)}" placeholder="Your full name" required />`}
          <label>Email address</label>
          <input type="email" name="email" value="${escapeHtml(emailValue)}" placeholder="you@company.com" required />
          <label>Password (min 8 chars)</label>
          <input type="password" name="password" placeholder="••••••••" minlength="8" required />
          <button type="submit">${isSignup ? "Create account" : "Sign in"}</button>
        </form>
        <div class="sep">or</div>
        <p>
          ${isSignup ? "Already have an account?" : "Don't have an account?"}
          <a href="/login?action=${isSignup ? "signin" : "signup"}${querySuffix}">
            ${isSignup ? "Sign in" : "Create account"}
          </a>
        </p>
      </div>
      <div class="card">
        <h2>Sign in with your company (SSO)</h2>
        <p><small>If your company registered an OIDC or SAML identity provider (such as Okta or Microsoft Entra ID), enter your work email or company domain.</small></p>
        <form method="POST" action="/login?action=sso${querySuffix}">
          <input type="hidden" name="action" value="sso" />
          <input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}" />
          <input type="hidden" name="redirect" value="${escapeHtml(redirectParam)}" />
          <label>Work email or company domain</label>
          <input type="text" name="email" value="${escapeHtml(emailValue)}" placeholder="you@company.com" required />
          <button type="submit" class="btn-alt">Sign in with company SSO</button>
        </form>
      </div>
      <p><small>Creating an account sets up your personal company with admin role. Company SSO assigns you your company's member role by default.</small></p>
    `;
    return page(isSignup ? "Sign Up" : "Sign In", form);
  }

  // POST: forward credentials or SSO request server-side to Better Auth (never echo passwords into HTML).
  const formData = await request.formData();
  const rawAction = String(formData.get("action") ?? "signin");
  const effectiveOAuthQuery = oauthQuery || String(formData.get("oauth_query") ?? "");
  const effectiveRedirect =
    redirectParam || sanitizeRelativeRedirect(String(formData.get("redirect") ?? ""));
  const backSuffix = buildQuerySuffix(effectiveOAuthQuery, effectiveRedirect);
  const nextPath = effectiveOAuthQuery
    ? `/select-company?${effectiveOAuthQuery}`
    : effectiveRedirect || "/";

  // --- Company SSO branch (OIDC / SAML 2.0) ---
  if (rawAction === "sso") {
    const identifier = String(formData.get("email") ?? "").trim().toLowerCase();
    if (!identifier) {
      return page(
        "Sign In",
        `<div class="err">Please enter your work email or company domain.</div>` +
          `<a href="/login?action=signin${backSuffix}">Back</a>`
      );
    }

    const ssoPayload: Record<string, unknown> = identifier.includes("@")
      ? { email: identifier, callbackURL: nextPath }
      : { domain: identifier, callbackURL: nextPath };
    if (effectiveOAuthQuery) {
      ssoPayload.oauth_query = effectiveOAuthQuery;
    }

    const ssoEndpoint = new URL("/api/auth/sign-in/sso", env.BETTER_AUTH_URL);
    const auth = createAuth(env);
    const ssoRes = await auth.handler(
      new Request(ssoEndpoint.toString(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: new URL(env.BETTER_AUTH_URL).origin,
        },
        body: JSON.stringify(ssoPayload),
      })
    );

    if (!ssoRes.ok) {
      return page(
        "Sign In",
        `<div class="err">No company SSO provider was found for that email or domain.</div>` +
          `<a href="/login?action=signin${backSuffix}">Try again</a>`
      );
    }

    const data = (await ssoRes.json().catch(() => ({}))) as { url?: string };
    if (!data.url || !isSafeRedirectTarget(data.url, env.BETTER_AUTH_URL)) {
      return page(
        "Sign In",
        `<div class="err">Company SSO sign-in could not be started.</div>` +
          `<a href="/login?action=signin${backSuffix}">Try again</a>`
      );
    }

    const headers = new Headers({ Location: data.url });
    appendSetCookies(ssoRes.headers, headers);
    return new Response(null, { status: 302, headers });
  }

  // --- Email + password branch ---
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  const name = String(formData.get("name") ?? "").trim();
  const isSignup = rawAction === "signup";
  const safeAction = isSignup ? "signup" : "signin";

  if (!email || password.length < 8 || !email.includes("@")) {
    return page(
      isSignup ? "Sign Up" : "Sign In",
      `<div class="err">Please enter a valid email and password (min 8 chars).</div>` +
        `<a href="/login?action=${safeAction}${backSuffix}">Back</a>`
    );
  }

  const endpoint = new URL(
    `/api/auth/${isSignup ? "sign-up" : "sign-in"}/email`,
    env.BETTER_AUTH_URL
  );
  const payload: Record<string, unknown> = isSignup
    ? { email, password, name: name || email }
    : { email, password };
  if (effectiveOAuthQuery) {
    payload.oauth_query = effectiveOAuthQuery;
  }

  const auth = createAuth(env);
  const authRes = await auth.handler(
    new Request(endpoint.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: new URL(env.BETTER_AUTH_URL).origin,
      },
      body: JSON.stringify(payload),
    })
  );

  if (!authRes.ok && authRes.status !== 302) {
    return page(
      isSignup ? "Sign Up" : "Sign In",
      `<div class="err">Sign-in failed. Check your email and password and try again.</div>` +
        `<a href="/login?action=${safeAction}${backSuffix}">Try again</a>`
    );
  }

  // When oauth_query was passed, Better Auth's after-hook continues the OAuth
  // flow automatically and returns { redirect: true, url: "/consent?..." } (or
  // /select-company?... or the client callback URL).
  let redirectTarget = authRes.headers.get("location") ?? "";
  if (!redirectTarget) {
    const data = (await authRes.json().catch(() => ({}))) as { url?: string; redirectURI?: string };
    redirectTarget = data.url ?? data.redirectURI ?? "";
  }
  if (!redirectTarget || !isSafeRedirectTarget(redirectTarget, env.BETTER_AUTH_URL)) {
    redirectTarget = effectiveRedirect || "/";
  }

  const headers = new Headers({ Location: redirectTarget });
  appendSetCookies(authRes.headers, headers);

  return new Response(null, { status: 302, headers });
}
