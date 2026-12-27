import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { ATTENTION_ROUTES } from "./api-routes-attention";

const EXPECTED_ATTENTION_ROUTE_LITERALS = [
  ["GET", "/api/attention"],
  ["POST", "/api/attention/:itemId/resolve"],
] as const;

test("ATTENTION_ROUTES has exactly the 2 method+path pairs the pre-migration daemon handler matched", () => {
  const actual = Object.values(ATTENTION_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const expected = EXPECTED_ATTENTION_ROUTE_LITERALS.map(
    ([method, path]) => `${method} ${path}`,
  ).sort();
  expect(actual).toEqual(expected);
  expect(Object.keys(ATTENTION_ROUTES)).toHaveLength(2);
});

test("apiPath reproduces the old '/api/attention/:id/resolve'.replace(...) call site in client.ts", () => {
  expect(apiPath(ATTENTION_ROUTES.resolveAttention, { itemId: "item 1" })).toBe(
    "/api/attention/item%201/resolve",
  );
});

test("matchApiRoute rejects a method mismatch and an empty :itemId segment", () => {
  expect(
    matchApiRoute(ATTENTION_ROUTES.resolveAttention, "GET", "/api/attention/i1/resolve"),
  ).toBeNull();
  expect(
    matchApiRoute(ATTENTION_ROUTES.resolveAttention, "POST", "/api/attention//resolve"),
  ).toBeNull();
});

test("matchApiRoute returns a truthy empty params object for the no-param fleetAttention route", () => {
  const params = matchApiRoute(ATTENTION_ROUTES.fleetAttention, "GET", "/api/attention");
  expect(params).not.toBeNull();
  expect(Object.keys(params as unknown as object)).toEqual([]);
});
