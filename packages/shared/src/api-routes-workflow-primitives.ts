import { defineRoute } from "./api-routes";
import type {
  WorkflowPrimitiveDeployment,
  WorkflowPrimitiveDeploymentRequest,
  WorkflowPrimitiveDeploymentStatusRequest,
} from "./workflow-primitives-deployment";
import type {
  WorkflowPrimitiveInspection,
  WorkflowStateAddress,
  WorkflowStateHistoryRecord,
  WorkflowStateCommit,
  WorkflowStateCommitResult,
  WorkflowPrimitiveInstance,
  WorkflowScriptReference,
} from "./workflow-primitives";
export const WORKFLOW_PRIMITIVE_ROUTES = {
  deploy: defineRoute<
    { workflowId: string },
    void,
    WorkflowPrimitiveDeploymentRequest,
    WorkflowPrimitiveDeployment
  >("POST", "/api/workflow-primitives/:workflowId/deploy"),
  deploymentStatus: defineRoute<
    { workflowId: string },
    void,
    WorkflowPrimitiveDeploymentStatusRequest,
    WorkflowPrimitiveDeployment
  >("POST", "/api/workflow-primitives/:workflowId/deployment-status"),
  closeAndResumeBacklog: defineRoute<
    { workflowId: string },
    void,
    { runId: string; reason: string },
    WorkflowPrimitiveInstance
  >("POST", "/api/workflow-primitives/:workflowId/close-and-resume-backlog"),
  reconcileSchedule: defineRoute<
    { workflowId: string },
    void,
    { id: string; fence: string; reason: string },
    { schedules: WorkflowPrimitiveInspection["schedules"] }
  >("POST", "/api/workflow-primitives/:workflowId/reconcile-schedule"),
  script: defineRoute<
    { workflowId: string },
    void,
    WorkflowScriptReference,
    { content: string; digest: string }
  >("POST", "/api/workflow-primitives/:workflowId/script-content"),
  log: defineRoute<
    { workflowId: string; executionId: string; digest: string },
    void,
    void,
    { content: string; digest: string }
  >("GET", "/api/workflow-primitives/:workflowId/logs/:executionId/:digest"),
  prepare: defineRoute<
    { workflowId: string },
    void,
    { id: string; version: number },
    { id: string; version: number; status: "ready" }
  >("POST", "/api/workflow-primitives/:workflowId/prepare"),
  resume: defineRoute<
    { workflowId: string },
    void,
    { runId: string; reason: string },
    WorkflowPrimitiveInstance
  >("POST", "/api/workflow-primitives/:workflowId/resume"),
  artifact: defineRoute<
    { workflowId: string; runId: string; name: string; revision: string },
    void,
    void,
    { content: string; digest: string; mediaType: string }
  >("GET", "/api/workflow-primitives/:workflowId/artifacts/:runId/:name/:revision"),
  schedule: defineRoute<
    { workflowId: string },
    void,
    { id: string; enabled: boolean },
    { schedules: WorkflowPrimitiveInspection["schedules"] }
  >("POST", "/api/workflow-primitives/:workflowId/schedules"),
  inspect: defineRoute<{ workflowId: string }, void, void, WorkflowPrimitiveInspection>(
    "GET",
    "/api/workflow-primitives/:workflowId",
  ),
  history: defineRoute<
    { workflowId: string },
    void,
    WorkflowStateAddress,
    { history: WorkflowStateHistoryRecord[] }
  >("POST", "/api/workflow-primitives/:workflowId/history"),
  commit: defineRoute<{ workflowId: string }, void, WorkflowStateCommit, WorkflowStateCommitResult>(
    "POST",
    "/api/workflow-primitives/:workflowId/commit",
  ),
} as const;
