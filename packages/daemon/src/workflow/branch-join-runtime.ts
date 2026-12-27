import {
  resolveWorkflowAnyJoin,
  resolveWorkflowSelectedJoin,
  selectWorkflowBranchOutcome,
  type WorkflowAnyJoinCandidate,
  type WorkflowBranchStepV4,
  type WorkflowJoinSelectionRecord,
  type WorkflowJoinTerminalPolicy,
  type WorkflowSelectedJoinCandidate,
  type WorkflowSelectedJoinRoute,
} from "../../../shared/src/workflow-branch-join-contract";
import {
  WorkflowBranchJoinSelectionStoreError,
  type FenceWorkflowBranchJoinCancellationInput,
  type StoredWorkflowBranchCancellation,
  type StoredWorkflowBranchJoinCancellation,
  type StoredWorkflowBranchJoinSelection,
  type StoredWorkflowBranchSelection,
  type WorkflowBranchJoinSelectionStore,
} from "./branch-join-selection-store";

export type WorkflowBranchJoinReady = {
  state: "ready";
  decision: StoredWorkflowBranchJoinSelection;
  replayed: boolean;
};

export type WorkflowBranchJoinCancelled = {
  state: "cancelled";
  decision?: StoredWorkflowBranchJoinCancellation;
};

export type WorkflowAnyJoinRuntimeResult =
  | WorkflowBranchJoinReady
  | WorkflowBranchJoinCancelled
  | { state: "invalid"; reason: string }
  | { state: "waiting" }
  | { state: "needs_attention"; reason: "unknown_completion" | "imported_inert" }
  | { state: "exhausted"; outcome: WorkflowJoinTerminalPolicy };

export type WorkflowSelectedJoinRuntimeResult = WorkflowAnyJoinRuntimeResult;

export type WorkflowBranchRuntimeResult =
  | {
      state: "selected";
      outcomeId: string;
      decision: StoredWorkflowBranchSelection;
      replayed: boolean;
    }
  | { state: "cancelled"; decision?: StoredWorkflowBranchCancellation }
  | { state: "waiting" }
  | { state: "needs_attention"; reason: "unknown_completion" | "imported_inert" }
  | { state: "unavailable"; sourceStatus: "failed" | "skipped" | "cancelled" }
  | { state: "invalid"; reason: string };

export type WorkflowBranchJoinRuntimeCancellation =
  | { fenced: false }
  | { fenced: true; cancellationFence: string; cancelledAt: string };

function exactCandidateUniverse(
  predecessorStepIds: readonly string[],
  candidates: readonly { stepId: string }[],
): boolean {
  const expected = new Set(predecessorStepIds);
  const actual = new Set(candidates.map((candidate) => candidate.stepId));
  return (
    expected.size === predecessorStepIds.length &&
    actual.size === candidates.length &&
    expected.size === actual.size &&
    [...expected].every((stepId) => actual.has(stepId))
  );
}

function replayedSelection(
  existing: StoredWorkflowBranchJoinSelection,
  expectedKind: WorkflowJoinSelectionRecord["joinKind"],
): WorkflowBranchJoinReady {
  if (existing.selection.joinKind !== expectedKind) {
    throw new WorkflowBranchJoinSelectionStoreError(
      "conflict",
      `Persisted ${existing.selection.joinKind.toUpperCase()} selection cannot resolve a ${expectedKind.toUpperCase()} join.`,
    );
  }
  return { state: "ready", decision: existing, replayed: true };
}

function invalidStoreReason(error: unknown): string | undefined {
  return error instanceof WorkflowBranchJoinSelectionStoreError && error.code === "invalid"
    ? error.message
    : undefined;
}

/**
 * Transaction-neutral runtime seam. The scheduler owns the surrounding transaction and may mark
 * the step ready only after this function returns a durable `ready.decision`.
 */
export function createWorkflowBranchJoinRuntime({
  store,
}: {
  store: WorkflowBranchJoinSelectionStore;
}) {
  const evaluateAnyJoin = (input: {
    runId: string;
    joinStepId: string;
    predecessorStepIds: readonly string[];
    onExhausted: WorkflowJoinTerminalPolicy;
    selectionFence: string;
    selectedAt: string;
    cancellation: WorkflowBranchJoinRuntimeCancellation;
  }): WorkflowAnyJoinRuntimeResult => {
    const existing = store.getDecision(input.runId, input.joinStepId);
    if (existing?.state === "cancelled") return { state: "cancelled", decision: existing };
    if (existing?.state === "inert") return { state: "needs_attention", reason: "imported_inert" };
    if (existing?.state === "selected") return replayedSelection(existing, "any");
    if (input.cancellation.fenced) {
      const cancelled = store.fenceCancellation({
        runId: input.runId,
        joinStepId: input.joinStepId,
        cancellationFence: input.cancellation.cancellationFence,
        cancelledAt: input.cancellation.cancelledAt,
      });
      return cancelled.outcome === "already_selected"
        ? replayedSelection(cancelled.decision, "any")
        : { state: "cancelled", decision: cancelled.decision };
    }

    let candidates;
    try {
      candidates = store.readPredecessors(input.runId, input.predecessorStepIds);
    } catch (error) {
      const reason = invalidStoreReason(error);
      if (reason) return { state: "invalid", reason };
      throw error;
    }
    const resolution = resolveWorkflowAnyJoin({
      predecessorStepIds: input.predecessorStepIds,
      candidates: candidates as readonly WorkflowAnyJoinCandidate[],
      onExhausted: input.onExhausted,
      cancellationFenced: false,
    });
    if (resolution.state !== "ready") return resolution;
    const selection: WorkflowJoinSelectionRecord = {
      joinStepId: input.joinStepId,
      joinKind: "any",
      winnerStepId: resolution.winnerStepId,
      durableOrder: resolution.durableOrder,
      selectedBindingIds: [...resolution.selectedBindingIds],
      selectionFence: input.selectionFence,
      selectedAt: input.selectedAt,
    };
    let staged;
    try {
      staged = store.stageSelection({
        runId: input.runId,
        selection,
        declaredPredecessorStepIds: input.predecessorStepIds,
      });
    } catch (error) {
      const reason = invalidStoreReason(error);
      if (reason) return { state: "invalid", reason };
      throw error;
    }
    return staged.outcome === "cancelled"
      ? { state: "cancelled", decision: staged.decision }
      : { state: "ready", decision: staged.decision, replayed: staged.replayed };
  };

  const evaluateSelectedJoin = (input: {
    runId: string;
    joinStepId: string;
    predecessorStepIds: readonly string[];
    selectorStepId: string;
    routes: readonly WorkflowSelectedJoinRoute[];
    onSelectedNonSuccess: WorkflowJoinTerminalPolicy;
    selectionFence: string;
    selectedAt: string;
    cancellation: WorkflowBranchJoinRuntimeCancellation;
  }): WorkflowSelectedJoinRuntimeResult => {
    const existing = store.getDecision(input.runId, input.joinStepId);
    if (existing?.state === "cancelled") return { state: "cancelled", decision: existing };
    if (existing?.state === "inert") return { state: "needs_attention", reason: "imported_inert" };
    if (existing?.state === "selected") return replayedSelection(existing, "selected");
    if (input.cancellation.fenced) {
      const cancelled = store.fenceCancellation({
        runId: input.runId,
        joinStepId: input.joinStepId,
        cancellationFence: input.cancellation.cancellationFence,
        cancelledAt: input.cancellation.cancelledAt,
      });
      return cancelled.outcome === "already_selected"
        ? replayedSelection(cancelled.decision, "selected")
        : { state: "cancelled", decision: cancelled.decision };
    }
    let selector;
    try {
      selector = store.readSelector(input.runId, input.selectorStepId);
    } catch (error) {
      const reason = invalidStoreReason(error);
      if (reason) return { state: "invalid", reason };
      throw error;
    }
    if (selector.status === "pending") return { state: "waiting" };
    if (selector.status === "unknown_completion") {
      return { state: "needs_attention", reason: "unknown_completion" };
    }
    if (selector.status !== "succeeded") {
      return { state: "exhausted", outcome: input.onSelectedNonSuccess };
    }
    let candidates;
    try {
      candidates = store.readPredecessors(input.runId, input.predecessorStepIds);
    } catch (error) {
      const reason = invalidStoreReason(error);
      if (reason) return { state: "invalid", reason };
      throw error;
    }
    if (!exactCandidateUniverse(input.predecessorStepIds, candidates)) {
      return { state: "invalid", reason: "candidate_membership_mismatch" };
    }
    const resolution = resolveWorkflowSelectedJoin({
      selectedOutcomeId: selector.outcomeId,
      routes: input.routes,
      candidates: candidates as readonly WorkflowSelectedJoinCandidate[],
      onSelectedNonSuccess: input.onSelectedNonSuccess,
      cancellationFenced: false,
    });
    if (resolution.state !== "ready") return resolution;
    const selection: WorkflowJoinSelectionRecord = {
      joinStepId: input.joinStepId,
      joinKind: "selected",
      selectedOutcomeId: selector.outcomeId,
      selectedPredecessorStepIds: [...resolution.selectedPredecessorStepIds],
      selectedBindingIds: [...resolution.selectedBindingIds],
      selectionFence: input.selectionFence,
      selectedAt: input.selectedAt,
    };
    let staged;
    try {
      staged = store.stageSelection({
        runId: input.runId,
        selection,
        selectorStepId: input.selectorStepId,
        declaredPredecessorStepIds: input.predecessorStepIds,
      });
    } catch (error) {
      const reason = invalidStoreReason(error);
      if (reason) return { state: "invalid", reason };
      throw error;
    }
    return staged.outcome === "cancelled"
      ? { state: "cancelled", decision: staged.decision }
      : { state: "ready", decision: staged.decision, replayed: staged.replayed };
  };

  const evaluateBranch = (input: {
    runId: string;
    branchStep: WorkflowBranchStepV4;
    selectionFence: string;
    selectedAt: string;
    cancellation: WorkflowBranchJoinRuntimeCancellation;
  }): WorkflowBranchRuntimeResult => {
    const existing = store.getBranchDecision(input.runId, input.branchStep.id);
    if (existing?.state === "cancelled") return { state: "cancelled", decision: existing };
    if (existing?.state === "inert") return { state: "needs_attention", reason: "imported_inert" };
    if (existing?.state === "selected") {
      return {
        state: "selected",
        outcomeId: existing.outcomeId,
        decision: existing,
        replayed: true,
      };
    }
    if (input.cancellation.fenced) {
      const cancelled = store.fenceBranchCancellation({
        runId: input.runId,
        branchStepId: input.branchStep.id,
        cancellationFence: input.cancellation.cancellationFence,
        cancelledAt: input.cancellation.cancelledAt,
      });
      return cancelled.outcome === "already_selected"
        ? {
            state: "selected",
            outcomeId: cancelled.decision.outcomeId,
            decision: cancelled.decision,
            replayed: true,
          }
        : { state: "cancelled", decision: cancelled.decision };
    }

    let source;
    try {
      source = store.readBranchSource(input.runId, input.branchStep);
    } catch (error) {
      const reason = invalidStoreReason(error);
      if (reason) return { state: "invalid", reason };
      throw error;
    }
    if (source.status === "pending") return { state: "waiting" };
    if (source.status === "unknown_completion") {
      return { state: "needs_attention", reason: "unknown_completion" };
    }
    if (source.status !== "succeeded") {
      return { state: "unavailable", sourceStatus: source.status };
    }
    const selected = selectWorkflowBranchOutcome(input.branchStep, source.value);
    if (selected.state === "invalid") return selected;
    let staged;
    try {
      staged = store.stageBranchSelection({
        runId: input.runId,
        branchStep: input.branchStep,
        outcomeId: selected.outcomeId,
        selectionFence: input.selectionFence,
        selectedAt: input.selectedAt,
      });
    } catch (error) {
      const reason = invalidStoreReason(error);
      if (reason) return { state: "invalid", reason };
      throw error;
    }
    return staged.outcome === "cancelled"
      ? { state: "cancelled", decision: staged.decision }
      : {
          state: "selected",
          outcomeId: staged.decision.outcomeId,
          decision: staged.decision,
          replayed: staged.replayed,
        };
  };

  const fenceCancellation = (input: FenceWorkflowBranchJoinCancellationInput) =>
    store.fenceCancellation(input);

  return { evaluateAnyJoin, evaluateSelectedJoin, evaluateBranch, fenceCancellation };
}

export type WorkflowBranchJoinRuntime = ReturnType<typeof createWorkflowBranchJoinRuntime>;
