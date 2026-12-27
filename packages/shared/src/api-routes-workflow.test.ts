import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { WORKFLOW_ROUTES } from "./api-routes-workflow";

// ---------------------------------------------------------------------------
// Route-table completeness, including scoped authoring and handler reuse.
// ---------------------------------------------------------------------------

const EXPECTED_WORKFLOW_ROUTE_LITERALS = [
  ["GET", "/api/workflows/authoring-providers/:providerInstanceId/preflight"],
  ["GET", "/api/workflows/authoring-proposals"],
  ["POST", "/api/workflows/authoring-proposals"],
  ["GET", "/api/workflows/authoring-proposals/:proposalId"],
  ["POST", "/api/workflows/authoring-proposals/:proposalId/updates"],
  ["POST", "/api/workflows/authoring-proposals/:proposalId/agent-updates"],
  ["POST", "/api/workflows/authoring-proposals/:proposalId/agent-primitives"],
  ["POST", "/api/workflows/authoring-proposals/:proposalId/save"],
  ["POST", "/api/workflows/authoring-proposals/:proposalId/rebase"],
  ["POST", "/api/workflows/authoring-proposals/:proposalId/launch"],
  ["POST", "/api/workflows/authoring-proposals/:proposalId/script-checks"],
  ["GET", "/api/workflows/handler-library"],
  ["GET", "/api/workflows"],
  ["POST", "/api/workflows"],
  ["GET", "/api/workflows/:workflowId"],
  ["GET", "/api/workflows/:workflowId/draft"],
  ["POST", "/api/workflows/:workflowId/draft/mutations"],
  ["GET", "/api/workflows/:workflowId/draft/mutations"],
  ["POST", "/api/workflows/:workflowId/authoring-sessions"],
  ["POST", "/api/workflows/:workflowId/draft/undo"],
  ["POST", "/api/workflows/:workflowId/activate"],
  ["POST", "/api/workflows/:workflowId/handlers/local-copy"],
  ["POST", "/api/workflows/:workflowId/handlers/publish"],
  ["POST", "/api/workflows/:workflowId/script-checks"],
  ["GET", "/api/workflows/:workflowId/versions"],
  ["GET", "/api/workflows/:workflowId/versions/:version"],
  ["POST", "/api/workflows/:workflowId/rollback"],
  ["GET", "/api/workflows/definitions"],
  ["GET", "/api/workflows/definitions/:procedureId/:version"],
  ["GET", "/api/workflows/workstreams"],
  ["GET", "/api/workflows/workstreams/:workstreamId"],
  ["GET", "/api/workflows/runs"],
  ["POST", "/api/workflows/runs"],
  ["GET", "/api/workflows/runs/:runId"],
  ["GET", "/api/workflows/runs/:runId/signals"],
  ["POST", "/api/workflows/runs/:runId/signals"],
  ["GET", "/api/workflows/runs/:runId/effects"],
  ["GET", "/api/workflows/runs/:runId/replay"],
] as const;

test("WORKFLOW_ROUTES has the complete unique standalone and runtime route inventory", () => {
  const actual = Object.values(WORKFLOW_ROUTES)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const expected = EXPECTED_WORKFLOW_ROUTE_LITERALS.map(
    ([method, path]) => `${method} ${path}`,
  ).sort();
  expect(actual).toEqual(expected);
  expect(new Set(actual).size).toBe(actual.length);
  expect(Object.keys(WORKFLOW_ROUTES)).toHaveLength(EXPECTED_WORKFLOW_ROUTE_LITERALS.length);
});

test("apiPath fills the two-param definitions path in order", () => {
  expect(
    apiPath(WORKFLOW_ROUTES.getWorkflowDefinition, {
      procedureId: "pr readiness",
      version: "3",
    }),
  ).toBe("/api/workflows/definitions/pr%20readiness/3");
});

test("apiPath reproduces runListQuery's field order (workstreamId, subjectKind, subjectId, active)", () => {
  expect(
    apiPath(WORKFLOW_ROUTES.listWorkflowRuns, undefined, {
      workstreamId: "ws-1",
      subjectKind: "pull_request",
      subjectId: "pr-1",
      active: true,
    }),
  ).toBe(
    "/api/workflows/runs?workstreamId=ws-1&subjectKind=pull_request&subjectId=pr-1&active=true",
  );
});

test("apiPath omits the query string entirely when nothing is set", () => {
  expect(apiPath(WORKFLOW_ROUTES.listWorkflowRuns, undefined)).toBe("/api/workflows/runs");
});

test("apiPath reproduces the conditional status query for effects", () => {
  expect(apiPath(WORKFLOW_ROUTES.listWorkflowEffects, { runId: "run-1" })).toBe(
    "/api/workflows/runs/run-1/effects",
  );
  expect(
    apiPath(WORKFLOW_ROUTES.listWorkflowEffects, { runId: "run-1" }, { status: "pending" }),
  ).toBe("/api/workflows/runs/run-1/effects?status=pending");
});

test("matchApiRoute rejects a method mismatch", () => {
  expect(matchApiRoute(WORKFLOW_ROUTES.startWorkflowRun, "GET", "/api/workflows/runs")).toBeNull();
});

test("matchApiRoute distinguishes literal action segments — signals vs effects vs replay", () => {
  expect(
    matchApiRoute(WORKFLOW_ROUTES.listWorkflowEffects, "GET", "/api/workflows/runs/run-1/signals"),
  ).toBeNull();
  expect(
    matchApiRoute(WORKFLOW_ROUTES.listWorkflowSignals, "GET", "/api/workflows/runs/run-1/signals"),
  ).toEqual({ runId: "run-1" });
  expect(
    matchApiRoute(WORKFLOW_ROUTES.replayWorkflowRun, "GET", "/api/workflows/runs/run-1/replay"),
  ).toEqual({ runId: "run-1" });
});

test("matchApiRoute rejects segment-count mismatches (definitions len1 vs len3, runs len1/2/3)", () => {
  expect(
    matchApiRoute(WORKFLOW_ROUTES.listWorkflowDefinitions, "GET", "/api/workflows/definitions/x"),
  ).toBeNull();
  expect(
    matchApiRoute(WORKFLOW_ROUTES.getWorkflowRun, "GET", "/api/workflows/runs/run-1/signals"),
  ).toBeNull();
});

test("matchApiRoute returns raw values that the daemon decodes exactly once (decode-before-match parity)", () => {
  // The daemon side decodes the whole pathname before calling matchApiRoute
  // (see workflow/http-routes.ts), so by the time matchApiRoute runs, params
  // are already plain decoded strings — this just confirms matchApiRoute
  // itself does not additionally decode/encode a segment it is handed.
  expect(
    matchApiRoute(WORKFLOW_ROUTES.getWorkflowWorkstream, "GET", "/api/workflows/workstreams/ws 1"),
  ).toEqual({ workstreamId: "ws 1" });
});
