/**
 * CORS preflight + security headers for /mcp.
 *
 * `src/mcp.ts` disables the agents built-in CORS (`corsOptions: false`) so that
 * preflight runs before auth. This module owns CORS instead.
 *
 * Allowlist:
 *   - No Origin header → native MCP clients (allowed)
 *   - http://localhost:* and http://127.0.0.1:* → MCP Inspector
 *   - https://claude.ai, https://chatgpt.com → browser-based clients
 *   - The Worker's own origin → same-origin calls
 *
 * Never `*` when a browser Origin is present.
 */

import type { Env } from "./index";

export function allowedOrigins(env: Env): string[] {
  const workerOrigin = new URL(env.BETTER_AUTH_URL).origin;
  return [
    "https://claude.ai",
    "https://chatgpt.com",
    workerOrigin,
  ];
}

export function isAllowedOrigin(origin: string | null, env: Env): boolean {
  if (!origin) return true; // no Origin → native client
  const list = allowedOrigins(env);
  if (list.includes(origin)) return true;
  // localhost / 127.0.0.1 on any port (MCP Inspector)
  if (/^http:\/\/localhost:\d+$/.test(origin)) return true;
  if (/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) return true;
  return false;
}

export function resolveAllowOrigin(origin: string | null, env: Env): string | null {
  if (!origin) return null;
  if (!isAllowedOrigin(origin, env)) return null;
  return origin;
}

/** CORS preflight response for OPTIONS requests. */
export function corsPreflight(request: Request, env: Env): Response | null {
  const origin = request.headers.get("Origin");
  if (!isAllowedOrigin(origin, env)) {
    return new Response(null, { status: 403, statusText: "Origin not allowed" });
  }

  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, Accept, MCP-Protocol-Version, mcp-session-id, Mcp-Method, Mcp-Name",
    "Access-Control-Expose-Headers": "WWW-Authenticate, MCP-Protocol-Version, mcp-session-id",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
  }

  return new Response(null, { status: 204, headers });
}

/** Add CORS (for allowlisted browser origins) + security headers to every response. */
export function addCorsAndSecurityHeaders(
  response: Response,
  origin: string | null,
  env: Env
): Response {
  const headers = new Headers(response.headers);
  const allowOrigin = resolveAllowOrigin(origin, env);

  if (allowOrigin) {
    headers.set("Access-Control-Allow-Origin", allowOrigin);
    headers.set(
      "Access-Control-Expose-Headers",
      "WWW-Authenticate, MCP-Protocol-Version, mcp-session-id"
    );
  }
  headers.set("Vary", "Origin");

  // Security headers on every response
  headers.set("X-Frame-Options", "DENY");
  if (!headers.has("Content-Security-Policy")) {
    headers.set(
      "Content-Security-Policy",
      "frame-ancestors 'none'; default-src 'self'"
    );
  }
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("X-Content-Type-Options", "nosniff");

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
