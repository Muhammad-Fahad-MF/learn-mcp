// DELIBERATELY BADLY DESIGNED TOOL — DO NOT DEPLOY
// This is a teaching counter-example. It shows everything the build-mcp-server
// skill's tool-design guidance says NOT to do.
//
// Vague name, loose schema, no description, no annotations, does multiple
// unrelated things, throws on error instead of returning isError.

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadTool(server: McpServer) {
  server.registerTool(
    "do_stuff",                                // ← vague name: what stuff?
    {                                          // ← no title, no description
      inputSchema: z.string(),                 // ← loose schema: any string, no structure
    },
    async (raw) => {
      const input = raw as { action?: string; id?: string; body?: string }; // ← loose cast, no validation
      if (input.action === "get") {
        // reads from a global in-memory map (see why memory fails online)
        return { content: [{ type: "text", text: `got ${input.id}` }] };
      }
      if (input.action === "delete") {
        // destructive write masquerading as a general tool (read/write not split)
        return { content: [{ type: "text", text: `deleted ${input.id}` }] };
      }
      throw new Error("unknown action");       // ← throws instead of isError
    }
  );
}
