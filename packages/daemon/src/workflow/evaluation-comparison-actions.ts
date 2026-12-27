import type { StartWorkflowEvaluationComparisonRequest, WorkflowActor } from "@agent-canvas/shared";
import { httpError } from "../http";
import {
  WorkflowEvaluationComparisonServiceError,
  type WorkflowEvaluationComparisonService,
} from "./evaluation-comparison-service";
import type { WorkflowImprovementStore } from "./improvement-store";

const ERROR_STATUS: Record<WorkflowEvaluationComparisonServiceError["code"], number> = {
  proposal_unknown: 404,
  proposal_unverifiable: 409,
  case_unknown: 404,
  case_invalid: 422,
  mode_unavailable: 409,
  comparison_unknown: 404,
  comparison_conflict: 409,
};

async function translated<T>(work: () => Promise<T> | T) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof WorkflowEvaluationComparisonServiceError) {
      throw httpError(ERROR_STATUS[error.code], error.message);
    }
    throw error;
  }
}

export function createWorkflowEvaluationComparisonActions({
  improvements,
  comparisons,
  assertLocalWritable,
}: {
  improvements: WorkflowImprovementStore;
  comparisons: WorkflowEvaluationComparisonService;
  assertLocalWritable: (action: string) => void;
}) {
  const requireProposal = (workflowId: string, proposalId: string, actor?: WorkflowActor) => {
    const proposal = improvements.getProposal(proposalId);
    if (!proposal || proposal.workflowId !== workflowId) {
      throw httpError(404, `Unknown workflow improvement proposal: ${proposalId}`);
    }
    if (
      actor?.kind === "agent" &&
      (proposal.createdBy.kind !== "agent" || proposal.createdBy.id !== actor.id)
    ) {
      throw httpError(403, "An authoring agent may compare only its own proposal.");
    }
    return proposal;
  };

  const requireComparison = (
    workflowId: string,
    proposalId: string,
    comparisonId: string,
    actor?: WorkflowActor,
  ) => {
    requireProposal(workflowId, proposalId, actor);
    const comparison = comparisons.getComparison(comparisonId);
    if (
      !comparison ||
      comparison.proposalId !== proposalId ||
      comparison.workflowId !== workflowId
    ) {
      throw httpError(404, `Unknown workflow evaluation comparison: ${comparisonId}`);
    }
    return comparison;
  };

  return {
    start: (
      workflowId: string,
      proposalId: string,
      request: StartWorkflowEvaluationComparisonRequest,
      actor: WorkflowActor,
    ) => {
      assertLocalWritable("Start workflow proposal evaluation comparison");
      requireProposal(workflowId, proposalId, actor);
      return translated(() => comparisons.start(proposalId, request, actor));
    },
    list: (workflowId: string, proposalId: string, actor?: WorkflowActor) => {
      requireProposal(workflowId, proposalId, actor);
      return { comparisons: comparisons.listComparisons(proposalId) };
    },
    get: (workflowId: string, proposalId: string, comparisonId: string, actor?: WorkflowActor) =>
      translated(() =>
        comparisons.getResult(requireComparison(workflowId, proposalId, comparisonId, actor)),
      ),
    reconcile: (
      workflowId: string,
      proposalId: string,
      comparisonId: string,
      actor?: WorkflowActor,
    ) => {
      assertLocalWritable("Reconcile workflow proposal evaluation comparison");
      requireComparison(workflowId, proposalId, comparisonId, actor);
      return translated(() => comparisons.reconcile(comparisonId));
    },
  };
}

export type WorkflowEvaluationComparisonActions = ReturnType<
  typeof createWorkflowEvaluationComparisonActions
>;
