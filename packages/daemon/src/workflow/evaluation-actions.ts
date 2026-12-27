import type { StartWorkflowEvaluationRequest, WorkflowActor } from "@agent-canvas/shared";
import { httpError } from "../http";
import type { WorkflowImprovementStore } from "./improvement-store";
import {
  WorkflowEvaluationServiceError,
  type WorkflowEvaluationService,
} from "./evaluation-service";

const ERROR_STATUS: Record<WorkflowEvaluationServiceError["code"], number> = {
  proposal_unknown: 404,
  proposal_unverifiable: 409,
  case_unknown: 404,
  case_invalid: 422,
  mode_unavailable: 409,
  job_unknown: 404,
  job_conflict: 409,
};

async function translated<T>(work: () => Promise<T> | T) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof WorkflowEvaluationServiceError) {
      throw httpError(ERROR_STATUS[error.code], error.message);
    }
    throw error;
  }
}

export function createWorkflowEvaluationActions({
  improvements,
  evaluations,
  assertLocalWritable,
}: {
  improvements: WorkflowImprovementStore;
  evaluations: WorkflowEvaluationService;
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
      throw httpError(403, "An authoring agent may evaluate only its own proposal.");
    }
    return proposal;
  };

  const requireJob = (
    workflowId: string,
    proposalId: string,
    evaluationId: string,
    actor?: WorkflowActor,
  ) => {
    requireProposal(workflowId, proposalId, actor);
    const job = evaluations.getJob(evaluationId);
    if (!job || job.proposalId !== proposalId) {
      throw httpError(404, `Unknown workflow evaluation: ${evaluationId}`);
    }
    return job;
  };

  return {
    start: (
      workflowId: string,
      proposalId: string,
      request: StartWorkflowEvaluationRequest,
      actor: WorkflowActor,
    ) => {
      assertLocalWritable("Start workflow proposal evaluation");
      requireProposal(workflowId, proposalId, actor);
      return translated(async () => ({ job: await evaluations.start(proposalId, request, actor) }));
    },
    get: (workflowId: string, proposalId: string, evaluationId: string, actor?: WorkflowActor) => ({
      job: requireJob(workflowId, proposalId, evaluationId, actor),
    }),
    reconcile: (
      workflowId: string,
      proposalId: string,
      evaluationId: string,
      actor?: WorkflowActor,
    ) => {
      assertLocalWritable("Reconcile workflow proposal evaluation");
      requireJob(workflowId, proposalId, evaluationId, actor);
      return translated(async () => ({ job: await evaluations.reconcile(evaluationId) }));
    },
  };
}

export type WorkflowEvaluationActions = ReturnType<typeof createWorkflowEvaluationActions>;
