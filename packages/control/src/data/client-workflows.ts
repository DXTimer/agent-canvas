/**
 * Typed control client for the daemon's durable workflow surface.
 *
 * Every call goes through `jsonRequest` (via `routeRequest`), which is the
 * control app's single daemon path: same-origin relative URLs proxied to the
 * daemon, so browser origin enforcement, trust, and error shaping stay
 * exactly where the daemon puts them. Nothing here hand-rolls fetch, auth, or
 * origin handling.
 *
 * This mirrors the read/manual-control boundary the daemon exposes: inspection
 * plus starting a run and delivering one normalized signal. There is
 * deliberately no claim/complete/fail of effects here, because that surface does
 * not exist on the daemon either.
 *
 * Failures propagate as the shared `JsonRequestError`, which carries the daemon's
 * HTTP status — that is what lets the view separate a refused mutation (403)
 * from a resource that disappeared (404) without re-requesting and racing the
 * state it is describing. Read `status` with `jsonRequestStatus`.
 */
import type {
  ActivateStandaloneWorkflowRequest,
  ApplyWorkflowImprovementProposalRequest,
  CancelWorkflowExecutionRequest,
  CreateStandaloneWorkflowRequest,
  CreateWorkflowAuthoringProposalRequest,
  UpdateWorkflowAuthoringProposalRequest,
  ListWorkflowExtractionsQuery,
  MutateStandaloneWorkflowDraftRequest,
  ResolveWorkflowImprovementSourcesRequest,
  ReserveWorkflowExtractionRequest,
  RollbackStandaloneWorkflowRequest,
  StartSelectedWorkflowAuthoringRequest,
  StartWorkflowEvaluationRequest,
  StartWorkflowEvaluationComparisonRequest,
  StartWorkflowRunRequest,
  StartWorkflowExecutionRequest,
  StartWorkflowExtractionAuthoringRequest,
  SubmitWorkflowImprovementProposalRequest,
  UndoStandaloneWorkflowDraftRequest,
  WorkflowDecisionResponseRequest,
  WorkflowEffectStatus,
  WorkflowAttentionListQuery,
  WorkflowEvaluationContextRevisionQuery,
  WorkflowSignal,
} from "@agent-canvas/shared";
import {
  WORKFLOW_EXECUTION_ROUTES,
  WORKFLOW_EXTRACTION_ROUTES,
  WORKFLOW_IMPROVEMENT_ROUTES,
} from "@agent-canvas/shared";
import type {
  BindWorkflowHeraldSourceRequest,
  SetWorkflowHeraldSourceStatusRequest,
  UpdateWorkflowHeraldSourceConfigRequest,
} from "@agent-canvas/shared";
import { WORKFLOW_ROUTES } from "@agent-canvas/shared/api-routes";
import { WORKFLOW_HERALD_ROUTES } from "@agent-canvas/shared";
import type { CreateWorkflowExecutionProfileRequest } from "@agent-canvas/shared";
import { routeRequest } from "./client-request";

export const workflowApi = {
  handlerLibrary: () => routeRequest(WORKFLOW_ROUTES.listHandlerLibrary, { init: { cache: "no-store" } }),
  scriptChecks: (workflowId: string, body: import("@agent-canvas/shared").WorkflowScriptCheckCommand) => routeRequest(WORKFLOW_ROUTES.scriptChecks, { params: { workflowId }, body }),
  proposalScriptChecks: (proposalId: string, body: import("@agent-canvas/shared").WorkflowScriptCheckCommand) => routeRequest(WORKFLOW_ROUTES.proposalScriptChecks, { params: { proposalId }, body }),
  publishHandler: (workflowId: string, body: import("@agent-canvas/shared").PublishWorkflowHandlerRequest) => routeRequest(WORKFLOW_ROUTES.publishHandler, { params: { workflowId }, body }),
  copyHandler: (workflowId: string, body: import("@agent-canvas/shared").CopyWorkflowHandlerRequest) => routeRequest(WORKFLOW_ROUTES.copyHandler, { params: { workflowId }, body }),
  authoringProposals: () => routeRequest(WORKFLOW_ROUTES.listAuthoringProposals, { init: { cache: "no-store" } }),
  authoringProposal: (proposalId: string) => routeRequest(WORKFLOW_ROUTES.getAuthoringProposal, { params: { proposalId }, init: { cache: "no-store" } }),
  createAuthoringProposal: (body: CreateWorkflowAuthoringProposalRequest) => routeRequest(WORKFLOW_ROUTES.createAuthoringProposal, { body }),
  updateAuthoringProposal: (proposalId: string, body: UpdateWorkflowAuthoringProposalRequest) => routeRequest(WORKFLOW_ROUTES.updateAuthoringProposal, { params: { proposalId }, body }),
  saveAuthoringProposal: (proposalId: string, expectedRevision: number) => routeRequest(WORKFLOW_ROUTES.saveAuthoringProposal, { params: { proposalId }, body: { expectedRevision } }),
  rebaseAuthoringProposal: (proposalId: string, expectedRevision: number) => routeRequest(WORKFLOW_ROUTES.rebaseAuthoringProposal, { params: { proposalId }, body: { expectedRevision } }),
  launchAuthoringProposal: (proposalId: string, idempotencyKey: string) => routeRequest(WORKFLOW_ROUTES.launchAuthoringProposal, { params: { proposalId }, body: { idempotencyKey } }),
  heraldSources: () =>
    routeRequest(WORKFLOW_HERALD_ROUTES.listSources, { init: { cache: "no-store" } }),
  heraldSource: (sourceId: string) =>
    routeRequest(WORKFLOW_HERALD_ROUTES.getSource, {
      params: { sourceId },
      init: { cache: "no-store" },
    }),
  updateHeraldSourceConfig: (sourceId: string, request: UpdateWorkflowHeraldSourceConfigRequest) =>
    routeRequest(WORKFLOW_HERALD_ROUTES.updateConfig, { params: { sourceId }, body: request }),
  checkHeraldSource: (sourceId: string) =>
    routeRequest(WORKFLOW_HERALD_ROUTES.check, { params: { sourceId } }),
  setHeraldSourceStatus: (sourceId: string, request: SetWorkflowHeraldSourceStatusRequest) =>
    routeRequest(WORKFLOW_HERALD_ROUTES.setStatus, { params: { sourceId }, body: request }),
  bindHeraldSource: (sourceId: string, request: BindWorkflowHeraldSourceRequest) =>
    routeRequest(WORKFLOW_HERALD_ROUTES.bind, { params: { sourceId }, body: request }),
  listExtractions: (query: ListWorkflowExtractionsQuery) =>
    routeRequest(WORKFLOW_EXTRACTION_ROUTES.list, {
      query,
      init: { cache: "no-store" },
    }),
  reserveExtraction: (request: ReserveWorkflowExtractionRequest) =>
    routeRequest(WORKFLOW_EXTRACTION_ROUTES.reserve, { body: request }),
  workflowExtraction: (extractionId: string) =>
    routeRequest(WORKFLOW_EXTRACTION_ROUTES.get, { params: { extractionId } }),
  startExtractionAuthoring: (
    extractionId: string,
    request: StartWorkflowExtractionAuthoringRequest,
  ) =>
    routeRequest(WORKFLOW_EXTRACTION_ROUTES.startAuthoring, {
      params: { extractionId },
      body: request,
    }),
  evaluationContextRevision: (query: WorkflowEvaluationContextRevisionQuery) =>
    routeRequest(WORKFLOW_IMPROVEMENT_ROUTES.evaluationContextRevision, {
      query,
      init: { cache: "no-store" },
    }),
  standalone: () => routeRequest(WORKFLOW_ROUTES.listStandaloneWorkflows),
  createStandalone: (request: CreateStandaloneWorkflowRequest) =>
    routeRequest(WORKFLOW_ROUTES.createStandaloneWorkflow, { body: request }),
  standaloneDetail: (workflowId: string) =>
    routeRequest(WORKFLOW_ROUTES.getStandaloneWorkflow, { params: { workflowId } }),
  standaloneDraft: (workflowId: string) =>
    routeRequest(WORKFLOW_ROUTES.getStandaloneWorkflowDraft, { params: { workflowId } }),
  mutateStandaloneDraft: (workflowId: string, request: MutateStandaloneWorkflowDraftRequest) =>
    routeRequest(WORKFLOW_ROUTES.mutateStandaloneWorkflowDraft, {
      params: { workflowId },
      body: request,
    }),
  standaloneDraftMutations: (workflowId: string) =>
    routeRequest(WORKFLOW_ROUTES.listStandaloneWorkflowDraftMutations, {
      params: { workflowId },
    }),
  startSelectedStandaloneAuthoring: (
    workflowId: string,
    request: StartSelectedWorkflowAuthoringRequest,
  ) =>
    routeRequest(WORKFLOW_ROUTES.startSelectedStandaloneWorkflowAuthoring, {
      params: { workflowId },
      body: request,
    }),
  undoStandaloneDraft: (workflowId: string, request: UndoStandaloneWorkflowDraftRequest) =>
    routeRequest(WORKFLOW_ROUTES.undoStandaloneWorkflowDraft, {
      params: { workflowId },
      body: request,
    }),
  activateStandalone: (workflowId: string, request: ActivateStandaloneWorkflowRequest) =>
    routeRequest(WORKFLOW_ROUTES.activateStandaloneWorkflow, {
      params: { workflowId },
      body: request,
    }),
  standaloneVersions: (workflowId: string) =>
    routeRequest(WORKFLOW_ROUTES.listStandaloneWorkflowVersions, { params: { workflowId } }),
  standaloneVersion: (workflowId: string, version: number) =>
    routeRequest(WORKFLOW_ROUTES.getStandaloneWorkflowVersion, {
      params: { workflowId, version: String(version) },
    }),
  rollbackStandalone: (workflowId: string, request: RollbackStandaloneWorkflowRequest) =>
    routeRequest(WORKFLOW_ROUTES.rollbackStandaloneWorkflow, {
      params: { workflowId },
      body: request,
    }),
  executionRuns: (query?: { workflowId?: string; status?: string }) =>
    routeRequest(WORKFLOW_EXECUTION_ROUTES.listRuns, { query }),
  latestRuns: () => routeRequest(WORKFLOW_EXECUTION_ROUTES.latestRuns),
  workflowAttention: (query?: WorkflowAttentionListQuery) =>
    routeRequest(WORKFLOW_EXECUTION_ROUTES.listAttention, { query }),
  executionProfiles: () => routeRequest(WORKFLOW_EXECUTION_ROUTES.listProfiles),
  createExecutionProfile: (
request: CreateWorkflowExecutionProfileRequest) => routeRequest(WORKFLOW_EXECUTION_ROUTES.createProfile, { body: request }),
  startExecution: (request: StartWorkflowExecutionRequest) =>
    routeRequest(WORKFLOW_EXECUTION_ROUTES.startRun, { body: request }),
  executionRun: (runId: string) =>
    routeRequest(WORKFLOW_EXECUTION_ROUTES.getRun, { params: { runId } }),
  cancelExecution: (runId: string, request: CancelWorkflowExecutionRequest) =>
    routeRequest(WORKFLOW_EXECUTION_ROUTES.cancelRun, { params: { runId }, body: request }),
  respondExecutionDecision: (
    runId: string,
    decisionId: string,
    request: WorkflowDecisionResponseRequest,
  ) =>
    routeRequest(WORKFLOW_EXECUTION_ROUTES.respondDecision, {
      params: { runId, decisionId },
      body: request,
    }),
  executionAttempts: (runId: string) =>
    routeRequest(WORKFLOW_EXECUTION_ROUTES.listAttempts, { params: { runId } }),
  executionDecisions: (runId: string) =>
    routeRequest(WORKFLOW_EXECUTION_ROUTES.listDecisions, { params: { runId } }),
  executionEvidence: (runId: string) =>
    routeRequest(WORKFLOW_EXECUTION_ROUTES.listEvidence, { params: { runId } }),
  executionArtifacts: (runId: string) =>
    routeRequest(WORKFLOW_EXECUTION_ROUTES.listArtifacts, { params: { runId } }),
  resolveImprovementSources: (
    workflowId: string,
    request: ResolveWorkflowImprovementSourcesRequest,
  ) =>
    routeRequest(WORKFLOW_IMPROVEMENT_ROUTES.resolveSources, {
      params: { workflowId },
      body: request,
    }),
  improvementProposals: (workflowId: string) =>
    routeRequest(WORKFLOW_IMPROVEMENT_ROUTES.listProposals, { params: { workflowId } }),
  improvementProposal: (workflowId: string, proposalId: string) =>
    routeRequest(WORKFLOW_IMPROVEMENT_ROUTES.getProposal, {
      params: { workflowId, proposalId },
    }),
  submitImprovementProposal: (
    workflowId: string,
    request: SubmitWorkflowImprovementProposalRequest,
  ) =>
    routeRequest(WORKFLOW_IMPROVEMENT_ROUTES.submitProposal, {
      params: { workflowId },
      body: request,
    }),
  applyImprovementProposal: (
    workflowId: string,
    proposalId: string,
    request: ApplyWorkflowImprovementProposalRequest,
  ) =>
    routeRequest(WORKFLOW_IMPROVEMENT_ROUTES.applyProposal, {
      params: { workflowId, proposalId },
      body: request,
    }),
  startEvaluation: (
    workflowId: string,
    proposalId: string,
    request: StartWorkflowEvaluationRequest,
  ) =>
    routeRequest(WORKFLOW_IMPROVEMENT_ROUTES.startEvaluation, {
      params: { workflowId, proposalId },
      body: request,
    }),
  evaluation: (workflowId: string, proposalId: string, evaluationId: string) =>
    routeRequest(WORKFLOW_IMPROVEMENT_ROUTES.getEvaluation, {
      params: { workflowId, proposalId, evaluationId },
    }),
  reconcileEvaluation: (workflowId: string, proposalId: string, evaluationId: string) =>
    routeRequest(WORKFLOW_IMPROVEMENT_ROUTES.reconcileEvaluation, {
      params: { workflowId, proposalId, evaluationId },
    }),
  startEvaluationComparison: (
    workflowId: string,
    proposalId: string,
    request: StartWorkflowEvaluationComparisonRequest,
  ) =>
    routeRequest(WORKFLOW_IMPROVEMENT_ROUTES.startEvaluationComparison, {
      params: { workflowId, proposalId },
      body: request,
    }),
  evaluationComparisons: (workflowId: string, proposalId: string) =>
    routeRequest(WORKFLOW_IMPROVEMENT_ROUTES.listEvaluationComparisons, {
      params: { workflowId, proposalId },
    }),
  evaluationComparison: (workflowId: string, proposalId: string, comparisonId: string) =>
    routeRequest(WORKFLOW_IMPROVEMENT_ROUTES.getEvaluationComparison, {
      params: { workflowId, proposalId, comparisonId },
    }),
  reconcileEvaluationComparison: (workflowId: string, proposalId: string, comparisonId: string) =>
    routeRequest(WORKFLOW_IMPROVEMENT_ROUTES.reconcileEvaluationComparison, {
      params: { workflowId, proposalId, comparisonId },
    }),
  definitions: () => routeRequest(WORKFLOW_ROUTES.listWorkflowDefinitions),
  definition: (procedureId: string, version: number) =>
    routeRequest(WORKFLOW_ROUTES.getWorkflowDefinition, {
      params: { procedureId, version: String(version) },
    }),
  workstreams: () => routeRequest(WORKFLOW_ROUTES.listWorkflowWorkstreams),
  workstream: (workstreamId: string) =>
    routeRequest(WORKFLOW_ROUTES.getWorkflowWorkstream, { params: { workstreamId } }),
  runs: (query?: { workstreamId?: string; subjectId?: string; active?: boolean }) =>
    routeRequest(WORKFLOW_ROUTES.listWorkflowRuns, {
      query: {
        workstreamId: query?.workstreamId,
        subjectKind: query?.subjectId ? "pull_request" : undefined,
        subjectId: query?.subjectId,
        active: query?.active,
      },
    }),
  run: (runId: string) => routeRequest(WORKFLOW_ROUTES.getWorkflowRun, { params: { runId } }),
  signals: (runId: string) =>
    routeRequest(WORKFLOW_ROUTES.listWorkflowSignals, { params: { runId } }),
  effects: (runId: string, status?: WorkflowEffectStatus) =>
    routeRequest(WORKFLOW_ROUTES.listWorkflowEffects, { params: { runId }, query: { status } }),
  replay: (runId: string) =>
    routeRequest(WORKFLOW_ROUTES.replayWorkflowRun, { params: { runId } }),
  startPrReadiness: (request: StartWorkflowRunRequest) =>
    routeRequest(WORKFLOW_ROUTES.startWorkflowRun, { body: request }),
  deliverSignal: (runId: string, signal: WorkflowSignal) =>
    routeRequest(WORKFLOW_ROUTES.deliverWorkflowSignal, { params: { runId }, body: { signal } }),
};

export type WorkflowApi = typeof workflowApi;
