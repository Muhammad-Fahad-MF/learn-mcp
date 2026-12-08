  
### Live MCP URL: [Step 02 Worker](https://learn-mcp-step-02.imperial-king.workers.dev/mcp)

## What I built and choices I made
- Built 4 notes tools (`list_notes`, `get_note`, `create_note`, `delete_note`) backed by Cloudflare Workers KV (`NOTES` binding) instead of Worker memory, because Workers are stateless, so their memory vanishes after each call, but KV preserves the data between calls, so other worker call can retrieve what first worker put in the storage. 
- Added Zod input/output schemas, `structuredContent` + short text summaries, `readOnlyHint`/`destructiveHint` annotations, and `isError: true` recoverable errors.
- Kept `list_notes` simple with `limit` (no fake numeric offset, since KV is key-value/cursor-based and SQL pagination comes later).
- Compared good vs. messy tool design in `bad-tool-example.ts` and `GOOD-vs-BAD-TOOL-DESIGN.md`.

 ## How to run, test and deploy
- `npm install` — install dependencies
- `npm run dev` — start local Worker at http://localhost:8787/mcp
- `npm run typecheck` — run `wrangler types && tsc`
- `npm test` — run Vitest suite in Workers runtime
- `npm run deploy` — deploy to Cloudflare Workers

## Practice
1 B, 2 B (Wrong), 3 C, 4 D, 5 A, 6 B, 7 D, 8 A, 9 C, 10 D

Score: 9/10. I didn't know the threading by coordinator Claude Projects.

## Bug I encountered:
Initially I was returning result of tool in structuredContent which was working fine for GPT, but Claude wasn't reading it, Claude only content (which contained the text). So for over coming this I added fallback of including structuredContent result in content[0]. However, this fix will cause GPT users to burn double tokens, but this is the best solution so far while keeping structuredContent(Step's requirement).

## Reflection
- What I learned: I learned about Workers KVs which stores data, so that many workers can share same state, the data is identified by a unique ID.
- What was hard and how I got past it: Understanding how to implement KVs was quite new for me. But I found it very similar to redis, And AI helped me understand it.
- What I will learn next on my own: Worker KVs is a very good way to store data and to ensure all Workers share same state but KVs are not very reliable for fast changing data, and it also don't allow us various queries and Joins, so I will learn better way to store data for those purposes.

