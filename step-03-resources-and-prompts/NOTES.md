# Step 03 — Resources and Prompts: my notes

### Live MCP URL: https://learn-mcp-step-03.imperial-king.workers.dev/mcp

## What changed from step 2

- The four notes tools (`list_notes`, `get_note`, `create_note`, `delete_note`) are unchanged.
- Each note is also published as a **resource** at `note://<id>` through a `ResourceTemplate`, so `resources/list` returns every note and `resources/read` returns its text.
- One **prompt**, `summarize_notes`, takes an optional `tag` argument.
- `create_note` and `delete_note` now publish a `notifications/resources/list_changed` notice.
- The server uses the MCP SDK's `createMcpHandler` (`@modelcontextprotocol/server`) at module level. It serves both protocol eras and owns the `notify` bus for `subscriptions/listen`. `env` comes from `cloudflare:workers`, so each request still reads the `NOTES` KV namespace.

## Why the list-changed notice only reaches open `subscriptions/listen` streams on the same handler

`handler.notify.resourcesChanged()` does not broadcast to every client. It publishes an event on the in-process `subscriptions/listen` bus that belongs to **this handler instance**. Only a client that already holds a listen stream open on the same instance, and that opted in with `resourcesListChanged: true`, receives the notice.

That is fine for this step:

- It is a **freshness hint**, not a guarantee. A client that never listened, or that reconnects, simply calls `resources/list` again and gets the current list.
- In production a different Worker isolate is a different handler instance, so the notice would not cross isolates either. Any real "push to every client" design needs a shared bus (for example Queues, step 12, or Durable Objects, step 11), not in-memory state.

### Watch it arrive with two curl commands (`npm run dev`)

`subscriptions/listen` exists only in the 2026-07-28 revision, so the request must say so twice: in the `MCP-Protocol-Version` header and in the per-request `_meta` envelope. The `Mcp-Method` header must name the method, and `Mcp-Name` names the tool on a `tools/call`.

Terminal 1 — hold a listen stream open:

```bash
curl -N http://localhost:8787/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: subscriptions/listen" \
  --data '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "subscriptions/listen",
    "params": {
      "_meta": {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {}
      },
      "notifications": { "resourcesListChanged": true }
    }
  }'
```

Terminal 2 — create a note while the stream is open:

```bash
curl http://localhost:8787/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: tools/call" \
  -H "Mcp-Name: create_note" \
  --data '{
    "jsonrpc": "2.0",
    "id": 2,
    "method": "tools/call",
    "params": {
      "_meta": {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {}
      },
      "name": "create_note",
      "arguments": { "title": "Watch the list", "body": "created while listening" }
    }
  }'
```

Terminal 1 first prints an acknowledgement, then the change notice:

```
event: message
data: {"jsonrpc":"2.0","method":"notifications/subscriptions/acknowledged",...}

event: message
data: {"jsonrpc":"2.0","method":"notifications/resources/list_changed",...}
```

`delete_note` publishes the same notice. If Terminal 1 is started *after* the note is created it prints nothing, because there was no open stream at the moment of the change.

## Why prompts are rarely used today

Prompts are still in the 2026-07-28 spec and are **not deprecated**, but few servers ship them. The reason is that a prompt is only as useful as the host's UI for it:

- **The host decides whether to show it at all.** Some clients render a prompt picker or a slash menu; others expose nothing. The same prompt that works in Claude can be invisible in another client.
- **The host decides how it looks and runs.** The spec defines the prompt and its arguments, not the UI. Names, argument entry and rendering vary, so the prompt behaves differently from client to client.
- **Only a person can invoke it.** The model cannot decide a prompt is relevant and call it, so the user has to know the prompt exists before it helps.
- **It is a message template, not loaded knowledge.** `prompts/get` returns messages for one turn. A prompt cannot carry supporting files or instructions the model can load later on its own.

That is why the ecosystem leans on tools for actions and resources for data, and why this bootcamp keeps prompts to this one small example.

## How a skill served over MCP differs (step 10)

A **skill** is packaged know-how — instructions and optional files — that the **model** loads when a task needs it. It is served through the Skills over MCP extension (`skills/list`, `skills/get`, and files read with `resources/read`), addressed as `skill://` resources. Compared with `summarize_notes`:

| | Prompt (`summarize_notes`) | Skill over MCP (step 10) |
|---|---|---|
| **Who picks it** | The **user**, from the host's prompt UI | The **model**, when the task matches |
| **When it loads** | Only when the user invokes it | Mid-task, when the model decides it is relevant |
| **What it carries** | A one-turn message template | Instructions plus optional files, read as resources |
| **Across clients** | Depends on the host exposing prompts, and on its UI | Travelled as `skill://` and read with `resources/read`, so it works in any client that supports resources |
| **Reuse** | One canned prompt the user must remember | A procedure the model can apply again and again |

The last row is the point: a skill works better across clients because it travels over the **resource** mechanism, which clients already support, instead of depending on each host's prompt UI. And because the model loads it on demand, the user does not have to know it exists.

So in step 10 the `summarize_notes` prompt becomes a good candidate for a skill: "how to summarize notes" is a reusable procedure the model should load when it needs it, not a menu item a person has to remember.

## Feature review: is it a tool, a resource or a prompt?

The decision rule I used:

- **Tool** — the **model** chooses it and calls it with arguments; it can read or change state. This is the only primitive with side effects.
- **Resource** — **data at a stable address** that the **host or user** attaches or reads. The model does not choose to read a resource on its own.
- **Prompt** — a **message template** the **user** invokes, usually from a picker or slash menu.
- **Notification** — not a fourth primitive. It is a lifecycle signal about a capability (a list changed), sent to hosts that opted in.

### Tools (model-controlled)

| Feature | Primitive | Why |
|---|---|---|
| `list_notes` | Tool, read-only (`readOnlyHint: true`) | The model needs to discover note ids and pass a `limit`. That is a model decision with arguments. `resources/list` also enumerates notes, but it is host-driven and returns resource entries, not a limited, tool-shaped query the model can call. |
| `get_note` | Tool, read-only | The model needs a whole note mid-task by id. The same text exists at `note://<id>`, but the model cannot read a resource by itself; the host attaches it. `get_note` makes the body reachable even when the host does not attach resources. |
| `create_note` | Tool, write (`readOnlyHint: false`) | It changes state. Resources are read-only addresses and prompts are user-invoked templates, so a write can only be a tool. |
| `delete_note` | Tool, destructive (`destructiveHint: true`) | It removes data. The model must decide after listing ids, and the annotation warns the host this cannot be undone. No resource or prompt can carry a side effect. |

### Resources (host- or user-controlled)

| Feature | Primitive | Why |
|---|---|---|
| `note://<id>` (read) | Resource, `text/plain` | A note's body is fixed data at a stable URI. The host app or the person attaches it deliberately. A missing note raises `ResourceNotFoundError`; it is data, not an action. |
| `resources/list` (the template's `list` callback) | Resource discovery | It lets the host's resource picker show one entry per existing note (uri, title, description). Host-driven, not model-driven, so it belongs to the resource capability. |
| `notifications/resources/list_changed` | Resource lifecycle notification | After `create_note` or `delete_note` the set of resources changed. This tells opted-in hosts to refresh their list. It is the resource counterpart of `tools/list_changed` and `prompts/list_changed`, not a separate primitive. |

### Prompts (user-controlled)

| Feature | Primitive | Why |
|---|---|---|
| `summarize_notes` | Prompt, optional `tag` | A canned workflow a person picks. It returns one message template that tells the model to use `list_notes`/`get_note` and the `note://` resources. It is not a tool, because the model cannot choose it, and not a resource, because it is a procedure, not data. |

The deliberate design here is that one note is reachable **three ways**: through tools (the model asks), as a resource (the host or user attaches), and through a prompt (the user starts a workflow). That is the point of the step: to feel the difference. Later the surface can get leaner.

The rest of `src/` holds no MCP primitive. `model.ts` (record shape and URI/key helpers), `store.ts` (KV access), `shared/errors.ts`, `shared/notifications.ts`, `server.ts` and `index.ts` are plumbing that supports these features; none of them is registered as a tool, resource or prompt.

## What should move (and what should not)

- **Move `summarize_notes` to a skill in step 10.** It is the clearest candidate. A summary workflow is reusable know-how the model should load when a task needs it. A skill is served as a `skill://` resource through the Skills over MCP extension (and its files read with `resources/read`), so it works wherever resources work instead of depending on a host's prompt UI. See the comparison above.
- **Keep `get_note` for now; revisit it later.** It overlaps with `note://<id>`, but only because resources are opt-in and host-attached. If a client reliably attaches the resources the user selects, `get_note` becomes redundant. Until then, removing it would leave the model unable to read a body it knows the id of.
- **Keep `list_notes` even though `resources/list` overlaps.** The model cannot call `resources/list`; it can only call tools. Do not grow `list_notes` into a search tool, though: step 8 adds meaning-based retrieval, which should be a new `search_notes` tool rather than another option on this one.
- **Move the list-changed delivery off module memory when it has to cross isolates.** Today `resourcesChanged()` publishes on the in-process bus of one handler instance. That is fine as a freshness hint, but real fan-out belongs on Durable Objects (step 11) or Queues (step 12). This is an infrastructure move, not a change of primitive.
- **Do not move `create_note` or `delete_note`.** A side effect must stay a tool so the model chooses it and the host sees its annotations.
- **Do not move the note body out of a resource.** `note://<id>` is the canonical address other features build on (the dashboard in step 19, search results in step 8). Keep it a resource.
- **Do not turn the prompt into a tool.** That would hide the workflow from the user and give the model a schema to learn for something it should not decide alone. A skill is the right destination, not a tool.


## Client testing notes
- ChatGPT: Tools were working fine in ChatGPT, but prompts and resources are for some not supported by GPT. It's like OpenAI doesn't expose those endpoints to their model and even in UI/App. So ChatGPT users would have to rely on tools for everything as far as I know.

- Claude: Tools, prompts, and resources all are working fine and as expected in Claude. But the issue is that Claude loads resources once when we connect MCP to it, after that it does not update its list cache. But when I disconnect and reconnects the server, the list was updated. So this issue is on Anthropic, and everything working as expected from my side. And notification also not works for this issue as Claude calls list resources once at the start.


## How to run, test and deploy
- `npm install` — install dependencies
- `npm run dev` — start local Worker at http://localhost:8787/mcp
- `npm run typecheck` — run `wrangler types && tsc`
- `npm test` — run Vitest suite in Workers runtime
- `npm run deploy` — deploy to Cloudflare Workers

## Practice
1 A (Wrong), 2 A, 3 B, 4 C, 5 D, 6 A, 7 B, 8 C, 9 D, 10 B

Score: 9/10. I thought models can access any resource directly.

## Reflection

- What I learned: I learned about notifications, resources, and prompt in an MCP server.
- What was hard and how I got past it: Understanding how notifications works was hard for me and I learned that notifications only work for Client connected to that instance which has changed resources.
- What I will learn next on my own: I will learn how can I make notifications to reach the clients connected to every Worker Instance.
