import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { SYSTEM_ROUTES } from "./api-routes-system";

const EXPECTED_SYSTEM_ROUTE_LITERALS = [
  ["GET", "/health"],
  ["GET", "/api/contexts"],
  ["GET", "/api/context-cleanups"],
  ["POST", "/api/context-cleanups"],
  ["GET", "/api/context-cleanups/:operationId"],
  ["POST", "/api/context-cleanups/:operationId/cancel"],
  ["POST", "/api/context-cleanups/:operationId/retry"],
  ["POST", "/api/contexts/:contextId/cleanup"],
  ["GET", "/api/rmux/diagnostics"],
  ["GET", "/api/snapshot"],
  ["GET", "/api/bootstrap"],
] as const;

test("SYSTEM_ROUTES has exactly the 11 method+path pairs the pre-migration daemon handler matched", () => {
  const actual = Object.values(SYSTEM_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const expected = EXPECTED_SYSTEM_ROUTE_LITERALS.map(
    ([method, path]) => `${method} ${path}`,
  ).sort();
  expect(actual).toEqual(expected);
  expect(Object.keys(SYSTEM_ROUTES)).toHaveLength(11);
});

test("apiPath reproduces loadBootstrap's conditional refresh=wait query string exactly", () => {
  expect(apiPath(SYSTEM_ROUTES.bootstrap, undefined, { scope: "fleet" })).toBe(
    "/api/bootstrap?scope=fleet",
  );
  expect(apiPath(SYSTEM_ROUTES.bootstrap, undefined, { scope: "fleet", refresh: "wait" })).toBe(
    "/api/bootstrap?scope=fleet&refresh=wait",
  );
  expect(apiPath(SYSTEM_ROUTES.bootstrap, undefined, { scope: "local" })).toBe(
    "/api/bootstrap?scope=local",
  );
});

test("apiPath reproduces the old encodeURIComponent(contextId)/cleanup template literal", () => {
  expect(apiPath(SYSTEM_ROUTES.cleanupContext, { contextId: "ctx 1" })).toBe(
    "/api/contexts/ctx%201/cleanup",
  );
});

test("matchApiRoute rejects a method mismatch and an empty :operationId segment", () => {
  expect(
    matchApiRoute(SYSTEM_ROUTES.getWorkspaceCleanup, "POST", "/api/context-cleanups/op1"),
  ).toBeNull();
  expect(
    matchApiRoute(SYSTEM_ROUTES.getWorkspaceCleanup, "GET", "/api/context-cleanups/"),
  ).toBeNull();
});

test("matchApiRoute distinguishes /api/context-cleanups (collection) from /api/context-cleanups/:operationId (item)", () => {
  const collection = matchApiRoute(
    SYSTEM_ROUTES.listWorkspaceCleanups,
    "GET",
    "/api/context-cleanups",
  );
  expect(Boolean(collection)).toBe(true);
  expect(
    matchApiRoute(SYSTEM_ROUTES.getWorkspaceCleanup, "GET", "/api/context-cleanups/op1"),
  ).toEqual({ operationId: "op1" });
});
