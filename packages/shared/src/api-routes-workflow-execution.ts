import { defineRoute } from "./api-routes";
import type {
  CancelWorkflowExecutionRequest,
  RecoverWorkflowExecutionRequest,
  StartWorkflowExecutionRequest,
  WorkflowDecisionResponseRequest,
  WorkflowExecutionArtifactsResponse,
  WorkflowExecutionAttemptsResponse,
  WorkflowExecutionDecisionsResponse,
  WorkflowExecutionEvidenceResponse,
  WorkflowExecutionListResponse,
  WorkflowExecutionResponse,
  WorkflowLatestRunsResponse,
  WorkflowExecutionRecoveryEventsResponse,
  WorkflowExecutionRecoveryResponse,
} from "./workflow-execution";
import type {
  CreateWorkflowExecutionProfileRequest,
  WorkflowExecutionProfileListResponse,
  WorkflowExecutionProfileResponse,
} from "./workflow-execution-profiles";
import type {
  WorkflowAttentionListQuery,
  WorkflowAttentionListResponse,
} from "./workflow-attention";

export const WORKFLOW_EXECUTION_ROUTES = {
  listAttention: defineRoute<void, WorkflowAttentionListQuery, void, WorkflowAttentionListResponse>(
    "GET",
    "/api/workflow-attention",
  ),
  listProfiles: defineRoute<void, void, void, WorkflowExecutionProfileListResponse>(
    "GET",
    "/api/workflow-execution-profiles",
  ),
  createProfile: defineRoute<
    void,
    void,
    CreateWorkflowExecutionProfileRequest,
    WorkflowExecutionProfileResponse
  >("POST", "/api/workflow-execution-profiles"),
  listRuns: defineRoute<
    void,
    { workflowId?: string; status?: string },
    void,
    WorkflowExecutionListResponse
  >("GET", "/api/workflow-runs"),
  // Matched before getRun: "latest" would otherwise read as a run id.
  latestRuns: defineRoute<void, void, void, WorkflowLatestRunsResponse>(
    "GET",
    "/api/workflow-runs/latest",
  ),
  startRun: defineRoute<void, void, StartWorkflowExecutionRequest, WorkflowExecutionResponse>(
    "POST",
    "/api/workflow-runs",
  ),
  getRun: defineRoute<{ runId: string }, void, void, WorkflowExecutionResponse>(
    "GET",
    "/api/workflow-runs/:runId",
  ),
  cancelRun: defineRoute<
    { runId: string },
    void,
    CancelWorkflowExecutionRequest,
    WorkflowExecutionResponse
  >("POST", "/api/workflow-runs/:runId/cancel"),
  recoverStep: defineRoute<
    { runId: string; stepId: string },
    void,
    RecoverWorkflowExecutionRequest,
    WorkflowExecutionRecoveryResponse
  >("POST", "/api/workflow-runs/:runId/steps/:stepId/recover"),
  listRecoveryEvents: defineRoute<
    { runId: string },
    void,
    void,
    WorkflowExecutionRecoveryEventsResponse
  >("GET", "/api/workflow-runs/:runId/recovery-events"),
  listAttempts: defineRoute<{ runId: string }, void, void, WorkflowExecutionAttemptsResponse>(
    "GET",
    "/api/workflow-runs/:runId/attempts",
  ),
  listDecisions: defineRoute<{ runId: string }, void, void, WorkflowExecutionDecisionsResponse>(
    "GET",
    "/api/workflow-runs/:runId/decisions",
  ),
  respondDecision: defineRoute<
    { runId: string; decisionId: string },
    void,
    WorkflowDecisionResponseRequest,
    WorkflowExecutionResponse
  >("POST", "/api/workflow-runs/:runId/decisions/:decisionId/respond"),
  listEvidence: defineRoute<{ runId: string }, void, void, WorkflowExecutionEvidenceResponse>(
    "GET",
    "/api/workflow-runs/:runId/evidence",
  ),
  listArtifacts: defineRoute<{ runId: string }, void, void, WorkflowExecutionArtifactsResponse>(
    "GET",
    "/api/workflow-runs/:runId/artifacts",
  ),
} as const;
