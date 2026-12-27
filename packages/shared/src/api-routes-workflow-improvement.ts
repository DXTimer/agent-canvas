import { defineRoute } from "./api-routes";
import type {
  ApplyWorkflowImprovementProposalRequest,
  ApplyWorkflowImprovementProposalResponse,
  ResolveWorkflowImprovementSourcesRequest,
  ResolveWorkflowImprovementSourcesResponse,
  StartWorkflowEvaluationRequest,
  StartWorkflowEvaluationComparisonRequest,
  StartWorkflowEvaluationComparisonResponse,
  StartWorkflowEvaluationResponse,
  SubmitWorkflowImprovementProposalRequest,
  SubmitWorkflowImprovementProposalResponse,
  WorkflowImprovementProposalResponse,
  WorkflowImprovementProposalsResponse,
  WorkflowEvaluationJobResponse,
  WorkflowEvaluationComparisonResponse,
  WorkflowEvaluationComparisonsResponse,
  WorkflowEvaluationContextRevisionQuery,
  WorkflowEvaluationContextRevisionResponse,
} from "./workflow-improvement";

export const WORKFLOW_IMPROVEMENT_ROUTES = {
  evaluationContextRevision: defineRoute<
    void,
    WorkflowEvaluationContextRevisionQuery,
    void,
    WorkflowEvaluationContextRevisionResponse
  >("GET", "/api/workflows/evaluation-context-revision"),
  resolveSources: defineRoute<
    { workflowId: string },
    void,
    ResolveWorkflowImprovementSourcesRequest,
    ResolveWorkflowImprovementSourcesResponse
  >("POST", "/api/workflows/:workflowId/improvement-sources"),
  listProposals: defineRoute<
    { workflowId: string },
    void,
    void,
    WorkflowImprovementProposalsResponse
  >("GET", "/api/workflows/:workflowId/improvement-proposals"),
  getProposal: defineRoute<
    { workflowId: string; proposalId: string },
    void,
    void,
    WorkflowImprovementProposalResponse
  >("GET", "/api/workflows/:workflowId/improvement-proposals/:proposalId"),
  submitProposal: defineRoute<
    { workflowId: string },
    void,
    SubmitWorkflowImprovementProposalRequest,
    SubmitWorkflowImprovementProposalResponse
  >("POST", "/api/workflows/:workflowId/improvement-proposals"),
  applyProposal: defineRoute<
    { workflowId: string; proposalId: string },
    void,
    ApplyWorkflowImprovementProposalRequest,
    ApplyWorkflowImprovementProposalResponse
  >("POST", "/api/workflows/:workflowId/improvement-proposals/:proposalId/apply"),
  startEvaluation: defineRoute<
    { workflowId: string; proposalId: string },
    void,
    StartWorkflowEvaluationRequest,
    StartWorkflowEvaluationResponse
  >("POST", "/api/workflows/:workflowId/improvement-proposals/:proposalId/evaluations"),
  getEvaluation: defineRoute<
    { workflowId: string; proposalId: string; evaluationId: string },
    void,
    void,
    WorkflowEvaluationJobResponse
  >(
    "GET",
    "/api/workflows/:workflowId/improvement-proposals/:proposalId/evaluations/:evaluationId",
  ),
  reconcileEvaluation: defineRoute<
    { workflowId: string; proposalId: string; evaluationId: string },
    void,
    void,
    WorkflowEvaluationJobResponse
  >(
    "POST",
    "/api/workflows/:workflowId/improvement-proposals/:proposalId/evaluations/:evaluationId/reconcile",
  ),
  startEvaluationComparison: defineRoute<
    { workflowId: string; proposalId: string },
    void,
    StartWorkflowEvaluationComparisonRequest,
    StartWorkflowEvaluationComparisonResponse
  >("POST", "/api/workflows/:workflowId/improvement-proposals/:proposalId/evaluation-comparisons"),
  listEvaluationComparisons: defineRoute<
    { workflowId: string; proposalId: string },
    void,
    void,
    WorkflowEvaluationComparisonsResponse
  >("GET", "/api/workflows/:workflowId/improvement-proposals/:proposalId/evaluation-comparisons"),
  getEvaluationComparison: defineRoute<
    { workflowId: string; proposalId: string; comparisonId: string },
    void,
    void,
    WorkflowEvaluationComparisonResponse
  >(
    "GET",
    "/api/workflows/:workflowId/improvement-proposals/:proposalId/evaluation-comparisons/:comparisonId",
  ),
  reconcileEvaluationComparison: defineRoute<
    { workflowId: string; proposalId: string; comparisonId: string },
    void,
    void,
    WorkflowEvaluationComparisonResponse
  >(
    "POST",
    "/api/workflows/:workflowId/improvement-proposals/:proposalId/evaluation-comparisons/:comparisonId/reconcile",
  ),
} as const;
