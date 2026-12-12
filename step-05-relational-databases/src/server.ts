import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { registerCompanyTools } from "./auth/tools";
import type { TenantContext } from "./auth/tenant";
import { registerSalesTools } from "./sales/tools";

/**
 * Build a fresh MCP server for one request.
 *
 * `createMcpHandler((ctx) => buildServer(ctx.authInfo))` calls this factory once
 * per HTTP request. The `authInfo` (validated by requireMcpAuth) carries the
 * resolved tenant in `authInfo.extra.tenant`. We close over that tenant so every
 * tool callback scopes data to the correct company and user — never from tool
 * arguments.
 *
 * Nothing about a request is kept between calls: each `buildServer` call creates
 * a fresh `McpServer` with fresh tool closures. Auth lives in D1; business data
 * moves to Neon Postgres.
 */
export function buildServer(authInfo?: AuthInfo): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-05-imperial-king42", version: "0.1.0" });
  const tenant = (authInfo?.extra?.tenant as TenantContext | undefined) ?? null;

  registerCompanyTools(server, tenant);
  registerSalesTools(server, tenant);

  return server;
}
