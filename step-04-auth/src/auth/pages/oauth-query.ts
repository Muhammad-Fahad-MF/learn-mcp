/**
 * Shared helpers for Better Auth's signed OAuth query parameters on custom
 * auth pages (/login, /select-company, /consent).
 *
 * Better Auth redirects to `/login?<signed-params>`, `/select-company?<signed-params>`,
 * and `/consent?<signed-params>` where the entire query string (containing `sig`,
 * `exp`, `ba_iat`, `ba_param`, etc.) IS the `oauth_query` string expected in the
 * JSON body of `/api/auth/sign-in/email`, `/api/auth/sign-up/email`,
 * `/api/auth/sign-in/sso`, `/api/auth/oauth2/continue`, and `/api/auth/oauth2/consent`.
 *
 * When `/login` toggles between Sign In and Sign Up, we wrap the signed query
 * inside `?action=signup&oauth_query=<encoded>` so adding `action=signup` does
 * not alter the signed query string.
 */

export function extractSignedOAuthQuery(url: URL): string {
  const wrapped = url.searchParams.get("oauth_query");
  if (wrapped) return wrapped;
  if (url.searchParams.has("sig")) {
    return url.search.startsWith("?") ? url.search.slice(1) : url.search;
  }
  return "";
}

export function appendSetCookies(from: Headers, to: Headers): void {
  const getSetCookie = (from as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof getSetCookie === "function") {
    for (const cookie of getSetCookie.call(from)) {
      to.append("Set-Cookie", cookie);
    }
    return;
  }
  const single = from.get("set-cookie");
  if (single) to.append("Set-Cookie", single);
}

export function sanitizeRelativeRedirect(target: string | null | undefined): string {
  if (!target) return "";
  if (!target.startsWith("/") || target.startsWith("//") || target.startsWith("/\\")) {
    return "";
  }
  if (/[\r\n\0]/.test(target)) return "";
  try {
    const parsed = new URL(target, "https://example.invalid");
    if (parsed.origin !== "https://example.invalid") return "";
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "";
  }
}

export function isSafeRedirectTarget(target: string, baseURL: string): boolean {
  if (target.startsWith("/") && !target.startsWith("//")) return true;
  try {
    const parsed = new URL(target, baseURL);
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
