/**
 * Route table for the `events` subsystem (Issue #9 item 5(a) rollout).
 * Covers `GET /api/events` (converted normally) and `GET /api/events/stream`
 * — the SSE surface `control/src/data/stream.ts` opens with a raw
 * `EventSource`, never through `jsonRequest`/`routeRequest`. It is included
 * here for completeness (so its path lives in exactly one place, like every
 * other endpoint) even though only `apiPath` — never `routeRequest` — is
 * ever called on it.
 *
 * This module ALSO owns the runtime-event subscription filter that rides on
 * the stream URL as `?runtime_events=...`. `EventSource` cannot set headers,
 * so the subscription has to travel in the query string; daemon, control
 * client and fleet re-broadcaster all read the grammar from here so the three
 * sides cannot drift.
 */

import { defineRoute } from "./api-routes";
import type { NormalizedEventRecord } from "./sessions";
// Type-only (erased at runtime), so the `index.ts` -> here -> `index.ts` cycle
// never exists in emitted JS.
import type { SseDelta } from "./index";

/** Query-string key carrying the serialized runtime-event subscription. */
export const RUNTIME_EVENTS_QUERY_PARAM = "runtime_events";

/** Query shape `apiPath` encodes for the SSE stream URL. */
export type EventsStreamQuery = {
  [RUNTIME_EVENTS_QUERY_PARAM]?: string;
  scope?: "local" | "fleet";
};

export const EVENTS_ROUTES = {
  listEvents: defineRoute<
    void,
    { sessionId?: string; scope?: "local" },
    void,
    NormalizedEventRecord[]
  >("GET", "/api/events"),
  /** SSE stream — see module doc comment; never routed through jsonRequest/routeRequest. */
  eventsStream: defineRoute<void, EventsStreamQuery, void, unknown>("GET", "/api/events/stream"),
} as const;

/**
 * Which `runtime_event` deltas a stream connection wants.
 *
 * - `all`     — every session's runtime events (the pre-filter behavior, and
 *               the value every fail-open path resolves to).
 * - `none`    — no *subscribed* runtime events. This is NOT silence: the
 *               fleet-status runtime events (FLEET_STATUS_RUNTIME_EVENT_TYPES)
 *               are exempt from the filter, so turn/tool/child-work deltas keep
 *               arriving for every session, and the other 12 `SseDelta` kinds
 *               flow untouched. Nor does it stop the token stream — every
 *               `message_chunk` also reaches the client as its projected
 *               `event` NormalizedEventRecord, which carries the same text and
 *               is not filterable. What `none` removes is the duplicated
 *               runtime_event copy of that stream, not the stream itself.
 * - `sessions`— runtime events for exactly these session ids.
 */
export type RuntimeEventFilter =
  | { mode: "all" }
  | { mode: "none" }
  | { mode: "sessions"; sessionIds: ReadonlySet<string> };

export const RUNTIME_EVENT_FILTER_ALL: RuntimeEventFilter = { mode: "all" };
export const RUNTIME_EVENT_FILTER_NONE: RuntimeEventFilter = { mode: "none" };

const ALL_TOKEN = "all";
const NONE_TOKEN = "none";

/**
 * Cap on the serialized id list. Browsers and proxies disagree about the
 * maximum safe URL, and an `EventSource` URL cannot be retried with a body;
 * past this length `serializeRuntimeEventFilter` degrades to `all` rather
 * than emitting a URL that some hop might truncate into a *different, still
 * parseable* id list. Over-delivering is always safe; a truncated id list
 * silently drops a subscribed session's events.
 */
export const RUNTIME_EVENT_FILTER_MAX_SERIALIZED_LENGTH = 1800;

/** Build a `sessions` filter, collapsing an empty selection to `none`. */
export function runtimeEventFilterForSessions(sessionIds: Iterable<string>): RuntimeEventFilter {
  const ids = new Set<string>();
  for (const id of sessionIds) {
    if (id) ids.add(id);
  }
  if (ids.size === 0) return RUNTIME_EVENT_FILTER_NONE;
  return { mode: "sessions", sessionIds: ids };
}

/**
 * Serialize to the `runtime_events` query value.
 *
 * Comma is the separator, so an id that contains a comma — or that would not
 * survive the parser's trim — cannot be represented; rather than silently
 * losing that subscription we widen to `all`. Same for an over-long list.
 * Every degradation direction in this module is toward MORE data, never less.
 */
export function serializeRuntimeEventFilter(filter: RuntimeEventFilter): string {
  if (filter.mode === "all") return ALL_TOKEN;
  if (filter.mode === "none") return NONE_TOKEN;
  const ids = [...filter.sessionIds].filter((id) => id.length > 0);
  if (ids.length === 0) return NONE_TOKEN;
  if (ids.some((id) => id.includes(",") || id !== id.trim())) return ALL_TOKEN;
  const encoded = ids.join(",");
  if (encoded.length > RUNTIME_EVENT_FILTER_MAX_SERIALIZED_LENGTH) return ALL_TOKEN;
  return encoded;
}

/**
 * Query object for `apiPath(EVENTS_ROUTES.eventsStream, undefined, ...)`.
 * An `all` filter omits the param entirely, so the URL an unfiltered client
 * opens is byte-identical to the pre-filter one.
 */
export function runtimeEventFilterQuery(filter: RuntimeEventFilter): EventsStreamQuery {
  if (filter.mode === "all") return {};
  return { [RUNTIME_EVENTS_QUERY_PARAM]: serializeRuntimeEventFilter(filter) };
}

/**
 * Parse the `runtime_events` query value. FAILS OPEN: absent, empty, blank,
 * or anything that does not yield at least one usable id resolves to `all`,
 * so an older client that sends nothing — and any parse bug — behaves exactly
 * as the pre-filter daemon did.
 */
/**
 * Grammar note: `all` and `none` are the ONLY keywords. Any other word is taken as a
 * session id, so a misspelling like `?runtime_events=everything` subscribes to a session
 * named "everything" — i.e. nothing — rather than failing open. That is deliberate: a real
 * session id is not syntactically distinguishable from a typo'd keyword, and guessing at
 * typos would make the parser own an id format the daemon does not guarantee. The only
 * writer of this param is `serializeRuntimeEventFilter`; hand-typed URLs are debugging.
 */
export function parseRuntimeEventFilter(raw: string | null | undefined): RuntimeEventFilter {
  if (raw === null || raw === undefined) return RUNTIME_EVENT_FILTER_ALL;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return RUNTIME_EVENT_FILTER_ALL;
  const lowered = trimmed.toLowerCase();
  if (lowered === ALL_TOKEN) return RUNTIME_EVENT_FILTER_ALL;
  if (lowered === NONE_TOKEN) return RUNTIME_EVENT_FILTER_NONE;
  const ids = new Set<string>();
  for (const part of trimmed.split(",")) {
    const id = part.trim();
    if (id.length > 0) ids.add(id);
  }
  if (ids.size === 0) return RUNTIME_EVENT_FILTER_ALL;
  return { mode: "sessions", sessionIds: ids };
}

/**
 * Does `filter` carry this session's FULL (subscribed) runtime-event stream?
 *
 * Mirrors `deltaMatchesRuntimeEventFilter` minus the fleet-status exemption:
 * that exemption delivers a sparse trickle for every session, which is exactly
 * what "covered" must NOT mean — a caller asks this to decide whether it still
 * owes the session a backfill.
 *
 * Note the asymmetry with `parseRuntimeEventFilter`, which fails OPEN (an empty
 * query value means `all`). Coverage cannot be derived from a *missing* filter
 * the same way: a caller holding no filter yet is pre-connect, where nothing is
 * covered. Callers must decide that case before parsing.
 */
export function runtimeEventFilterCoversSession(
  filter: RuntimeEventFilter,
  sessionId: string,
): boolean {
  if (filter.mode === "all") return true;
  if (filter.mode === "none") return false;
  return filter.sessionIds.has(sessionId);
}

/** Daemon-side convenience: read the filter straight off a request URL. */
export function parseRuntimeEventFilterFromUrl(url: URL): RuntimeEventFilter {
  return parseRuntimeEventFilter(url.searchParams.get(RUNTIME_EVENTS_QUERY_PARAM));
}

/**
 * Should this delta be written to a connection holding `filter`?
 *
 * Only `runtime_event` is filterable; all other `SseDelta` kinds pass
 * unconditionally — they are low-volume control traffic the UI needs
 * regardless of which sessions are on screen.
 */
/**
 * RuntimeEvent types that every client needs for EVERY session, subscribed or not.
 *
 * `deriveSessionBucket` runs over the whole fleet list, and `summarizeRuntimeActivity`
 * reads exactly these four types to decide progress / idle / done — for sessions the user
 * has never opened. Filtering them by subscription would leave an unopened session showing
 * a stale bucket: child work still in progress rendering as "done", or a finished turn
 * stuck on "progress" for the full staleness window.
 *
 * Excluding them from the filter costs almost nothing. The volume this filter exists to
 * suppress is `message_chunk` — one per streaming content delta, tens per second per active
 * session. Turn boundaries, tool calls, and child-work transitions are orders of magnitude
 * rarer, so fleet-wide status stays exact while the firehose is still cut off.
 */
export const FLEET_STATUS_RUNTIME_EVENT_TYPES: ReadonlySet<string> = new Set([
  "approval_request",
  "approval_resolved",
  "approval_updated",
  "turn_started",
  "turn_finished",
  "tool_call",
  "child_work_status",
]);

export function deltaMatchesRuntimeEventFilter(
  delta: SseDelta,
  filter: RuntimeEventFilter,
): boolean {
  if (delta.kind !== "runtime_event") return true;
  if (filter.mode === "all") return true;
  if (FLEET_STATUS_RUNTIME_EVENT_TYPES.has(delta.event.type)) return true;
  if (filter.mode === "none") return false;
  return filter.sessionIds.has(delta.event.sessionId);
}
