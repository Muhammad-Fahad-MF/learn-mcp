# Good vs. bad MCP tool design

This compares the notes toolset in `src/index.ts` with the deliberately bad
counter-example in `bad-tool-example.ts`. It explains why the good version gets
called correctly more often.

## The two tools side by side

| | `get_note` (good, `src/index.ts`) | `do_stuff` (bad, `bad-tool-example.ts`) |
|---|---|---|
| **Name** | `get_note` — specific, verb + noun | `do_stuff` — vague, ambiguous |
| **Description** | Full sentence: what it does, what it returns, what it doesn't do | None |
| **Input schema** | `z.object({ id: z.string().min(1).max(128) })` — tight, required | `z.string()` — any string, no structure |
| **Read/write split** | Read-only tool; `delete_note` is a separate tool | Same tool does get *and* delete |
| **Annotations** | `readOnlyHint: true` | None |
| **Error handling** | Returns `isError: true` with recovery hint | Throws `new Error("unknown action")` |
| **Output** | `structuredContent` + text summary | Bare text |

## Why the good version gets called correctly more often

### 1. The description is the contract — it lands in Claude's context

Claude reads each tool's description *before* deciding whether to call it and
with what arguments. `get_note`'s description says exactly what it does ("Return
the full body of a single saved note by id"), what it returns ("title, body and
timestamps"), and what it *doesn't* do ("Does not create or modify anything").
That disambiguation prevents Claude from calling it when it means `delete_note`.

`do_stuff` has no description, so Claude has no basis for knowing when to use
it or what arguments to pass. It will either never call it, or call it with
nonsense arguments and hope for the best.

### 2. Tight schemas prevent bad calls

`get_note` requires `id` as a string of 1–128 characters. Zod validates this
before the handler runs, so Claude learns quickly that it must supply an id.
`do_stuff` accepts any string with no structure. Claude has to guess the format
(`{action: "get", id: "..."}` vs `"note-123"` vs something else), and most
guesses are wrong.

Per the build-mcp-server guidance, every constraint expressed in the schema is
one fewer thing that can go wrong at runtime: `.min(1).max(128)`, required
fields, and `.describe()` on every parameter.

### 3. Read and write operations are separate tools

`get_note` is read-only (`readOnlyHint: true`); `delete_note` is its own tool
marked `destructiveHint: true`. Claude can reason about them independently and
won't accidentally delete when it meant to read.

`do_stuff` conflates get and delete in one tool. The Anthropic Directory
explicitly rejects a single tool accepting both safe and unsafe operations —
documenting safe vs. unsafe in the description does not satisfy this.

### 4. Annotations guide host UX

`readOnlyHint: true` on `get_note` tells Claude Desktop / ChatGPT the call has
no side effects, so the host may auto-approve it without a confirmation dialog.
`destructiveHint: true` on `delete_note` triggers a confirmation. `do_stuff`
sets no annotations, so the host assumes the worst case and may prompt on every
call — or worse, run a destructive delete without confirming because it can't
tell.

### 5. Recoverable errors turn dead ends into next steps

`get_note` returns `isError: true` with text like "Note <id> not found. Use
list_notes to find valid note ids." That gives Claude a concrete recovery step.
`do_stuff` throws `new Error("unknown action")`, which crashes the transport
and leaves Claude with no way to recover.

### 6. Context-window economics

Every tool schema costs tokens every turn. `get_note` has one tight schema; a
server of 10–15 well-scoped tools like this stays lean. A server full of vague
catch-all tools like `do_stuff` forces Claude to re-read and re-parse loose
schemas constantly, degrading model performance.

## Bottom line

| Bad tool (`do_stuff`) | Good tool (`get_note`) |
|---|---|
| Claude must guess when to call it | Claude knows exactly when to call it |
| Claude must guess the argument format | Zod validates the exact argument shape |
| Same tool reads *and* deletes | Read and delete are separate tools |
| No confirmation guidance | Host knows it's read-only vs. destructive |
| Throws — no recovery path | Returns `isError` with a hint to retry differently |

The good tool gets called correctly more often because its **name, description,
schema, annotations, and error behavior** all work together to tell Claude
precisely what the tool does, when to use it, what arguments it needs, and how
to recover when something goes wrong.
