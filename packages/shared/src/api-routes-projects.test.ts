import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { PROJECT_ROUTES } from "./api-routes-projects";

// ---------------------------------------------------------------------------
// Route-table completeness: every method+path pair the pre-migration daemon
// handler matched (projects/http-routes.ts), snapshot as raw literals so a
// table edit that drops or renames an endpoint fails here instead of silently
// 404ing in production.
// ---------------------------------------------------------------------------

const EXPECTED_PROJECT_ROUTE_LITERALS = [
  ["GET", "/api/projects"],
  ["POST", "/api/projects"],
  ["POST", "/api/projects/:projectId/deployments"],
] as const;

test("PROJECT_ROUTES has exactly the 3 method+path pairs the pre-migration daemon handler matched", () => {
  const actual = Object.values(PROJECT_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const expected = EXPECTED_PROJECT_ROUTE_LITERALS.map(
    ([method, path]) => `${method} ${path}`,
  ).sort();
  expect(actual).toEqual(expected);
  expect(Object.keys(PROJECT_ROUTES)).toHaveLength(3);
});

test("apiPath reproduces the old template-literal setupDeployment call site", () => {
  expect(apiPath(PROJECT_ROUTES.setupDeployment, { projectId: "proj 1" })).toBe(
    "/api/projects/proj%201/deployments",
  );
});

test("matchApiRoute rejects a method mismatch and an empty :projectId segment", () => {
  expect(matchApiRoute(PROJECT_ROUTES.addProject, "GET", "/api/projects")).toBeNull();
  expect(
    matchApiRoute(PROJECT_ROUTES.setupDeployment, "POST", "/api/projects//deployments"),
  ).toBeNull();
});

test("matchApiRoute returns the raw, undecoded :projectId param", () => {
  expect(
    matchApiRoute(PROJECT_ROUTES.setupDeployment, "POST", "/api/projects/p%201/deployments"),
  ).toEqual({ projectId: "p%201" });
});
