# Step 00 Readiness Check Notes

## Tool Versions (from setup check)

| Tool | Version |
|------|---------|
| Node.js | v26.14.0 |
| npm | 12.0.2 |
| git | 2.54.0.windows.1 |
| Wrangler | 4.171.0 |

All tools present and Node.js meets the ≥ 24.22.1 requirement.

## Seven Checks

| Check | Passed? | What I read |
|-------|---------|-------------|
| 1. Git and GitHub | Passed | When I opened GitHub Desktop It automatically opened NOTES.md as it is newly created. And In it, I saw green lines with + at start to show what lines are added. |
| 2. The terminal | Passed | I read versions of all packages and utilities I needed. And I echoed an env variable in PowerShell, and when I closed it and opened a new tab, the variable was gone. |
| 3. Reading TypeScript | Passed | 1. it returns ok = false with message: "sku and a positive whole quantity are required" as we passed 2.5 in raw which our schema defined with zod rejects as quantity should be a whole number and positive. |
| 4. HTTP, JSON and APIs | Passed | Content Type Header contains application/json which means that the body of the HTTP response is of type json. In json body "default_branch" key contains "main". And if the repo didn't exist I would expect 404 HTTP code. |
| 5. SQL basics | Passed | Result will contain one ROW with name Karachi Foods and orders total of 500 (200 + 300). As JOIN combined both two tables(customers.id with orders.customer_id) and WHERE filtered out ROWS with less than 100. And then SUM(o.total) summed the orders total of same IDs. |
| 6. Keeping secrets safe | Passed | In gitignore, Line 11 contained .dev.vars which stops git from pushing the file to GitHub that contains secrets. In local, worker reads secrets from .dev.vars and In production it reads from `wrangler secret put NEON_URL`. And If a key is pushed on public repo, I will first revoke that key and make a new one. |
| 7. Working with Claude in a Claude project | Passed | The project learn-mcp opens in Claude, and it didn't commit or push. In plan mode, it only gave plan without any implementation. Claude with learn-mcp-server skill answered a remote streamable-HTTP MCP server that reaches both ChatGPT and Claude. Its reach is only D:/learn-mcp and its config folder, some skills, read/write permissions in these folders, shell commands and web search. And GitHub Desktop does not show any commits.  |

## Reflection

- What I learned: I learned wrangler secrete put command, MCP servers are built on streamable HTTP and how to read git diff in GitHub Desktop.
- What was hard and how I got past it: To be honest, nothing was hard. But I didn't have the slightest idea of what even is wrangler, so I got stuck at the command the worker will use to read secrete.
- What I will learn next on my own: I will learn Cloudflare Workers and Wrangler on my own.