import { expect, test } from "bun:test";
import { apiPath, matchApiRoute } from "./api-routes";
import { WORKFLOW_EXECUTION_ROUTES } from "./api-routes-workflow-execution";

test("workflow attention route carries only supported read filters", () => {
  expect(
    apiPath(WORKFLOW_EXECUTION_ROUTES.listAttention, undefined, {
      workflowId: "workflow 1",
      runId: "run-1",
      reason: "invalid_result",
    }),
  ).toBe("/api/workflow-attention?workflowId=workflow+1&runId=run-1&reason=invalid_result");
  expect(
    Boolean(
      matchApiRoute(WORKFLOW_EXECUTION_ROUTES.listAttention, "GET", "/api/workflow-attention"),
    ),
  ).toBe(true);
  expect(
    matchApiRoute(WORKFLOW_EXECUTION_ROUTES.listAttention, "POST", "/api/workflow-attention"),
  ).toBeNull();
});

test("workflow recovery routes bind the exact run and step identity", () => {
  expect(
    apiPath(WORKFLOW_EXECUTION_ROUTES.recoverStep, {
      runId: "run 1",
      stepId: "step 1",
    }),
  ).toBe("/api/workflow-runs/run%201/steps/step%201/recover");
  expect(
    matchApiRoute(
      WORKFLOW_EXECUTION_ROUTES.recoverStep,
      "POST",
      "/api/workflow-runs/run 1/steps/step 1/recover",
    ),
  ).toEqual({ runId: "run 1", stepId: "step 1" });
  expect(apiPath(WORKFLOW_EXECUTION_ROUTES.listRecoveryEvents, { runId: "run 1" })).toBe(
    "/api/workflow-runs/run%201/recovery-events",
  );
});
