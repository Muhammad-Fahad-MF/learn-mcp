## Permanent memory: package import rules

Before adding any dependency:

1. Run `npm view <pkg> version` to confirm the exact package name and latest published version — never guess.
2. Read `node_modules/<pkg>/dist/*.d.ts` to check the actual installed type declarations and exports before writing imports.
3. Never trust outdated tutorials or vendored skill references. Cloudflare's deprecated `McpAgent`, `@modelcontextprotocol/sdk` (v1), and subpath imports like `@modelcontextprotocol/server/mcp.js` are all things to avoid — verify against the installed `.d.ts` files first.

These rules were learned while scaffolding `step-01-hello-world`, where `agents/mcp/server` re-exports `createMcpHandler` from `@modelcontextprotocol/server`, and the MCP SDK v2 exports `McpServer` from the package root (no `./mcp.js` subpath exists).