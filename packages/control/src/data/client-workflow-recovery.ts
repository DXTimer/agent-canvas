import type { RecoverWorkflowExecutionRequest } from "@agent-canvas/shared";
import { WORKFLOW_EXECUTION_ROUTES } from "@agent-canvas/shared";
import { routeRequest } from "./client-request";

/** Typed transport for the source-owned workflow recovery surface. */
export const workflowRecoveryApi = {
  executionRun: (runId: string) =>
    routeRequest(WORKFLOW_EXECUTION_ROUTES.getRun, { params: { runId } }),
  recoverStep: (runId: string, stepId: string, request: RecoverWorkflowExecutionRequest) =>
    routeRequest(WORKFLOW_EXECUTION_ROUTES.recoverStep, {
      params: { runId, stepId },
      body: request,
    }),
  recoveryEvents: (runId: string) =>
    routeRequest(WORKFLOW_EXECUTION_ROUTES.listRecoveryEvents, { params: { runId } }),
};
