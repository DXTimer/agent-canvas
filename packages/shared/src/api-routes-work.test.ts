import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { WORK_ROUTES } from "./api-routes-work";

// ---------------------------------------------------------------------------
// Route-table completeness: every method+path pair the pre-migration
// `daemon/src/work/http-routes.ts` matched, snapshotted as raw literals so a
// table edit that drops or renames an endpoint fails here instead of
// silently 404ing in production.
// ---------------------------------------------------------------------------

const EXPECTED_WORK_ROUTE_LITERALS = [
  ["GET", "/api/work/templates"],
  ["POST", "/api/work/templates"],
  ["GET", "/api/work/runs"],
  ["GET", "/api/work/dependency-health"],
  ["POST", "/api/work/runs"],
  ["GET", "/api/work/runs/:runId"],
  ["GET", "/api/work/runs/:runId/dependency-health"],
  ["POST", "/api/work/runs/:runId/outputs/:outputId/promote"],
  ["POST", "/api/work/runs/:runId/rerun"],
  ["POST", "/api/work/runs/:runId/reproduce"],
  ["POST", "/api/work/runs/:runId/continue"],
  ["GET", "/api/work/runs/:runId/outputs"],
  ["POST", "/api/work/runs/:runId/outputs"],
  ["POST", "/api/work/runs/:runId/status"],
] as const;

test("WORK_ROUTES has exactly the 14 method+path pairs the pre-migration daemon handler matched", () => {
  const actual = Object.values(WORK_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const expected = EXPECTED_WORK_ROUTE_LITERALS.map(([method, path]) => `${method} ${path}`).sort();
  expect(actual).toEqual(expected);
  expect(Object.keys(WORK_ROUTES)).toHaveLength(14);
});

test("apiPath fills work-run path params with encodeURIComponent", () => {
  expect(apiPath(WORK_ROUTES.getWorkRun, { runId: "run 1" })).toBe("/api/work/runs/run%201");
  expect(apiPath(WORK_ROUTES.promoteWorkOutput, { runId: "run-1", outputId: "out/1" })).toBe(
    "/api/work/runs/run-1/outputs/out%2F1/promote",
  );
  expect(apiPath(WORK_ROUTES.rerunWorkRun, { runId: "run-1" })).toBe("/api/work/runs/run-1/rerun");
});

test("apiPath reproduces the no-query static templates/runs literals", () => {
  expect(apiPath(WORK_ROUTES.listWorkTemplates, undefined)).toBe("/api/work/templates");
  expect(apiPath(WORK_ROUTES.listWorkRuns, undefined)).toBe("/api/work/runs");
  expect(apiPath(WORK_ROUTES.listWorkDependencyHealth, undefined)).toBe(
    "/api/work/dependency-health",
  );
});

test("matchApiRoute rejects a method mismatch on the runId/operation routes", () => {
  expect(matchApiRoute(WORK_ROUTES.rerunWorkRun, "GET", "/api/work/runs/run-1/rerun")).toBeNull();
});

test("matchApiRoute distinguishes literal operation segments — no cross-operation collision", () => {
  expect(
    matchApiRoute(WORK_ROUTES.reproduceWorkRun, "POST", "/api/work/runs/run-1/rerun"),
  ).toBeNull();
  expect(matchApiRoute(WORK_ROUTES.rerunWorkRun, "POST", "/api/work/runs/run-1/rerun")).toEqual({
    runId: "run-1",
  });
});

test("matchApiRoute distinguishes GET outputs (list) from POST outputs (record) at the same path", () => {
  expect(
    matchApiRoute(WORK_ROUTES.listWorkRunOutputs, "GET", "/api/work/runs/run-1/outputs"),
  ).toEqual({ runId: "run-1" });
  expect(
    matchApiRoute(WORK_ROUTES.listWorkRunOutputs, "POST", "/api/work/runs/run-1/outputs"),
  ).toBeNull();
  expect(
    matchApiRoute(WORK_ROUTES.recordWorkRunOutput, "POST", "/api/work/runs/run-1/outputs"),
  ).toEqual({ runId: "run-1" });
});

test("matchApiRoute rejects trailing/extra segments (parity with the old $-anchored regex)", () => {
  expect(
    matchApiRoute(WORK_ROUTES.getWorkRun, "GET", "/api/work/runs/run-1/delete-everything"),
  ).toBeNull();
  expect(matchApiRoute(WORK_ROUTES.getWorkRun, "GET", "/api/work/runs")).toBeNull();
});

test("matchApiRoute returns raw, undecoded param values", () => {
  expect(matchApiRoute(WORK_ROUTES.getWorkRun, "GET", "/api/work/runs/run%201")).toEqual({
    runId: "run%201",
  });
});
