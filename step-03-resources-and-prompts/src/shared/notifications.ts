import type { ServerNotifier } from "@modelcontextprotocol/server";

/**
 * Bridge between the module-level handler and the tools that publish notices.
 *
 * The handler is created once in `index.ts`, but the tools are registered by
 * `buildServer()` on every request and must not import the entry module (that
 * would be a cycle). So the entry installs the handler's notifier here, once,
 * and the tools call `resourcesChanged()`.
 *
 * Why a notice only reaches some clients:
 *
 * `notifier.resourcesChanged()` does not broadcast to the world. It publishes
 * an event on the in-process `subscriptions/listen` bus that belongs to one
 * handler instance. Only a client that (a) holds a listen stream open on that
 * same instance and (b) opted in with `resourcesListChanged: true` receives it.
 *
 * That is fine for this step. The notice is a freshness hint, not a
 * guarantee: a client that was not listening, or that reconnects, simply calls
 * `resources/list` again and gets the current list. In production a different
 * Worker isolate is a different handler instance, so an in-memory notice would
 * not cross isolates either. Real fan-out needs a shared bus (Durable Objects
 * in step 11, Queues in step 12), not module memory.
 */
let notifier: ServerNotifier | undefined;

/** Called once by the Worker entry after the handler exists. */
export function setNotifier(next: ServerNotifier): void {
  notifier = next;
}

/** Publish `notifications/resources/list_changed` to every open listen stream
 *  that opted in. Safe to call when no stream is open (no-op). */
export function resourcesChanged(): void {
  notifier?.resourcesChanged();
}
