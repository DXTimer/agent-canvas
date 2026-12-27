import { WORKFLOW_PRIMITIVE_ROUTES, WORKFLOW_EXECUTION_ROUTES, type WorkflowStateAddress, type WorkflowStateCommit } from "@agent-canvas/shared";
import { routeRequest } from "./client-request";
import type { WorkflowPrimitiveDeploymentRequest, WorkflowPrimitiveDeploymentStatusRequest } from "@agent-canvas/shared";
export const workflowPrimitivesApi = {
  deploy: (workflowId: string, body: WorkflowPrimitiveDeploymentRequest) => routeRequest(WORKFLOW_PRIMITIVE_ROUTES.deploy, { params: { workflowId }, body }),
  deploymentStatus: (workflowId: string, body: WorkflowPrimitiveDeploymentStatusRequest) => routeRequest(WORKFLOW_PRIMITIVE_ROUTES.deploymentStatus, { params: { workflowId }, body }),
  closeAndResumeBacklog: (workflowId: string, runId: string, reason: string) => routeRequest(WORKFLOW_PRIMITIVE_ROUTES.closeAndResumeBacklog, { params: { workflowId }, body: { runId, reason } }),
  reconcileSchedule: (workflowId: string, id: string, fence: string, reason: string) => routeRequest(WORKFLOW_PRIMITIVE_ROUTES.reconcileSchedule, { params: { workflowId }, body: { id, fence, reason } }),
  script: (workflowId: string, id: string, digest: string) => routeRequest(WORKFLOW_PRIMITIVE_ROUTES.script, { params: { workflowId }, body: { id, digest } }),
  log: (workflowId: string, executionId: string, digest: string) => routeRequest(WORKFLOW_PRIMITIVE_ROUTES.log, { params: { workflowId, executionId, digest } }),
  prepare: (workflowId: string, id: string, version: number) => routeRequest(WORKFLOW_PRIMITIVE_ROUTES.prepare, { params: { workflowId }, body: { id, version } }),
  resume: (workflowId: string, runId: string, reason: string) => routeRequest(WORKFLOW_PRIMITIVE_ROUTES.resume, { params: { workflowId }, body: { runId, reason } }),
  artifact: (workflowId: string, runId: string, name: string, revision: number) => routeRequest(WORKFLOW_PRIMITIVE_ROUTES.artifact, { params: { workflowId, runId, name, revision: String(revision) } }),
  schedule: (workflowId: string, id: string, enabled: boolean) => routeRequest(WORKFLOW_PRIMITIVE_ROUTES.schedule, { params: { workflowId }, body: { id, enabled } }),
  inspect: (workflowId: string) => routeRequest(WORKFLOW_PRIMITIVE_ROUTES.inspect, { params: { workflowId }, init: { cache: "no-store" } }),
  history: (address: WorkflowStateAddress) => routeRequest(WORKFLOW_PRIMITIVE_ROUTES.history, { params: { workflowId: address.workflowId }, body: address }),
  commit: (commit: WorkflowStateCommit) => routeRequest(WORKFLOW_PRIMITIVE_ROUTES.commit, { params: { workflowId: commit.workflowId }, body: commit }),
  approve: (runId: string, decisionId: string, expectedRevision: number, snapshotDigest: string) => routeRequest(WORKFLOW_EXECUTION_ROUTES.respondDecision, { params: { runId, decisionId }, body: { outcomeId: "approve", response: {}, expectedRevision, snapshotDigest } }),
};
