import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { registerSummarizeNotesPrompt } from "./notes/prompt";
import { registerNotesResources } from "./notes/resources";
import { registerNotesTools } from "./notes/tools";
import type { TenantContext } from "./auth/tenant";

/**
 * Build a fresh MCP server for one request.
 *
 * `createMcpHandler((ctx) => buildServer(ctx.authInfo))` calls this factory once
 * per HTTP request. The `authInfo` (validated by requireMcpAuth) carries the
 * resolved tenant in `authInfo.extra.tenant`. We close over that tenant so every
 * tool and resource callback scopes data to the correct company and user — never
 * from tool arguments.
 *
 * Nothing about a request is kept between calls: each `buildServer` call creates
 * a fresh `McpServer` with fresh tool/resource closures. Notes live in KV.
 */
export function buildServer(authInfo?: AuthInfo): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-04-imperial-king42", version: "0.1.0" });
  const tenant = (authInfo?.extra?.tenant as TenantContext | undefined) ?? null;

  registerNotesTools(server, tenant);
  registerNotesResources(server, tenant);
  registerSummarizeNotesPrompt(server);

  return server;
}
