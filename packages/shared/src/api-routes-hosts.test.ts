import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { HOST_ROUTES } from "./api-routes-hosts";

const EXPECTED_HOST_ROUTE_LITERALS = [
  ["GET", "/api/identity"],
  ["GET", "/api/host"],
  ["POST", "/api/pairing/token"],
  ["POST", "/api/pairing/complete"],
  ["GET", "/api/hosts"],
  ["POST", "/api/host/restart-daemon"],
  ["POST", "/api/hosts/test"],
  ["POST", "/api/hosts"],
  ["POST", "/api/hosts/:hostId/test"],
  ["POST", "/api/hosts/:hostId/retry"],
  ["POST", "/api/hosts/:hostId/pair"],
  ["POST", "/api/hosts/:hostId/bootstrap"],
  ["POST", "/api/hosts/:hostId/update"],
  ["POST", "/api/hosts/:hostId/restart-daemon"],
  ["PATCH", "/api/hosts/:hostId"],
  ["DELETE", "/api/hosts/:hostId"],
] as const;

test("HOST_ROUTES has exactly the 16 method+path pairs the pre-migration daemon handler matched", () => {
  const actual = Object.values(HOST_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const expected = EXPECTED_HOST_ROUTE_LITERALS.map(([method, path]) => `${method} ${path}`).sort();
  expect(actual).toEqual(expected);
  expect(Object.keys(HOST_ROUTES)).toHaveLength(16);
});

test("apiPath reproduces the old encodeURIComponent(hostId) template-literal call sites in client-hosts.ts", () => {
  expect(apiPath(HOST_ROUTES.retryHost, { hostId: "h 1" })).toBe("/api/hosts/h%201/retry");
  expect(apiPath(HOST_ROUTES.updateHost, { hostId: "h 1" })).toBe("/api/hosts/h%201");
  expect(apiPath(HOST_ROUTES.pairWithHost, { hostId: "h 1" })).toBe("/api/hosts/h%201/pair");
  expect(apiPath(HOST_ROUTES.bootstrapHost, { hostId: "h 1" })).toBe("/api/hosts/h%201/bootstrap");
  expect(apiPath(HOST_ROUTES.updateHostDaemon, { hostId: "h 1" })).toBe("/api/hosts/h%201/update");
  expect(apiPath(HOST_ROUTES.restartHostDaemon, { hostId: "h 1" })).toBe(
    "/api/hosts/h%201/restart-daemon",
  );
  expect(apiPath(HOST_ROUTES.testHostConnection, { hostId: "h 1" })).toBe("/api/hosts/h%201/test");
});

test("matchApiRoute distinguishes the static /api/hosts/test collection route from /api/hosts/:hostId/test by method+shape, not order", () => {
  // /api/hosts/test (POST, testHostAddress) and /api/hosts/:hostId/test (POST,
  // testHostConnection) are both 4-segment paths; a literal "test" segment on
  // the static route and a wildcard on the dynamic one only disambiguate a
  // literal hostId of "test" by which route the daemon checks first — same
  // caveat the sessions pilot documents for /api/sessions/page vs
  // /api/sessions/:sessionId.
  const staticMatch = matchApiRoute(HOST_ROUTES.testHostAddress, "POST", "/api/hosts/test");
  expect(Boolean(staticMatch)).toBe(true);
  expect(Object.keys(staticMatch as unknown as object)).toEqual([]);
  expect(matchApiRoute(HOST_ROUTES.testHostConnection, "POST", "/api/hosts/h1/test")).toEqual({
    hostId: "h1",
  });
});

test("matchApiRoute distinguishes /api/hosts/:hostId/test from /api/hosts/:hostId/retry by literal action segment", () => {
  expect(matchApiRoute(HOST_ROUTES.retryHost, "POST", "/api/hosts/h1/test")).toBeNull();
  expect(matchApiRoute(HOST_ROUTES.testHostConnection, "POST", "/api/hosts/h1/retry")).toBeNull();
});

test("matchApiRoute rejects a method mismatch on the collection GET/POST pair", () => {
  expect(matchApiRoute(HOST_ROUTES.listHosts, "POST", "/api/hosts")).toBeNull();
  expect(matchApiRoute(HOST_ROUTES.registerHost, "GET", "/api/hosts")).toBeNull();
});

test("matchApiRoute returns the raw, undecoded :hostId param", () => {
  expect(matchApiRoute(HOST_ROUTES.updateHost, "PATCH", "/api/hosts/h%201")).toEqual({
    hostId: "h%201",
  });
});
