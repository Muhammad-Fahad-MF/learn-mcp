import { createAuth, createProtectedMcpHandler, type Env } from "./auth/index";
import { handlePages } from "./auth/pages";
import { corsPreflight, addCorsAndSecurityHeaders, isAllowedOrigin } from "./auth/cors";

/**
 * Worker entry point. Routes every HTTP request:
 *
 * 1. OPTIONS → CORS preflight (no auth, runs first)
 * 2. /.well-known/* and /api/auth/* → Better Auth handler
 *    (covers protected-resource metadata and /api/auth/oauth2/*)
 * 3. /mcp → requireMcpAuth → tenant resolution → MCP server
 * 4. /login, /consent, /select-company, /invite, /accept-invitation → pages
 * 5. / → info page, else 404
 *
 * Every response gets CORS + security headers.
 */

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const origin = request.headers.get("Origin");

    // 1. CORS preflight — before any auth check
    if (request.method === "OPTIONS") {
      const preflight = corsPreflight(request, env);
      if (preflight) return addCorsAndSecurityHeaders(preflight, origin, env);
      return new Response(null, { status: 403, statusText: "Origin not allowed" });
    }

    // 2. Auth handler: protected-resource metadata + OAuth endpoints
    if (pathname.startsWith("/.well-known/") || pathname.startsWith("/api/auth/")) {
      const auth = createAuth(env)!;
      return addCorsAndSecurityHeaders(await auth.handler(request), origin, env);
    }

    // 3. Protected /mcp endpoint (enforce Origin allowlist before auth)
    if (pathname === "/mcp") {
      if (!isAllowedOrigin(origin, env)) {
        return new Response(null, { status: 403, statusText: "Origin not allowed" });
      }
      const protectedMcp = createProtectedMcpHandler(env);
      const response = await protectedMcp(request);
      return addCorsAndSecurityHeaders(response, origin, env);
    }

    // 4. Auth pages (no token required)
    return addCorsAndSecurityHeaders(await handlePages(request, env), origin, env);
  },
} satisfies ExportedHandler<Env>;
