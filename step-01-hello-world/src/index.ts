import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const handler = createMcpHandler(() => {
  const server = new McpServer({ name: "learn-mcp-step-01-imperial-king42", version: "0.1.0" });

  server.registerTool(
    "greet",
    {
      description: "Return a friendly greeting for the given name.",
      inputSchema: {
        name: z.string().min(1).describe("Name to greet"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => ({
      content: [{ type: "text", text: `Hello, ${name}!` }],
    })
  );

  server.registerTool(
    "get_time",
    {
      description: "Return the current time in the given IANA timezone (default UTC).",
      inputSchema: {
        timezone: z.string().optional().describe("IANA timezone, e.g. Asia/Karachi"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      const now = new Date().toLocaleString("en-US", {
        timeZone: tz,
        hour12: false,
      });
      return { content: [{ type: "text", text: `Current time in ${tz}: ${now}` }] };
    }
  );

  return server;
});

export default { fetch: handler.fetch };
