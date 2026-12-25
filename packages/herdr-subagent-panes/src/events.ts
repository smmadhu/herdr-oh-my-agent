import { log } from "./log";
import type { Mirrors } from "./mirrors";

export type PluginEvent = {
  id?: string;
  created?: number;
  type?: string;
  data?: Record<string, any>;
  properties?: Record<string, any>;
  location?: { directory?: string };
};

export const EVENT_TYPES = [
  "session.created",
  "session.renamed",
  "session.idle",
  "session.deleted",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
];

const MAX_SEEN = 4000;

// Every plugin instance receives the same server events. Handle each once, or
// a slow instance could replay an older state over a newer one.
export const createDeduper = () => {
  const seen = new Set<string>();
  return (event: PluginEvent, sessionId: string): boolean => {
    const key = event.id || (event.created && `${event.type}:${sessionId}:${event.created}`);
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    if (seen.size > MAX_SEEN) {
      for (const old of seen) {
        if (seen.size <= MAX_SEEN / 2) break;
        seen.delete(old);
      }
    }
    return true;
  };
};

/** Opening a pane is not awaited, so a slow herdr cannot hold up later events. */
export const handleEvent = (
  event: PluginEvent,
  mirrors: Mirrors,
  isNew: ReturnType<typeof createDeduper>,
): void => {
  const data = event.data ?? event.properties ?? {};
  const info = data.info ?? data;
  const sessionId: unknown =
    info.sessionID ?? data.sessionID ?? data.form?.sessionID ?? info.id;
  if (!event.type || typeof sessionId !== "string" || !isNew(event, sessionId)) return;

  const run = (task: Promise<void>) =>
    void task.catch((error) => log(`${event.type} failed: ${String(error).slice(0, 300)}`));

  switch (event.type) {
    case "session.created":
    case "session.renamed":
      return run(
        mirrors.sessionSeen(sessionId, {
          parentID: info.parentID,
          title: info.title,
          directory: info.location?.directory ?? info.directory ?? event.location?.directory,
        }),
      );
    case "session.execution.started":
      return run(mirrors.started(sessionId));
    case "session.execution.succeeded":
    case "session.execution.interrupted":
    case "session.idle":
      return mirrors.finished(sessionId, "done");
    case "session.execution.failed":
      return mirrors.finished(sessionId, "failed", data.error?.message ?? "failed");
    case "permission.asked":
      return mirrors.asked(sessionId, String(data.id));
    case "form.created":
      return mirrors.asked(sessionId, String(data.form?.id));
    case "permission.replied":
      return mirrors.answered(sessionId, String(data.requestID));
    case "form.replied":
    case "form.cancelled":
      return mirrors.answered(sessionId, String(data.id));
    case "session.deleted":
      return run(mirrors.deleted(sessionId));
  }
};
