import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import type { SseDelta } from "./index";
import {
  deltaMatchesRuntimeEventFilter,
  EVENTS_ROUTES,
  parseRuntimeEventFilter,
  parseRuntimeEventFilterFromUrl,
  runtimeEventFilterCoversSession,
  RUNTIME_EVENT_FILTER_ALL,
  RUNTIME_EVENT_FILTER_MAX_SERIALIZED_LENGTH,
  RUNTIME_EVENT_FILTER_NONE,
  RUNTIME_EVENTS_QUERY_PARAM,
  runtimeEventFilterForSessions,
  runtimeEventFilterQuery,
  serializeRuntimeEventFilter,
  type RuntimeEventFilter,
} from "./api-routes-events";

/** Narrow to the `sessions` arm so tests can assert on the id set directly. */
function sessionIdsOf(filter: RuntimeEventFilter): string[] {
  if (filter.mode !== "sessions") {
    throw new Error(`expected a sessions filter, got "${filter.mode}"`);
  }
  return [...filter.sessionIds];
}

const EXPECTED_EVENTS_ROUTE_LITERALS = [
  ["GET", "/api/events"],
  ["GET", "/api/events/stream"],
] as const;

test("EVENTS_ROUTES has exactly the 2 method+path pairs the pre-migration daemon handler matched", () => {
  const actual = Object.values(EVENTS_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const expected = EXPECTED_EVENTS_ROUTE_LITERALS.map(
    ([method, path]) => `${method} ${path}`,
  ).sort();
  expect(actual).toEqual(expected);
  expect(Object.keys(EVENTS_ROUTES)).toHaveLength(2);
});

test("apiPath reproduces both static literals with no query", () => {
  expect(apiPath(EVENTS_ROUTES.listEvents, undefined)).toBe("/api/events");
  expect(apiPath(EVENTS_ROUTES.eventsStream, undefined)).toBe("/api/events/stream");
});

test("apiPath encodes the optional sessionId/scope query for listEvents", () => {
  expect(apiPath(EVENTS_ROUTES.listEvents, undefined, { sessionId: "s1" })).toBe(
    "/api/events?sessionId=s1",
  );
  expect(apiPath(EVENTS_ROUTES.listEvents, undefined, { scope: "local" })).toBe(
    "/api/events?scope=local",
  );
});

test("matchApiRoute rejects a method mismatch and distinguishes /api/events from /api/events/stream", () => {
  expect(matchApiRoute(EVENTS_ROUTES.listEvents, "POST", "/api/events")).toBeNull();
  expect(matchApiRoute(EVENTS_ROUTES.listEvents, "GET", "/api/events/stream")).toBeNull();
  expect(matchApiRoute(EVENTS_ROUTES.eventsStream, "GET", "/api/events")).toBeNull();
  const streamMatch = matchApiRoute(EVENTS_ROUTES.eventsStream, "GET", "/api/events/stream");
  expect(streamMatch).not.toBeNull();
  expect(Object.keys(streamMatch as unknown as object)).toEqual([]);
});

// --- runtime-event filter: parsing -----------------------------------------

test("an absent value parses to all — the back-compat path for a client that sends nothing", () => {
  expect(parseRuntimeEventFilter(undefined)).toEqual(RUNTIME_EVENT_FILTER_ALL);
  expect(parseRuntimeEventFilter(null)).toEqual(RUNTIME_EVENT_FILTER_ALL);
});

test("the explicit all/none keywords parse, case- and whitespace-insensitively", () => {
  expect(parseRuntimeEventFilter("all")).toEqual(RUNTIME_EVENT_FILTER_ALL);
  expect(parseRuntimeEventFilter("  ALL  ")).toEqual(RUNTIME_EVENT_FILTER_ALL);
  expect(parseRuntimeEventFilter("none")).toEqual(RUNTIME_EVENT_FILTER_NONE);
  expect(parseRuntimeEventFilter(" None ")).toEqual(RUNTIME_EVENT_FILTER_NONE);
});

test("an explicit id list parses to a session set", () => {
  const filter = parseRuntimeEventFilter("s1,s2,s3");
  expect(filter.mode).toBe("sessions");
  expect(sessionIdsOf(filter)).toEqual(["s1", "s2", "s3"]);
});

test("ids surrounded by whitespace are trimmed and duplicates collapse", () => {
  const filter = parseRuntimeEventFilter("  s1 , \ts2\n , s1 ");
  expect(filter.mode).toBe("sessions");
  expect(sessionIdsOf(filter)).toEqual(["s1", "s2"]);
});

test("malformed input FAILS OPEN to all rather than dropping data", () => {
  expect(parseRuntimeEventFilter("")).toEqual(RUNTIME_EVENT_FILTER_ALL);
  expect(parseRuntimeEventFilter("   ")).toEqual(RUNTIME_EVENT_FILTER_ALL);
  expect(parseRuntimeEventFilter(",")).toEqual(RUNTIME_EVENT_FILTER_ALL);
  expect(parseRuntimeEventFilter(",,,")).toEqual(RUNTIME_EVENT_FILTER_ALL);
  expect(parseRuntimeEventFilter(" , , ")).toEqual(RUNTIME_EVENT_FILTER_ALL);
});

test("a single unknown token is treated as a session id, not as malformed", () => {
  const filter = parseRuntimeEventFilter("everything");
  expect(filter.mode).toBe("sessions");
  expect(sessionIdsOf(filter)).toEqual(["everything"]);
});

test("parseRuntimeEventFilterFromUrl reads the param off a stream URL, absent included", () => {
  expect(parseRuntimeEventFilterFromUrl(new URL("http://localhost:1/api/events/stream"))).toEqual(
    RUNTIME_EVENT_FILTER_ALL,
  );
  expect(
    parseRuntimeEventFilterFromUrl(
      new URL("http://localhost:1/api/events/stream?runtime_events=none"),
    ),
  ).toEqual(RUNTIME_EVENT_FILTER_NONE);
  const filter = parseRuntimeEventFilterFromUrl(
    new URL("http://localhost:1/api/events/stream?runtime_events=s1%2Cs2"),
  );
  expect(sessionIdsOf(filter)).toEqual(["s1", "s2"]);
});

// --- runtime-event filter: serializing --------------------------------------

test("serialize emits the keywords and the comma list", () => {
  expect(serializeRuntimeEventFilter(RUNTIME_EVENT_FILTER_ALL)).toBe("all");
  expect(serializeRuntimeEventFilter(RUNTIME_EVENT_FILTER_NONE)).toBe("none");
  expect(serializeRuntimeEventFilter(runtimeEventFilterForSessions(["s1", "s2"]))).toBe("s1,s2");
});

test("runtimeEventFilterForSessions collapses an empty selection to none", () => {
  expect(runtimeEventFilterForSessions([])).toEqual(RUNTIME_EVENT_FILTER_NONE);
  expect(runtimeEventFilterForSessions([""])).toEqual(RUNTIME_EVENT_FILTER_NONE);
});

test("serialize widens to all for ids the grammar cannot represent", () => {
  expect(serializeRuntimeEventFilter({ mode: "sessions", sessionIds: new Set(["a,b"]) })).toBe(
    "all",
  );
  expect(serializeRuntimeEventFilter({ mode: "sessions", sessionIds: new Set([" a"]) })).toBe(
    "all",
  );
});

test("serialize widens to all once the id list would outgrow a safe URL", () => {
  const ids: string[] = [];
  for (let index = 0; ids.join(",").length <= RUNTIME_EVENT_FILTER_MAX_SERIALIZED_LENGTH; index++) {
    ids.push(`session-${String(index).padStart(6, "0")}-abcdefabcdefabcdef`);
  }
  expect(ids.join(",").length).toBeGreaterThan(RUNTIME_EVENT_FILTER_MAX_SERIALIZED_LENGTH);
  expect(serializeRuntimeEventFilter(runtimeEventFilterForSessions(ids))).toBe("all");

  const justUnder = ids.slice(0, ids.length - 2);
  expect(justUnder.join(",").length).toBeLessThanOrEqual(
    RUNTIME_EVENT_FILTER_MAX_SERIALIZED_LENGTH,
  );
  expect(serializeRuntimeEventFilter(runtimeEventFilterForSessions(justUnder))).toBe(
    justUnder.join(","),
  );
});

test("a long-but-representable id list round-trips through serialize/parse exactly", () => {
  const ids = Array.from({ length: 40 }, (_, index) => `session-${index}`);
  const filter = runtimeEventFilterForSessions(ids);
  const roundTripped = parseRuntimeEventFilter(serializeRuntimeEventFilter(filter));
  expect(roundTripped.mode).toBe("sessions");
  expect(sessionIdsOf(roundTripped)).toEqual(ids);
});

test("keywords round-trip through serialize/parse", () => {
  expect(parseRuntimeEventFilter(serializeRuntimeEventFilter(RUNTIME_EVENT_FILTER_ALL))).toEqual(
    RUNTIME_EVENT_FILTER_ALL,
  );
  expect(parseRuntimeEventFilter(serializeRuntimeEventFilter(RUNTIME_EVENT_FILTER_NONE))).toEqual(
    RUNTIME_EVENT_FILTER_NONE,
  );
});

test("runtimeEventFilterQuery omits the param for all so the legacy URL is byte-identical", () => {
  expect(runtimeEventFilterQuery(RUNTIME_EVENT_FILTER_ALL)).toEqual({});
  expect(
    apiPath(
      EVENTS_ROUTES.eventsStream,
      undefined,
      runtimeEventFilterQuery(RUNTIME_EVENT_FILTER_ALL),
    ),
  ).toBe("/api/events/stream");
  expect(runtimeEventFilterQuery(RUNTIME_EVENT_FILTER_NONE)).toEqual({
    [RUNTIME_EVENTS_QUERY_PARAM]: "none",
  });
  expect(
    apiPath(
      EVENTS_ROUTES.eventsStream,
      undefined,
      runtimeEventFilterQuery(runtimeEventFilterForSessions(["s1", "s2"])),
    ),
  ).toBe("/api/events/stream?runtime_events=s1%2Cs2");
});

test("a URL built by runtimeEventFilterQuery parses back to the same filter on the daemon side", () => {
  const filter = runtimeEventFilterForSessions(["s1", "s2"]);
  const path = apiPath(EVENTS_ROUTES.eventsStream, undefined, runtimeEventFilterQuery(filter));
  const parsed = parseRuntimeEventFilterFromUrl(new URL(path, "http://localhost:1"));
  expect(parsed).toEqual(filter);
});

// --- runtime-event filter: delta matching -----------------------------------

function runtimeEventDelta(sessionId: string): SseDelta {
  return {
    kind: "runtime_event",
    sequence: 1,
    event: {
      sessionId,
      providerInstanceId: "claude",
      providerKind: "claude-code",
      timestamp: "2026-01-01T00:00:00.000Z",
      type: "message_chunk",
      role: "assistant",
      text: "token",
    },
  };
}

// One of every non-runtime_event SseDelta kind. Structures are minimal — the
// filter only ever reads `kind` on these, and this list is here to prove that.
const NON_RUNTIME_EVENT_DELTAS = [
  { kind: "hello", timestamp: "2026-01-01T00:00:00.000Z" },
  { kind: "event", event: { id: "e1" } },
  { kind: "usage", usage: { sessionId: "s1" } },
  { kind: "session_status", session: { id: "s1" } },
  { kind: "session_launch", operation: { id: "op1" } },
  { kind: "session_relocation", operation: { id: "op1" } },
  { kind: "workspace_cleanup", operation: { id: "op1" } },
  { kind: "session_deleted", sessionId: "s1" },
  { kind: "host_status", host: { id: "h1" } },
  { kind: "attention", item: { id: "a1" } },
  { kind: "pull_request", pullRequest: { id: "pr1" }, associations: [] },
  { kind: "canvas", canvasId: "c1" },
] as unknown as SseDelta[];

test("SseDelta has 13 kinds and exactly one of them — runtime_event — is filterable", () => {
  const kinds = new Set(NON_RUNTIME_EVENT_DELTAS.map((delta) => delta.kind));
  kinds.add("runtime_event");
  expect(kinds.size).toBe(13);
});

test("every non-runtime_event kind passes under all, none and an unrelated session set", () => {
  const filters: RuntimeEventFilter[] = [
    RUNTIME_EVENT_FILTER_ALL,
    RUNTIME_EVENT_FILTER_NONE,
    runtimeEventFilterForSessions(["some-other-session"]),
  ];
  for (const filter of filters) {
    for (const delta of NON_RUNTIME_EVENT_DELTAS) {
      expect(deltaMatchesRuntimeEventFilter(delta, filter)).toBe(true);
    }
  }
});

test("all passes every runtime_event", () => {
  expect(deltaMatchesRuntimeEventFilter(runtimeEventDelta("s1"), RUNTIME_EVENT_FILTER_ALL)).toBe(
    true,
  );
  expect(deltaMatchesRuntimeEventFilter(runtimeEventDelta("s9"), RUNTIME_EVENT_FILTER_ALL)).toBe(
    true,
  );
});

test("none drops every runtime_event", () => {
  expect(deltaMatchesRuntimeEventFilter(runtimeEventDelta("s1"), RUNTIME_EVENT_FILTER_NONE)).toBe(
    false,
  );
});

test("a session set matches on delta.event.sessionId", () => {
  const filter = runtimeEventFilterForSessions(["s1", "s2"]);
  expect(deltaMatchesRuntimeEventFilter(runtimeEventDelta("s1"), filter)).toBe(true);
  expect(deltaMatchesRuntimeEventFilter(runtimeEventDelta("s2"), filter)).toBe(true);
  expect(deltaMatchesRuntimeEventFilter(runtimeEventDelta("s3"), filter)).toBe(false);
  expect(deltaMatchesRuntimeEventFilter(runtimeEventDelta(""), filter)).toBe(false);
});

test("matching is exact — no prefix or case leniency on the id", () => {
  const filter = runtimeEventFilterForSessions(["session-1"]);
  expect(deltaMatchesRuntimeEventFilter(runtimeEventDelta("session-11"), filter)).toBe(false);
  expect(deltaMatchesRuntimeEventFilter(runtimeEventDelta("SESSION-1"), filter)).toBe(false);
  expect(deltaMatchesRuntimeEventFilter(runtimeEventDelta("session-1"), filter)).toBe(true);
});

test("a filter parsed from a wire value drives matching end to end", () => {
  const filter = parseRuntimeEventFilter(" s1 , s2 ");
  expect(deltaMatchesRuntimeEventFilter(runtimeEventDelta("s1"), filter)).toBe(true);
  expect(deltaMatchesRuntimeEventFilter(runtimeEventDelta("s3"), filter)).toBe(false);
  // ...and a garbled one delivers everything instead of nothing.
  const failedOpen = parseRuntimeEventFilter(",,");
  expect(deltaMatchesRuntimeEventFilter(runtimeEventDelta("s3"), failedOpen)).toBe(true);
});

test("fleet-status runtime events reach every client regardless of subscription", () => {
  // deriveSessionBucket runs over the WHOLE fleet list and summarizeRuntimeActivity reads
  // these four types to decide progress/idle/done — including for sessions the user has
  // never opened. Filtering them by subscription left an unopened session on a stale
  // bucket. They are rare, so exempting them costs no meaningful bandwidth.
  const subscribedToNothing = RUNTIME_EVENT_FILTER_NONE;
  const subscribedToOther = runtimeEventFilterForSessions(["other-session"]);

  for (const type of [
    "turn_started",
    "turn_finished",
    "tool_call",
    "child_work_status",
    "approval_request",
    "approval_updated",
    "approval_resolved",
  ]) {
    const delta = {
      kind: "runtime_event" as const,
      sequence: 1,
      event: { sessionId: "unopened-session", type } as never,
    };
    expect(deltaMatchesRuntimeEventFilter(delta, subscribedToNothing)).toBe(true);
    expect(deltaMatchesRuntimeEventFilter(delta, subscribedToOther)).toBe(true);
  }
});

test("message_chunk is still filtered — it is the volume this exists to cut", () => {
  const delta = {
    kind: "runtime_event" as const,
    sequence: 1,
    event: { sessionId: "unopened-session", type: "message_chunk" } as never,
  };
  expect(deltaMatchesRuntimeEventFilter(delta, RUNTIME_EVENT_FILTER_NONE)).toBe(false);
  expect(
    deltaMatchesRuntimeEventFilter(delta, runtimeEventFilterForSessions(["other-session"])),
  ).toBe(false);
  expect(
    deltaMatchesRuntimeEventFilter(delta, runtimeEventFilterForSessions(["unopened-session"])),
  ).toBe(true);
  expect(deltaMatchesRuntimeEventFilter(delta, RUNTIME_EVENT_FILTER_ALL)).toBe(true);
});

test("coverage asks whether a filter carries a session's FULL runtime-event stream", () => {
  expect(runtimeEventFilterCoversSession(RUNTIME_EVENT_FILTER_ALL, "s1")).toBe(true);
  expect(runtimeEventFilterCoversSession(RUNTIME_EVENT_FILTER_NONE, "s1")).toBe(false);

  const sessions = runtimeEventFilterForSessions(["s1", "s2"]);
  expect(runtimeEventFilterCoversSession(sessions, "s1")).toBe(true);
  expect(runtimeEventFilterCoversSession(sessions, "s3")).toBe(false);
  expect(runtimeEventFilterCoversSession(sessions, "")).toBe(false);

  // Coverage is NOT deltaMatchesRuntimeEventFilter: the fleet-status exemption
  // delivers a sparse trickle for every session, which must not read as covered.
  expect(runtimeEventFilterCoversSession(RUNTIME_EVENT_FILTER_NONE, "unopened")).toBe(false);
});

test("a filter parsed off the wire answers coverage the same way", () => {
  expect(runtimeEventFilterCoversSession(parseRuntimeEventFilter("all"), "s1")).toBe(true);
  expect(runtimeEventFilterCoversSession(parseRuntimeEventFilter("none"), "s1")).toBe(false);
  expect(runtimeEventFilterCoversSession(parseRuntimeEventFilter(" s1 , s2 "), "s2")).toBe(true);
  expect(runtimeEventFilterCoversSession(parseRuntimeEventFilter("s1"), "s2")).toBe(false);
  // The parser fails OPEN on an empty value, so an empty string reads as `all` here.
  // Callers for whom "no filter yet" means pre-connect must handle that BEFORE parsing
  // (see runtimeEventFilterCovers in control/src/data/store.ts).
  expect(runtimeEventFilterCoversSession(parseRuntimeEventFilter(""), "s1")).toBe(true);
});
