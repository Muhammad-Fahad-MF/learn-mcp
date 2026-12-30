import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { registerCompanyTools } from "./auth/tools";
import { registerCompanyPrompts } from "./company/prompts";
import { registerCompanyResources } from "./company/resources";
import { registerRetrievalTools } from "./retrieval/tools";
import { registerSalesTools } from "./sales/tools";
import { attachStockroomSkills } from "./skills/extension";
import { registerPlaybookTools } from "./skills/tools";
import { registerWidgetResources } from "./widgets/resources";
import type { TenantContext } from "./tenant/index";

/**
 * Build a fresh MCP server for one request.
 *
 * `createMcpHandler((ctx) => buildServer(ctx.authInfo))` calls this factory once
 * per HTTP request. `createProtectedMcpHandler` validates the Bearer JWT and
 * resolves ONE `TenantContext` ({ orgId, userId, role, tier, dbBinding, requestId })
 * from D1 before calling the MCP handler.
 *
 * Every tool, resource, prompt, and skill receives that single verified `tenant`
 * closure — never taking `orgId` or `userId` from tool input and never inspecting
 * `tenant.tier` inside tool logic.
 */
export function buildServer(authInfo?: AuthInfo): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-10-imperial-king42", version: "0.1.0" });
  const tenant = (authInfo?.extra?.tenant as TenantContext | undefined) ?? null;

  registerCompanyTools(server, tenant);
  registerPlaybookTools(server, tenant);
  registerSalesTools(server, tenant);
  registerRetrievalTools(server, tenant);
  registerCompanyResources(server, tenant);
  registerWidgetResources(server);
  registerCompanyPrompts(server, tenant);
  attachStockroomSkills(server, tenant);

  return server;
}
