import { createMcpHandler } from "agents/mcp/server";
import { buildServer } from "./server";
import { setNotifier } from "./shared/notifications";

/**
 * Created once at module level. That matters for the list-changed notices:
 * the handler owns the in-process `subscriptions/listen` bus, and only a
 * stream open on this same handler instance can receive a notice. A handler
 * built per request would give each request its own bus and the notice would
 * go nowhere. See `shared/notifications.ts` for the full explanation.
 */
const handler = createMcpHandler(() => buildServer());
setNotifier(handler.notify);

export default {
  // `handler.fetch` serves one HTTP request. We wrap it rather than assigning
  // it directly because a Worker's `fetch` receives `env` and `ctx`, while the
  // handler only takes the request; bindings are read through
  // `cloudflare:workers`'s `env`, not through this argument.
  fetch(request: Request): Promise<Response> {
    return handler.fetch(request);
  },
} satisfies ExportedHandler<Env>;
