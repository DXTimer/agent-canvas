/**
 * Route table for the `workflow` subsystem (Issue #9 item 5(a) rollout).
 * Covers every endpoint `daemon/src/workflow/http-routes.ts` handles today —
 * procedure definitions, workstreams, durable runs, signals, effects, and
 * replay.
 *
 * `daemon/src/workflow/http-routes.ts` is a segment router: it decodes every
 * path segment with `decodeURIComponent` up front (`.slice(2).map(...)`)
 * before comparing any of them, including the static literal segments
 * ("definitions", "runs", "signals", …). `matchApiRoute` compares raw,
 * still-encoded segments, so the daemon side re-decodes the whole pathname
 * (not just captured `:param` values) before calling `matchApiRoute`, to
 * keep that decode-before-compare timing byte-identical to the segment
 * router it replaces. See that file's dispatcher for the exact mechanism.
 */

import { defineRoute } from "./api-routes";
import type {
  DeliverWorkflowSignalRequest,
  DeliverWorkflowSignalResponse,
  StartWorkflowRunRequest,
  StartWorkflowRunResponse,
  WorkflowDefinitionResponse,
  WorkflowDefinitionsResponse,
  WorkflowEffectsResponse,
  WorkflowReplayResponse,
  WorkflowRunResponse,
  WorkflowRunsResponse,
  WorkflowSignalsResponse,
  WorkflowWorkstreamResponse,
  WorkflowWorkstreamsResponse,
} from "./workflow-api";
import type {
  ActivateStandaloneWorkflowRequest,
  ActivateStandaloneWorkflowResponse,
  CreateStandaloneWorkflowRequest,
  CreateStandaloneWorkflowResponse,
  MutateStandaloneWorkflowDraftRequest,
  MutateWorkflowDraftResult,
  RollbackStandaloneWorkflowRequest,
  RollbackStandaloneWorkflowResponse,
  StandaloneWorkflowResponse,
  StandaloneWorkflowsResponse,
  UndoStandaloneWorkflowDraftRequest,
  WorkflowDraftMutationsResponse,
  WorkflowDraftResponse,
  WorkflowVersionResponse,
  WorkflowVersionsResponse,
} from "./workflow-authoring";
import type {
  StartSelectedWorkflowAuthoringRequest,
  StartSelectedWorkflowAuthoringResponse,
} from "./workflow-selected-authoring";
import type {
  WorkflowAuthoringProposal,
  CreateWorkflowAuthoringProposalRequest,
  UpdateWorkflowAuthoringProposalRequest,
  SaveWorkflowAuthoringProposalRequest,
  LaunchWorkflowAuthoringProposalRequest,
} from "./workflow-authoring-proposal";
import type { SessionLaunchResponse } from "./sessions";
import type {
  PublishWorkflowHandlerRequest,
  PublishWorkflowHandlerResponse,
  WorkflowHandlerLibraryVersion,
} from "./workflow-handler-authoring";

export const WORKFLOW_ROUTES = {
  scriptChecks: defineRoute<
    { workflowId: string },
    void,
    import("./workflow-script-check").WorkflowScriptCheckCommand,
    {
      readiness: import("./workflow-script-check").WorkflowAuthoringReadiness;
      issues: import("./workflow-authoring").WorkflowValidationIssue[];
    }
  >("POST", "/api/workflows/:workflowId/script-checks"),
  proposalScriptChecks: defineRoute<
    { proposalId: string },
    void,
    import("./workflow-script-check").WorkflowScriptCheckCommand,
    {
      readiness: import("./workflow-script-check").WorkflowAuthoringReadiness;
      issues: import("./workflow-authoring").WorkflowValidationIssue[];
    }
  >("POST", "/api/workflows/authoring-proposals/:proposalId/script-checks"),
  listHandlerLibrary: defineRoute<void, void, void, { handlers: WorkflowHandlerLibraryVersion[] }>(
    "GET",
    "/api/workflows/handler-library",
  ),
  publishHandler: defineRoute<
    { workflowId: string },
    void,
    PublishWorkflowHandlerRequest,
    PublishWorkflowHandlerResponse
  >("POST", "/api/workflows/:workflowId/handlers/publish"),
  copyHandler: defineRoute<
    { workflowId: string },
    void,
    import("./workflow-handler-authoring").CopyWorkflowHandlerRequest,
    MutateWorkflowDraftResult
  >("POST", "/api/workflows/:workflowId/handlers/local-copy"),
  preflightAuthoringProvider: defineRoute<
    { providerInstanceId: string },
    void,
    void,
    { contextId: string; hostId: string; runtimeAdapter: string }
  >("GET", "/api/workflows/authoring-providers/:providerInstanceId/preflight"),
  listAuthoringProposals: defineRoute<void, void, void, { proposals: WorkflowAuthoringProposal[] }>(
    "GET",
    "/api/workflows/authoring-proposals",
  ),
  createAuthoringProposal: defineRoute<
    void,
    void,
    CreateWorkflowAuthoringProposalRequest,
    { proposal: WorkflowAuthoringProposal }
  >("POST", "/api/workflows/authoring-proposals"),
  getAuthoringProposal: defineRoute<
    { proposalId: string },
    void,
    void,
    { proposal: WorkflowAuthoringProposal }
  >("GET", "/api/workflows/authoring-proposals/:proposalId"),
  updateAuthoringProposal: defineRoute<
    { proposalId: string },
    void,
    UpdateWorkflowAuthoringProposalRequest,
    { proposal: WorkflowAuthoringProposal }
  >("POST", "/api/workflows/authoring-proposals/:proposalId/updates"),
  relayAuthoringProposalUpdate: defineRoute<
    { proposalId: string },
    void,
    UpdateWorkflowAuthoringProposalRequest & { agentSessionId: string },
    { proposal: WorkflowAuthoringProposal }
  >("POST", "/api/workflows/authoring-proposals/:proposalId/agent-updates"),
  relayAuthoringPrimitive: defineRoute<
    { proposalId: string },
    void,
    { agentSessionId: string; operation: string; request: Record<string, unknown> },
    unknown
  >("POST", "/api/workflows/authoring-proposals/:proposalId/agent-primitives"),
  saveAuthoringProposal: defineRoute<
    { proposalId: string },
    void,
    SaveWorkflowAuthoringProposalRequest,
    { proposal: WorkflowAuthoringProposal }
  >("POST", "/api/workflows/authoring-proposals/:proposalId/save"),
  rebaseAuthoringProposal: defineRoute<
    { proposalId: string },
    void,
    SaveWorkflowAuthoringProposalRequest,
    { proposal: WorkflowAuthoringProposal }
  >("POST", "/api/workflows/authoring-proposals/:proposalId/rebase"),
  launchAuthoringProposal: defineRoute<
    { proposalId: string },
    void,
    LaunchWorkflowAuthoringProposalRequest,
    SessionLaunchResponse
  >("POST", "/api/workflows/authoring-proposals/:proposalId/launch"),
  listStandaloneWorkflows: defineRoute<void, void, void, StandaloneWorkflowsResponse>(
    "GET",
    "/api/workflows",
  ),
  createStandaloneWorkflow: defineRoute<
    void,
    void,
    CreateStandaloneWorkflowRequest,
    CreateStandaloneWorkflowResponse
  >("POST", "/api/workflows"),
  getStandaloneWorkflow: defineRoute<
    { workflowId: string },
    void,
    void,
    StandaloneWorkflowResponse
  >("GET", "/api/workflows/:workflowId"),
  getStandaloneWorkflowDraft: defineRoute<
    { workflowId: string },
    void,
    void,
    WorkflowDraftResponse
  >("GET", "/api/workflows/:workflowId/draft"),
  mutateStandaloneWorkflowDraft: defineRoute<
    { workflowId: string },
    void,
    MutateStandaloneWorkflowDraftRequest,
    MutateWorkflowDraftResult
  >("POST", "/api/workflows/:workflowId/draft/mutations"),
  listStandaloneWorkflowDraftMutations: defineRoute<
    { workflowId: string },
    void,
    void,
    WorkflowDraftMutationsResponse
  >("GET", "/api/workflows/:workflowId/draft/mutations"),
  startSelectedStandaloneWorkflowAuthoring: defineRoute<
    { workflowId: string },
    void,
    StartSelectedWorkflowAuthoringRequest,
    StartSelectedWorkflowAuthoringResponse
  >("POST", "/api/workflows/:workflowId/authoring-sessions"),
  undoStandaloneWorkflowDraft: defineRoute<
    { workflowId: string },
    void,
    UndoStandaloneWorkflowDraftRequest,
    MutateWorkflowDraftResult
  >("POST", "/api/workflows/:workflowId/draft/undo"),
  activateStandaloneWorkflow: defineRoute<
    { workflowId: string },
    void,
    ActivateStandaloneWorkflowRequest,
    ActivateStandaloneWorkflowResponse
  >("POST", "/api/workflows/:workflowId/activate"),
  listStandaloneWorkflowVersions: defineRoute<
    { workflowId: string },
    void,
    void,
    WorkflowVersionsResponse
  >("GET", "/api/workflows/:workflowId/versions"),
  getStandaloneWorkflowVersion: defineRoute<
    { workflowId: string; version: string },
    void,
    void,
    WorkflowVersionResponse
  >("GET", "/api/workflows/:workflowId/versions/:version"),
  rollbackStandaloneWorkflow: defineRoute<
    { workflowId: string },
    void,
    RollbackStandaloneWorkflowRequest,
    RollbackStandaloneWorkflowResponse
  >("POST", "/api/workflows/:workflowId/rollback"),
  listWorkflowDefinitions: defineRoute<
    void,
    { procedureId?: string },
    void,
    WorkflowDefinitionsResponse
  >("GET", "/api/workflows/definitions"),
  getWorkflowDefinition: defineRoute<
    { procedureId: string; version: string },
    void,
    void,
    WorkflowDefinitionResponse
  >("GET", "/api/workflows/definitions/:procedureId/:version"),
  listWorkflowWorkstreams: defineRoute<void, void, void, WorkflowWorkstreamsResponse>(
    "GET",
    "/api/workflows/workstreams",
  ),
  getWorkflowWorkstream: defineRoute<
    { workstreamId: string },
    void,
    void,
    WorkflowWorkstreamResponse
  >("GET", "/api/workflows/workstreams/:workstreamId"),
  listWorkflowRuns: defineRoute<
    void,
    {
      workstreamId?: string;
      subjectKind?: "pull_request";
      subjectId?: string;
      active?: boolean;
    },
    void,
    WorkflowRunsResponse
  >("GET", "/api/workflows/runs"),
  startWorkflowRun: defineRoute<void, void, StartWorkflowRunRequest, StartWorkflowRunResponse>(
    "POST",
    "/api/workflows/runs",
  ),
  getWorkflowRun: defineRoute<{ runId: string }, void, void, WorkflowRunResponse>(
    "GET",
    "/api/workflows/runs/:runId",
  ),
  listWorkflowSignals: defineRoute<{ runId: string }, void, void, WorkflowSignalsResponse>(
    "GET",
    "/api/workflows/runs/:runId/signals",
  ),
  deliverWorkflowSignal: defineRoute<
    { runId: string },
    void,
    DeliverWorkflowSignalRequest,
    DeliverWorkflowSignalResponse
  >("POST", "/api/workflows/runs/:runId/signals"),
  listWorkflowEffects: defineRoute<
    { runId: string },
    { status?: string },
    void,
    WorkflowEffectsResponse
  >("GET", "/api/workflows/runs/:runId/effects"),
  replayWorkflowRun: defineRoute<{ runId: string }, void, void, WorkflowReplayResponse>(
    "GET",
    "/api/workflows/runs/:runId/replay",
  ),
} as const;
