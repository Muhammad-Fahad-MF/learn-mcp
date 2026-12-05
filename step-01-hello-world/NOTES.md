# Step 01 Notes

Live MCP URL: [https://learn-mcp-01.imperial-king.workers.dev/mcp](https://learn-mcp-01.imperial-king.workers.dev/mcp)

## Error encounter

`npm install` failed because `^0.0.100` versions don't exist for `@cloudflare/vitest-plugin`, `agents`, and `@modelcontextprotocol/server` — confirmed latest versions with `npm view <pkg> version` and pinned them (`@cloudflare/vitest-plugin ^1.10.3`, `agents ^0.35.0`, `@modelcontextprotocol/server ^2.4.0`). The import `@modelcontextprotocol/server/mcp.js` doesn't exist; `McpServer` and `createMcpHandler` are both exported from the package root, confirmed by reading `node_modules/@modelcontextprotocol/server/dist/*.d.ts`. Added `skipLibCheck: true` to `tsconfig.json` to resolve `@types/node` vs `worker-configuration.d.ts` Web API duplicate-identifier conflicts.

I included instructions in CLAUDE.local.md to avoid these errors again in the future.

## How to run

- `npm install` — install dependencies
- `npm run dev` — start local Worker at http://localhost:8787/mcp
- `npm run typecheck` — run `wrangler types && tsc`
- `npm test` — run vitest stateless concurrency test
- `npm run deploy` — deploy to Cloudflare Workers

## Practice: 
1 X (Unanswered), 2 D, 3 A, 4 C, 5 A, 6 C, 7 B, 8 D, 9 B, 10 C
Got (9/10). But I didn't understand the first MCQ, so I asked antigravity about it, and it explained that MCPServer() is a module that shares same memory for multiple users so call A may return Call B result or vice versa. At first, it was hard to digest as I have built event loops in C++ using poll() but then antigravity made me realize that without createMcpHandler(), worker won't use different module for each request. 

## Reflection
- What I learned: I learned about Cloudflare Workers (wrangler), how these work, how to deploy them, and how to test the worker.
- What was hard and how I got past it: Checking ChatGPT for tool use was little difficult, as It was using its own get_time tool. So I had to mention the plugin for it to use.
- What I will learn next on my own: I will learn how to write good descriptions for tools, so that models can use them without confusing it to others.