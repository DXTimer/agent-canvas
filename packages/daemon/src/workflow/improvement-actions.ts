import {
  canonicalWorkflowJson,
  type ApplyWorkflowImprovementProposalRequest,
  type ApplyWorkflowImprovementProposalResponse,
  type MutateStandaloneWorkflowDraftRequest,
  type MutateWorkflowDraftResult,
  type ResolveWorkflowImprovementSourcesRequest,
  type ResolveWorkflowImprovementSourcesResponse,
  type SubmitWorkflowImprovementProposalRequest,
  type SubmitWorkflowImprovementProposalResponse,
  type WorkflowActor,
  type WorkflowImprovementProposalResponse,
  type WorkflowImprovementProposalsResponse,
  type WorkflowImprovementSourceSelection,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import {
  WorkflowImprovementStoreError,
  type WorkflowImprovementDatabase,
  type WorkflowImprovementStore,
} from "./improvement-store";
import type { WorkflowStore } from "./store";

export type WorkflowImprovementAuthoring = {
  mutateStandaloneWorkflowDraft(
    workflowId: string,
    input: MutateStandaloneWorkflowDraftRequest,
    actor: WorkflowActor,
  ): MutateWorkflowDraftResult;
};

export type WorkflowImprovementSourceAccess = (input: {
  workflowId: string;
  actor: WorkflowActor;
  selection: WorkflowImprovementSourceSelection;
}) => void;

export type WorkflowSourceAccess = (input: {
  actor: WorkflowActor;
  selection: WorkflowImprovementSourceSelection;
}) => void;

const STORE_ERROR_STATUS: Record<WorkflowImprovementStoreError["code"], number> = {
  invalid_source: 400,
  source_unknown: 404,
  workflow_unknown: 404,
  proposal_stale: 409,
  proposal_invalid: 400,
  proposal_unknown: 404,
  case_invalid: 400,
  case_unknown: 404,
  attempt_invalid: 400,
};

function translateStoreError(error: unknown): never {
  if (error instanceof WorkflowImprovementStoreError) {
    throw Object.assign(httpError(STORE_ERROR_STATUS[error.code], error.message), {
      code: error.code,
    });
  }
  throw error;
}

function withTranslatedErrors<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    return translateStoreError(error);
  }
}

/**
 * Existing workflow.read authority is host-wide for trusted local callers. An
 * agent capability is narrower: selected sessions and runs must resolve to the
 * same durable filesystem context as the owning authoring session.
 */
export function createWorkflowSourceAccess({
  db,
}: {
  db: WorkflowImprovementDatabase;
}): WorkflowSourceAccess {
  return ({ actor, selection }) => {
    if (actor.kind !== "agent") return;
    const owner = db.prepare("SELECT context_id FROM sessions WHERE id = ?").get(actor.id) as
      | { context_id: string }
      | undefined;
    if (!owner) throw httpError(403, "Authoring session is unavailable for source access.");
    if (selection.kind === "session") {
      const source = db
        .prepare("SELECT context_id FROM sessions WHERE id = ?")
        .get(selection.sessionId) as { context_id: string } | undefined;
      if (!source || source.context_id !== owner.context_id) {
        throw httpError(403, "Selected session is outside this authoring session's context.");
      }
      return;
    }
    const run = db
      .prepare("SELECT resolved_executions_json FROM workflow_execution_runs WHERE id = ?")
      .get(selection.runId) as { resolved_executions_json: string } | undefined;
    if (!run) throw httpError(404, `Workflow run ${selection.runId} does not exist.`);
    const resolved = JSON.parse(run.resolved_executions_json) as Record<
      string,
      { contextId?: unknown }
    >;
    const contexts = [
      ...new Set(
        Object.values(resolved)
          .map((entry) => entry.contextId)
          .filter((value): value is string => typeof value === "string" && value.length > 0),
      ),
    ];
    if (!contexts.length || contexts.some((contextId) => contextId !== owner.context_id)) {
      throw httpError(403, "Selected workflow run is outside this authoring session's context.");
    }
  };
}

export function createWorkflowImprovementSourceAccess({
  db,
}: {
  db: WorkflowImprovementDatabase;
}): WorkflowImprovementSourceAccess {
  const assertSourceAccess = createWorkflowSourceAccess({ db });
  return ({ actor, selection }) => assertSourceAccess({ actor, selection });
}

export function createWorkflowImprovementActions({
  store,
  workflowStore,
  authoring,
  assertLocalWritable,
  assertSourceAccess,
}: {
  store: WorkflowImprovementStore;
  workflowStore: WorkflowStore;
  authoring: WorkflowImprovementAuthoring;
  assertLocalWritable: (action: string) => void;
  assertSourceAccess: WorkflowImprovementSourceAccess;
}) {
  const requireWorkflow = (workflowId: string) => {
    if (!workflowStore.getWorkflow(workflowId)) {
      throw httpError(404, `Workflow ${workflowId} does not exist.`);
    }
  };

  const resolveSources = (
    workflowId: string,
    request: ResolveWorkflowImprovementSourcesRequest,
    actor: WorkflowActor,
  ): ResolveWorkflowImprovementSourcesResponse => {
    assertLocalWritable("Capture immutable workflow improvement sources");
    requireWorkflow(workflowId);
    for (const selection of request.selections) {
      assertSourceAccess({ workflowId, actor, selection });
    }
    return withTranslatedErrors(() =>
      store.resolveSourceMaterial(workflowId, request.selections, actor),
    );
  };

  const assertAgentOwnsSnapshots = (actor: WorkflowActor, ids: readonly string[]) => {
    if (actor.kind !== "agent") return;
    for (const id of ids) {
      const snapshot = store.getSourceSnapshot(id);
      if (!snapshot || snapshot.createdBy.kind !== "agent" || snapshot.createdBy.id !== actor.id) {
        throw httpError(403, `Source snapshot ${id} was not resolved by this authoring session.`);
      }
    }
  };

  const submitProposal = (
    workflowId: string,
    request: SubmitWorkflowImprovementProposalRequest,
    actor: WorkflowActor,
  ): SubmitWorkflowImprovementProposalResponse => {
    assertLocalWritable("Submit workflow improvement proposal");
    requireWorkflow(workflowId);
    if (!request.evaluationCases.length) {
      throw httpError(400, "A workflow improvement proposal needs at least one evaluation case.");
    }
    const allSourceIds = [
      ...request.sourceSnapshotIds,
      ...request.evaluationCases.flatMap((evaluationCase) => evaluationCase.sourceSnapshotIds),
    ];
    assertAgentOwnsSnapshots(actor, [...new Set(allSourceIds)]);
    return withTranslatedErrors(() =>
      store.createProposalBundle(
        {
          workflowId,
          baseDraftRevision: request.baseDraftRevision,
          baseLayoutRevision: request.baseLayoutRevision,
          ...(request.baseVersion === undefined ? {} : { baseVersion: request.baseVersion }),
          ...(request.baseExecutableDigest === undefined
            ? {}
            : { baseExecutableDigest: request.baseExecutableDigest }),
          sourceSnapshotIds: request.sourceSnapshotIds,
          mutations: request.mutations,
          rationale: request.rationale,
          createdBy: actor,
        },
        request.evaluationCases,
      ),
    );
  };

  const listProposals = (workflowId: string): WorkflowImprovementProposalsResponse => {
    requireWorkflow(workflowId);
    const proposals = store.listProposals(workflowId);
    const evaluationCases = store.listEvaluationCases(workflowId);
    const sourceSnapshots = [
      ...new Set([
        ...proposals.flatMap((proposal) => proposal.sourceSnapshotIds),
        ...evaluationCases.flatMap((evaluationCase) => evaluationCase.sourceSnapshotIds),
      ]),
    ].flatMap((snapshotId) => {
      const snapshot = store.getSourceSnapshot(snapshotId);
      return snapshot ? [snapshot] : [];
    });
    return {
      proposals,
      sourceSnapshots,
      evaluationCases,
    };
  };

  const getProposal = (
    workflowId: string,
    proposalId: string,
  ): WorkflowImprovementProposalResponse => {
    requireWorkflow(workflowId);
    const proposal = store.getProposal(proposalId);
    if (!proposal || proposal.workflowId !== workflowId) {
      throw httpError(404, `Workflow improvement proposal ${proposalId} does not exist.`);
    }
    const evaluationCases = store.listEvaluationCases(workflowId);
    const sourceSnapshots = [
      ...new Set([
        ...proposal.sourceSnapshotIds,
        ...evaluationCases.flatMap((evaluationCase) => evaluationCase.sourceSnapshotIds),
      ]),
    ].flatMap((snapshotId) => {
      const snapshot = store.getSourceSnapshot(snapshotId);
      return snapshot ? [snapshot] : [];
    });
    return {
      proposal,
      applicability: store.proposalApplicability(proposalId),
      sourceSnapshots,
      evaluationCases,
    };
  };

  const applyProposal = (
    workflowId: string,
    proposalId: string,
    request: ApplyWorkflowImprovementProposalRequest,
    actor: WorkflowActor,
  ): ApplyWorkflowImprovementProposalResponse => {
    const proposal = store.getProposal(proposalId);
    if (!proposal || proposal.workflowId !== workflowId) {
      throw httpError(404, `Workflow improvement proposal ${proposalId} does not exist.`);
    }
    if (proposal.provenanceState !== "computed" || !proposal.proposedExecutableDigest) {
      throw Object.assign(
        httpError(
          409,
          `Proposal ${proposalId} has unverifiable legacy provenance and cannot apply.`,
        ),
        { code: "proposal_unverified" },
      );
    }
    if (
      request.expectedRevision !== proposal.baseDraftRevision ||
      request.expectedLayoutRevision !== proposal.baseLayoutRevision
    ) {
      throw Object.assign(
        httpError(
          409,
          `Proposal ${proposalId} was prepared for draft ${proposal.baseDraftRevision}/${proposal.baseLayoutRevision}; reload and review before applying.`,
        ),
        { code: "proposal_stale" },
      );
    }
    const prior = workflowStore
      .listWorkflowDraftMutations(workflowId)
      .find((record) => record.idempotencyKey === request.clientMutationId);
    if (!prior) {
      const applicability = withTranslatedErrors(() => store.proposalApplicability(proposalId));
      if (!applicability.applicable) {
        throw Object.assign(
          httpError(
            409,
            `Proposal ${proposalId} is stale (${applicability.reason}); reload the current draft and request a new proposal or review a manual merge.`,
          ),
          { code: "proposal_stale", details: applicability },
        );
      }
    } else if (canonicalWorkflowJson(prior.changes) !== canonicalWorkflowJson(proposal.mutations)) {
      throw Object.assign(
        httpError(409, "The apply idempotency key already belongs to a different mutation batch."),
        { code: "draft_conflict" },
      );
    }
    return {
      proposalId,
      mutation: authoring.mutateStandaloneWorkflowDraft(
        workflowId,
        {
          expectedRevision: request.expectedRevision,
          expectedLayoutRevision: request.expectedLayoutRevision,
          clientMutationId: request.clientMutationId,
          mutations: [...proposal.mutations],
        },
        actor,
      ),
    };
  };

  return { resolveSources, submitProposal, listProposals, getProposal, applyProposal };
}

export type WorkflowImprovementActions = ReturnType<typeof createWorkflowImprovementActions>;
