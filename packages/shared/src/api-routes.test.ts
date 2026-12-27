import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { SESSION_ROUTES } from "./api-routes-sessions";
import { USAGE_ROUTES } from "./api-routes-usage";

// ---------------------------------------------------------------------------
// Route-table completeness: every method+path pair the pre-migration daemon
// handlers matched (sessions/http-routes.ts, usage/http-routes.ts), snapshot
// as raw literals so a table edit that drops or renames an endpoint fails
// here instead of silently 404ing in production. Order does not matter — the
// daemon route files control dispatch order themselves.
// ---------------------------------------------------------------------------

const EXPECTED_SESSION_ROUTE_LITERALS = [
  ["GET", "/api/hosts/:hostId/provider-instances"],
  ["POST", "/api/hosts/:hostId/provider-instances"],
  ["PATCH", "/api/hosts/:hostId/provider-instances/:providerInstanceId"],
  ["DELETE", "/api/hosts/:hostId/provider-instances/:providerInstanceId"],
  ["GET", "/api/provider-instances/:providerInstanceId/claude-status"],
  ["POST", "/api/provider-instances/:providerInstanceId/claude-status"],
  ["GET", "/api/provider-instances"],
  ["POST", "/api/provider-instances"],
  ["PATCH", "/api/provider-instances/:providerInstanceId"],
  ["DELETE", "/api/provider-instances/:providerInstanceId"],
  ["GET", "/api/sessions/page"],
  ["GET", "/api/sessions/search"],
  ["GET", "/api/sessions"],
  ["POST", "/api/sessions"],
  ["POST", "/api/sessions/allocations"],
  ["PATCH", "/api/sessions/:sessionId"],
  ["DELETE", "/api/sessions/:sessionId"],
  ["GET", "/api/sessions/:sessionId/review"],
  ["POST", "/api/sessions/:sessionId/disposition"],
  ["POST", "/api/sessions/:sessionId/workspace-copies/:contextId/removed"],
  ["GET", "/api/sessions/:sessionId/pull-requests"],
  ["GET", "/api/sessions/:sessionId/diff"],
  ["GET", "/api/sessions/:sessionId/terminal-log"],
  ["GET", "/api/sessions/:sessionId/runtime-events"],
  ["POST", "/api/sessions/:sessionId/follow-ups"],
  ["POST", "/api/sessions/:sessionId/stop"],
  ["POST", "/api/sessions/:sessionId/resume"],
  ["POST", "/api/sessions/:sessionId/workspace/reprovision"],
  ["POST", "/api/sessions/:sessionId/forks"],
  ["POST", "/api/sessions/:sessionId/library-overlay"],
  ["POST", "/api/sessions/:sessionId/terminal-input"],
  ["POST", "/api/sessions/:sessionId/approvals"],
  ["GET", "/api/sessions/:sessionId/provider-requests"],
  ["POST", "/api/sessions/:sessionId/user-input"],
  ["GET", "/api/session-launches"],
  ["POST", "/api/session-launches"],
  ["GET", "/api/session-launches/:operationId"],
  ["POST", "/api/session-launches/:operationId/cancel"],
  ["POST", "/api/session-launches/:operationId/retry"],
  ["GET", "/api/session-relocations"],
  ["POST", "/api/session-relocations"],
  ["GET", "/api/session-relocations/:operationId"],
  ["POST", "/api/session-relocations/:operationId/retry"],
  ["POST", "/api/session-relocations/:operationId/workspace/preflight"],
  ["POST", "/api/session-relocations/:operationId/workspace/prepare"],
  ["POST", "/api/session-relocations/:operationId/workspace/activate"],
  ["DELETE", "/api/session-relocations/:operationId/workspace/cleanup"],
  ["POST", "/api/session-relocations/:operationId/provider/preflight"],
  ["POST", "/api/session-relocations/:operationId/provider/stage"],
  ["POST", "/api/session-relocations/:operationId/provider/validate"],
  ["POST", "/api/session-relocations/:operationId/provider/activate"],
  ["DELETE", "/api/session-relocations/:operationId/provider/rollback"],
] as const;

const EXPECTED_USAGE_ROUTE_LITERALS = [
  ["GET", "/api/usage/summary"],
  ["GET", "/api/usage/page"],
  ["GET", "/api/usage"],
  ["POST", "/api/usage/backfill"],
] as const;

test("SESSION_ROUTES has exactly the 52 method+path pairs the daemon handlers match", () => {
  const actual = Object.values(SESSION_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const expected = EXPECTED_SESSION_ROUTE_LITERALS.map(
    ([method, path]) => `${method} ${path}`,
  ).sort();
  expect(actual).toEqual(expected);
  expect(Object.keys(SESSION_ROUTES)).toHaveLength(52);
});

test("USAGE_ROUTES has exactly the 4 method+path pairs the pre-migration daemon handler matched", () => {
  const actual = Object.values(USAGE_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const expected = EXPECTED_USAGE_ROUTE_LITERALS.map(
    ([method, path]) => `${method} ${path}`,
  ).sort();
  expect(actual).toEqual(expected);
  expect(Object.keys(USAGE_ROUTES)).toHaveLength(4);
});

// ---------------------------------------------------------------------------
// apiPath: byte-identical to the literals `control/src/data/client.ts` built
// by hand before this pilot (encodeURIComponent for path segments,
// URLSearchParams for query, "?"-suffix only when a query string is
// non-empty).
// ---------------------------------------------------------------------------

test("apiPath fills path params with encodeURIComponent, matching the old template-literal call sites", () => {
  expect(apiPath(SESSION_ROUTES.renameSession, { sessionId: "abc def" })).toBe(
    "/api/sessions/abc%20def",
  );
  expect(apiPath(SESSION_ROUTES.cancelSessionLaunch, { operationId: "op-1" })).toBe(
    "/api/session-launches/op-1/cancel",
  );
  expect(
    apiPath(SESSION_ROUTES.projectSessionWorkspaceCopyRemoval, {
      sessionId: "s1",
      contextId: "c/1",
    }),
  ).toBe("/api/sessions/s1/workspace-copies/c%2F1/removed");
  expect(
    apiPath(SESSION_ROUTES.rollbackSessionProviderRelocation, { operationId: "reloc-1" }),
  ).toBe("/api/session-relocations/reloc-1/provider/rollback");
});

test("apiPath omits the query string entirely when nothing is set, matching `params.size ? ... : ''`", () => {
  expect(apiPath(SESSION_ROUTES.listSessionPage, undefined, {})).toBe("/api/sessions/page");
  expect(
    apiPath(SESSION_ROUTES.listSessionPage, undefined, {
      scope: undefined,
      cursor: undefined,
      limit: undefined,
      hostId: undefined,
      status: undefined,
    }),
  ).toBe("/api/sessions/page");
  expect(apiPath(SESSION_ROUTES.listSessionPage, undefined)).toBe("/api/sessions/page");
});

test("apiPath encodes every defined query field in object-literal insertion order, mirroring loadSessionPage", () => {
  const built = apiPath(SESSION_ROUTES.listSessionPage, undefined, {
    scope: "local",
    cursor: "cursor-1",
    limit: 20,
    hostId: "host-1",
    status: "running",
  });
  expect(built).toBe(
    "/api/sessions/page?scope=local&cursor=cursor-1&limit=20&hostId=host-1&status=running",
  );
});

test("apiPath keeps limit=0, matching the old `!== undefined` check (not a truthy check)", () => {
  expect(apiPath(SESSION_ROUTES.listSessionPage, undefined, { limit: 0 })).toBe(
    "/api/sessions/page?limit=0",
  );
});

test("apiPath reproduces searchSessions's unconditional q/limit + conditional hostId ordering", () => {
  expect(
    apiPath(SESSION_ROUTES.searchSessions, undefined, {
      q: "foo bar",
      limit: 50,
      hostId: undefined,
    }),
  ).toBe("/api/sessions/search?q=foo+bar&limit=50");
  expect(
    apiPath(SESSION_ROUTES.searchSessions, undefined, { q: "foo", limit: 10, hostId: "host-9" }),
  ).toBe("/api/sessions/search?q=foo&limit=10&hostId=host-9");
});

test("apiPath reproduces the conditional-refresh and conditional-afterSequence template literals", () => {
  expect(apiPath(SESSION_ROUTES.sessionPullRequests, { sessionId: "s1" })).toBe(
    "/api/sessions/s1/pull-requests",
  );
  expect(apiPath(SESSION_ROUTES.sessionPullRequests, { sessionId: "s1" }, { refresh: true })).toBe(
    "/api/sessions/s1/pull-requests?refresh=true",
  );
  expect(apiPath(SESSION_ROUTES.runtimeEvents, { sessionId: "s1" })).toBe(
    "/api/sessions/s1/runtime-events",
  );
  expect(apiPath(SESSION_ROUTES.runtimeEvents, { sessionId: "s1" }, { afterSequence: 42 })).toBe(
    "/api/sessions/s1/runtime-events?afterSequence=42",
  );
});

test("apiPath reproduces the provider-instances scope literals", () => {
  expect(apiPath(SESSION_ROUTES.listProviderInstances, undefined)).toBe("/api/provider-instances");
  expect(apiPath(SESSION_ROUTES.listProviderInstances, undefined, { scope: "all" })).toBe(
    "/api/provider-instances?scope=all",
  );
});

test("apiPath reproduces usageParams's field order for both usage/page and usage/summary", () => {
  const query = {
    scope: "fleet" as const,
    sessionId: "s1",
    hostId: "h1",
    adapter: "claude-code" as const,
    model: "sonnet",
    status: "running" as const,
    from: "2026-01-01",
    to: "2026-01-31",
    cursor: "cursor-1",
    limit: 25,
  };
  expect(apiPath(USAGE_ROUTES.listUsagePage, undefined, query)).toBe(
    "/api/usage/page?scope=fleet&sessionId=s1&hostId=h1&adapter=claude-code&model=sonnet&status=running&from=2026-01-01&to=2026-01-31&cursor=cursor-1&limit=25",
  );
  const { cursor: _cursor, limit: _limit, ...summaryQuery } = query;
  expect(apiPath(USAGE_ROUTES.usageSummary, undefined, summaryQuery)).toBe(
    "/api/usage/summary?scope=fleet&sessionId=s1&hostId=h1&adapter=claude-code&model=sonnet&status=running&from=2026-01-01&to=2026-01-31",
  );
});

// ---------------------------------------------------------------------------
// matchApiRoute: parity with the regex chains it replaces — same acceptance,
// same rejection, params returned RAW (undecoded), same specificity (a
// literal action segment like "stage" never matches another route's literal
// "preflight" segment the way a `:action` wildcard capture group would).
// ---------------------------------------------------------------------------

test("matchApiRoute rejects a method mismatch", () => {
  expect(matchApiRoute(SESSION_ROUTES.renameSession, "GET", "/api/sessions/s1")).toBeNull();
});

test("matchApiRoute rejects extra or missing trailing segments (parity with the regex's `$` anchor)", () => {
  expect(
    matchApiRoute(SESSION_ROUTES.stopSession, "POST", "/api/sessions/s1/stop/extra"),
  ).toBeNull();
  expect(matchApiRoute(SESSION_ROUTES.stopSession, "POST", "/api/sessions/s1")).toBeNull();
});

test("matchApiRoute rejects an empty :param segment (parity with `[^/]+` requiring 1+ chars)", () => {
  expect(matchApiRoute(SESSION_ROUTES.renameSession, "PATCH", "/api/sessions/")).toBeNull();
});

test("matchApiRoute returns raw, undecoded param values — callers decode exactly as the old regex call sites did", () => {
  expect(matchApiRoute(SESSION_ROUTES.renameSession, "PATCH", "/api/sessions/abc%20def")).toEqual({
    sessionId: "abc%20def",
  });
});

test("matchApiRoute returns a truthy (empty) params object, not null, for a matched route with no :params", () => {
  // `listSessionPage` declares TParams=void — matchApiRoute's return type is
  // therefore `void | null` at compile time, which `toEqual({})` can't check
  // against; the runtime shape (an empty, truthy object) is what the `if
  // (params)` dispatch idiom actually relies on, so assert that directly.
  const params = matchApiRoute(SESSION_ROUTES.listSessionPage, "GET", "/api/sessions/page");
  expect(params).not.toBeNull();
  expect(Boolean(params)).toBe(true);
  expect(Object.keys(params as unknown as object)).toEqual([]);
});

test("matchApiRoute distinguishes literal action segments — no accidental cross-action wildcard match", () => {
  expect(
    matchApiRoute(
      SESSION_ROUTES.stageSessionProviderRelocation,
      "POST",
      "/api/session-relocations/op1/provider/preflight",
    ),
  ).toBeNull();
  expect(
    matchApiRoute(
      SESSION_ROUTES.preflightSessionProviderRelocation,
      "POST",
      "/api/session-relocations/op1/provider/preflight",
    ),
  ).toEqual({ operationId: "op1" });
});

test("matchApiRoute is a pure segment-shape match — same-shape static and dynamic routes are both 'accepted', so http-routes.ts must (and does) keep checking the static route first, exactly as the old regex chain did", () => {
  // "/api/sessions/page" (4 segments) and "/api/sessions/:sessionId" (also 4
  // segments) collide in shape. Passing renameSession's own method (PATCH)
  // isolates the path/param logic from the method check: a single dynamic
  // segment WOULD capture "page" as sessionId here, which is exactly why
  // ordering — not the table — disambiguates them.
  expect(matchApiRoute(SESSION_ROUTES.renameSession, "PATCH", "/api/sessions/page")).toEqual({
    sessionId: "page",
  });
  const staticMatch = matchApiRoute(SESSION_ROUTES.listSessionPage, "GET", "/api/sessions/page");
  expect(Boolean(staticMatch)).toBe(true);
  expect(Object.keys(staticMatch as unknown as object)).toEqual([]);
});

test("apiPath -> matchApiRoute round-trips every param a route declares (params returned raw/encoded, not decoded)", () => {
  expect(
    matchApiRoute(
      SESSION_ROUTES.updateProviderInstance,
      "PATCH",
      apiPath(SESSION_ROUTES.updateProviderInstance, { providerInstanceId: "inst 1" }),
    ),
  ).toEqual({ providerInstanceId: encodeURIComponent("inst 1") });

  expect(
    matchApiRoute(
      SESSION_ROUTES.renameSession,
      "PATCH",
      apiPath(SESSION_ROUTES.renameSession, { sessionId: "s 1" }),
    ),
  ).toEqual({ sessionId: encodeURIComponent("s 1") });

  expect(
    matchApiRoute(
      SESSION_ROUTES.projectSessionWorkspaceCopyRemoval,
      "POST",
      apiPath(SESSION_ROUTES.projectSessionWorkspaceCopyRemoval, {
        sessionId: "s1",
        contextId: "c 1",
      }),
    ),
  ).toEqual({ sessionId: "s1", contextId: encodeURIComponent("c 1") });

  expect(
    matchApiRoute(
      SESSION_ROUTES.getSessionLaunch,
      "GET",
      apiPath(SESSION_ROUTES.getSessionLaunch, { operationId: "op 1" }),
    ),
  ).toEqual({ operationId: encodeURIComponent("op 1") });

  expect(
    matchApiRoute(
      SESSION_ROUTES.getSessionRelocation,
      "GET",
      apiPath(SESSION_ROUTES.getSessionRelocation, { operationId: "reloc 1" }),
    ),
  ).toEqual({ operationId: encodeURIComponent("reloc 1") });
});
