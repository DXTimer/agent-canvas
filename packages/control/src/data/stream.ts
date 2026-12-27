import type { NormalizedEventRecord, RuntimeEventFilter, SseDelta } from "@agent-canvas/shared";
import { runtimeEventFilterQuery } from "@agent-canvas/shared";
import { apiPath } from "@agent-canvas/shared/api-routes";
import { EVENTS_ROUTES } from "@agent-canvas/shared/api-routes";
import { sessionReadUrl } from "./session-read-url";
import { clearBrowserMemberCache, isBrowserPilot } from "../deployment/browser-access";

type LegacyHello = { type: "hello"; timestamp: string };

function isLegacyEvent(value: unknown): value is NormalizedEventRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    "sessionId" in value &&
    "type" in value &&
    "timestamp" in value
  );
}

export function parseSseDelta(raw: string): SseDelta | null {
  const parsed = JSON.parse(raw) as SseDelta | LegacyHello | NormalizedEventRecord;
  if (typeof parsed !== "object" || parsed === null) return null;
  if ("kind" in parsed) return parsed as SseDelta;
  if ("type" in parsed && parsed.type === "hello") {
    return { kind: "hello", timestamp: parsed.timestamp };
  }
  if (isLegacyEvent(parsed)) return { kind: "event", event: parsed };
  return null;
}

/** URL this client would open for `filter`. Exported for tests / diagnostics. */
export function eventStreamUrl(filter: RuntimeEventFilter): string {
  return sessionReadUrl(apiPath(EVENTS_ROUTES.eventsStream, undefined, runtimeEventFilterQuery(filter)));
}

/**
 * Open one SSE connection carrying an EXPLICIT runtime-event subscription.
 *
 * The filter is never implicit: every caller states which sessions' runtime
 * events it wants, so a client that tracks no timeline says so (`none`) rather
 * than inheriting the daemon's fail-open `all`. `runtimeEventFilterQuery`
 * still omits the runtime-event query param for `all`. The separate read-view
 * opt-in tells the daemon this client understands compact observation fences.
 */
export function openEventStream(
  filter: RuntimeEventFilter,
  onDelta: (delta: SseDelta) => void,
  onError: (error: Event) => void,
  onOpen?: () => void,
): EventSource | null {
  if (typeof EventSource === "undefined") return null;
  const source = new EventSource(eventStreamUrl(filter));
  source.onmessage = (event) => {
    const delta = parseSseDelta(event.data);
    if (delta?.kind === "deployment_access_changed") {
      source.close();
      if (isBrowserPilot()) clearBrowserMemberCache();
      // Reload discards session, artifact, approval and terminal caches together.
      window.location.reload();
      return;
    }
    if (delta) onDelta(delta);
  };
  source.onerror = onError;
  if (onOpen) source.onopen = onOpen;
  return source;
}
