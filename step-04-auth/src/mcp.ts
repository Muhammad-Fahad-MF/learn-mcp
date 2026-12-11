import { createMcpHandler } from "agents/mcp/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { buildServer } from "./server";
import { setNotifier } from "./shared/notifications";

/**
 * Single module-level stateless MCP handler per Worker isolate.
 *
 * - `corsOptions: false`: CORS preflight and headers are owned by `src/index.ts`
 *   + `src/auth/cors.ts` so `OPTIONS` runs before auth.
 * - `allowedOriginHostnames: "*"`: `src/index.ts` enforces the Origin allowlist
 *   before forwarding to `/mcp`.
 * - `authInfo` is strictly pass-through: `createProtectedMcpHandler` verifies
 *   the Bearer token and resolves the tenant from D1 before calling `handleMcp`.
 */
const mcpHandler = createMcpHandler((ctx) => buildServer(ctx.authInfo), {
  route: "/mcp",
  corsOptions: false,
  allowedOriginHostnames: "*",
});

setNotifier(mcpHandler.notify);

export function handleMcp(request: Request, authInfo: AuthInfo): Promise<Response> {
  return mcpHandler.fetch(request, { authInfo });
}
