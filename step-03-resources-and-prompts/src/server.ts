import { McpServer } from "@modelcontextprotocol/server";
import { registerSummarizeNotesPrompt } from "./notes/prompt";
import { registerNotesResources } from "./notes/resources";
import { registerNotesTools } from "./notes/tools";

/**
 * Build a fresh MCP server for one request.
 *
 * The module-level handler in `index.ts` calls this on every request, so
 * nothing about a request is kept here between calls. Notes live in KV and are
 * read through the request's `env` (see `notes/store.ts`).
 */
export function buildServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-03-imperial-king42", version: "0.1.0" });

  registerNotesTools(server);
  registerNotesResources(server);
  registerSummarizeNotesPrompt(server);

  return server;
}
