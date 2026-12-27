import {
  canonicalWorkflowJson,
  workflowExecutableDigest,
  workflowV5GraphProjection,
  type WorkflowExecutableDocumentV5,
} from "@agent-canvas/shared";
import {
  isWorkflowSchemaV4Marker,
  validateWorkflowBranchJoinContract,
  type WorkflowAvailabilityGuard,
  type WorkflowBranchJoinContractIssue,
  type WorkflowBranchScalar,
  type WorkflowExecutableDocumentV4,
  type WorkflowJoinCandidateStatus,
} from "../../../shared/src/workflow-branch-join-contract";
import {
  createWorkflowBranchJoinRuntime,
  type WorkflowAnyJoinRuntimeResult,
  type WorkflowBranchRuntimeResult,
} from "./branch-join-runtime";
import {
  createWorkflowBranchJoinSelectionStore,
  type WorkflowBranchJoinPredecessorSnapshot,
  type WorkflowBranchJoinSelectorSnapshot,
  type WorkflowBranchSourceSnapshot,
} from "./branch-join-selection-store";
import type {
  WorkflowBranchJoinExecutionStepProjection,
  WorkflowBranchJoinExecutionTransaction,
  WorkflowExecutionDatabase,
  WorkflowExecutionStore,
} from "./execution-store";

export type WorkflowBranchJoinExecutionCoordinatorResult =
  | { state: "ready"; stepId: string; selectedBindingIds: readonly string[]; replayed: boolean }
  | { state: "branch_selected"; stepId: string; outcomeId: string; replayed: boolean }
  | { state: "waiting"; stepId: string }
  | { state: "skipped" | "failed" | "needs_attention" | "cancelled"; stepId: string };

export type WorkflowBranchJoinReadyResult = Extract<
  WorkflowBranchJoinExecutionCoordinatorResult,
  { state: "ready" }
>;

export type WorkflowBranchJoinCoordinateStepInput = {
  runId: string;
  stepId: string;
  at: string;
  /** Synchronous downstream-ready write; shares the durable selection transaction. */
  commitReady?: (ready: WorkflowBranchJoinReadyResult) => unknown;
};

export class WorkflowBranchJoinExecutionCoordinatorError extends Error {
  constructor(
    message: string,
    readonly issues: readonly WorkflowBranchJoinContractIssue[] = [],
  ) {
    super(message);
    this.name = "WorkflowBranchJoinExecutionCoordinatorError";
  }
}

type ActiveTransaction = {
  transaction: WorkflowBranchJoinExecutionTransaction;
  executable: WorkflowExecutableDocumentV4;
  stepId: string;
  predecessorOverrides?: ReadonlyMap<string, WorkflowJoinCandidateStatus>;
  eligibleBindingIds?: ReadonlySet<string>;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scalar(value: unknown): value is WorkflowBranchScalar {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

export function workflowBranchJoinExecutableForTransaction(
  transaction: WorkflowBranchJoinExecutionTransaction,
): WorkflowExecutableDocumentV4 {
  const versionSnapshot = transaction.versionSnapshot;
  if (!record(versionSnapshot) || !record(versionSnapshot.executable)) {
    throw new WorkflowBranchJoinExecutionCoordinatorError("Pinned workflow snapshot is malformed.");
  }
  const executable = versionSnapshot.executable;
  if (!isWorkflowSchemaV4Marker(executable) && executable.documentSchemaVersion !== 5) {
    throw new WorkflowBranchJoinExecutionCoordinatorError("Pinned workflow is not schema v4.");
  }
  const graph =
    executable.documentSchemaVersion === 5
      ? workflowV5GraphProjection(executable as unknown as WorkflowExecutableDocumentV5)
      : (executable as WorkflowExecutableDocumentV4);
  const issues = validateWorkflowBranchJoinContract(graph);
  if (issues.length > 0) {
    throw new WorkflowBranchJoinExecutionCoordinatorError(
      "Pinned schema-v4 workflow failed branch/join validation.",
      issues,
    );
  }
  if (
    versionSnapshot.workflowId !== transaction.workflowId ||
    versionSnapshot.version !== transaction.workflowVersion ||
    versionSnapshot.digest !== transaction.workflowDigest ||
    typeof versionSnapshot.executableSnapshot !== "string" ||
    versionSnapshot.executableSnapshot !== canonicalWorkflowJson(executable)
  ) {
    throw new WorkflowBranchJoinExecutionCoordinatorError(
      "Pinned schema-v4 executable bytes do not match the parsed snapshot.",
    );
  }
  const computedDigest = workflowExecutableDigest(
    executable as unknown as Parameters<typeof workflowExecutableDigest>[0],
  );
  if (transaction.workflowDigest !== computedDigest) {
    throw new WorkflowBranchJoinExecutionCoordinatorError(
      "Pinned schema-v4 executable digest does not match the run identity.",
    );
  }
  return graph;
}

function candidateStatus(
  step: WorkflowBranchJoinExecutionStepProjection | undefined,
): WorkflowJoinCandidateStatus {
  if (!step) return "unknown_completion";
  if (step.status === "succeeded") return "succeeded";
  if (step.status === "failed") return "failed";
  if (step.status === "skipped") return "skipped";
  if (step.status === "cancelled") return "cancelled";
  if (step.status === "needs_attention") return "unknown_completion";
  return "pending";
}

export function createWorkflowBranchJoinExecutionCoordinator({
  db,
  executionStore,
  newFence,
}: {
  db: WorkflowExecutionDatabase;
  executionStore: WorkflowExecutionStore;
  newFence: () => string;
}) {
  let active: ActiveTransaction | undefined;
  const requireActive = () => {
    if (!active) {
      throw new WorkflowBranchJoinExecutionCoordinatorError(
        "Branch/join authoritative state was read outside its execution transaction.",
      );
    }
    return active;
  };

  const selectionStore = createWorkflowBranchJoinSelectionStore({
    db,
    authoritativeState: {
      readPredecessors: ({ predecessorStepIds }) => {
        const current = requireActive();
        return predecessorStepIds.map((stepId) => {
          const step = current.transaction.readStep(stepId);
          if (!step) {
            throw new WorkflowBranchJoinExecutionCoordinatorError(
              `Pinned predecessor ${stepId} has no execution row.`,
            );
          }
          const bindingIds = current.executable.dataBindings
            .filter(
              (binding) =>
                binding.source.kind === "step_output" &&
                binding.source.stepId === stepId &&
                binding.target.kind === "step_input" &&
                binding.target.stepId === current.stepId &&
                (current.eligibleBindingIds?.has(binding.id) ?? false),
            )
            .map((binding) => binding.id);
          return {
            stepId,
            status: current.predecessorOverrides?.get(stepId) ?? candidateStatus(step),
            ...(step.status === "succeeded" ? { durableOrder: step.completionOrder } : {}),
            selectedBindingIds: bindingIds,
          } satisfies WorkflowBranchJoinPredecessorSnapshot;
        });
      },
      readSelector: ({ selectorStepId }): WorkflowBranchJoinSelectorSnapshot => {
        const current = requireActive();
        const definition = current.executable.steps.find((step) => step.id === selectorStepId);
        const step = current.transaction.readStep(selectorStepId);
        if (definition?.kind === "branch") {
          const decision = selectionStore.getBranchDecision(
            current.transaction.runId,
            selectorStepId,
          );
          if (decision?.state === "selected") {
            return { stepId: selectorStepId, status: "succeeded", outcomeId: decision.outcomeId };
          }
          if (decision?.state === "cancelled" || step?.status === "cancelled") {
            return { stepId: selectorStepId, status: "cancelled" };
          }
          if (decision?.state === "inert" || step?.status === "needs_attention") {
            return { stepId: selectorStepId, status: "unknown_completion" };
          }
          const status = candidateStatus(step);
          return {
            stepId: selectorStepId,
            status: status === "succeeded" ? "unknown_completion" : status,
          };
        }
        const decision = current.transaction.readDecision(selectorStepId);
        if (decision?.status === "resolved" && decision.selectedOutcomeId) {
          return {
            stepId: selectorStepId,
            status: "succeeded",
            outcomeId: decision.selectedOutcomeId,
          };
        }
        if (decision?.status === "cancelled" || step?.status === "cancelled") {
          return { stepId: selectorStepId, status: "cancelled" };
        }
        const status = candidateStatus(step);
        return {
          stepId: selectorStepId,
          status: status === "succeeded" ? "unknown_completion" : status,
        };
      },
      readSelectedJoinRoutes: ({ joinStepId, selectorStepId }) => {
        const step = requireActive().executable.steps.find(
          (candidate) => candidate.id === joinStepId,
        );
        if (
          !step ||
          step.dependencyJoin.kind !== "selected" ||
          step.dependencyJoin.selector.stepId !== selectorStepId
        ) {
          throw new WorkflowBranchJoinExecutionCoordinatorError(
            "Pinned SELECTED join contract does not match the requested selector.",
          );
        }
        return step.dependencyJoin.routes;
      },
      readBranchSource: ({ branchStep }): WorkflowBranchSourceSnapshot => {
        const current = requireActive();
        if (branchStep.source.kind === "workflow_input") {
          if (
            !Object.prototype.hasOwnProperty.call(
              current.transaction.inputs,
              branchStep.source.inputId,
            )
          ) {
            return { branchStepId: branchStep.id, status: "failed" };
          }
          const value = current.transaction.inputs[branchStep.source.inputId];
          if (!scalar(value)) {
            throw new WorkflowBranchJoinExecutionCoordinatorError(
              `Branch ${branchStep.id} source is not a scalar.`,
            );
          }
          return { branchStepId: branchStep.id, status: "succeeded", value };
        }
        const source = current.transaction.readStep(branchStep.source.stepId);
        const status = candidateStatus(source);
        if (status !== "succeeded") return { branchStepId: branchStep.id, status };
        const value = source?.outputs[branchStep.source.outputId];
        if (!scalar(value)) {
          throw new WorkflowBranchJoinExecutionCoordinatorError(
            `Branch ${branchStep.id} source output is not a scalar.`,
          );
        }
        return { branchStepId: branchStep.id, status: "succeeded", value };
      },
    },
  });
  const runtime = createWorkflowBranchJoinRuntime({ store: selectionStore });

  const guardState = (
    guard: WorkflowAvailabilityGuard,
  ): "active" | "inactive" | "pending" | "attention" => {
    if (guard.kind === "always") return "active";
    const current = requireActive();
    if (guard.kind === "branch_outcome_selected") {
      const decision = selectionStore.getBranchDecision(current.transaction.runId, guard.stepId);
      if (decision?.state === "inert") return "attention";
      if (decision?.state === "selected") {
        return decision.outcomeId === guard.outcomeId ? "active" : "inactive";
      }
      const source = current.transaction.readStep(guard.stepId);
      return source?.status === "succeeded" || source?.status === "needs_attention"
        ? "attention"
        : source && ["failed", "skipped", "cancelled"].includes(source.status)
          ? "inactive"
          : "pending";
    }
    const decision = selectionStore.getDecision(current.transaction.runId, guard.stepId);
    if (decision?.state === "inert") return "attention";
    if (decision?.state === "cancelled") return "inactive";
    if (decision?.state === "selected") {
      const selection = decision.selection;
      const selected =
        selection.joinKind === "any"
          ? selection.winnerStepId === guard.predecessorStepId
          : selection.selectedPredecessorStepIds.includes(guard.predecessorStepId);
      return selected ? "active" : "inactive";
    }
    const source = current.transaction.readStep(guard.stepId);
    if (source?.status === "needs_attention" || source?.status === "succeeded") return "attention";
    if (source && ["failed", "skipped", "cancelled"].includes(source.status)) return "inactive";
    return "pending";
  };

  const foldTerminal = (
    transaction: WorkflowBranchJoinExecutionTransaction,
    stepId: string,
    state: "skipped" | "failed" | "needs_attention",
    at: string,
    reason: string,
  ): WorkflowBranchJoinExecutionCoordinatorResult => {
    transaction.transitionPendingStep({
      stepId,
      status: state,
      ...(state === "failed"
        ? { error: reason }
        : {
            summary:
              state === "needs_attention" &&
              ["unknown_completion", "guard_unknown"].includes(reason)
                ? `branch_join_wait:${reason}`
                : reason,
          }),
      at,
    });
    return { state, stepId };
  };

  const foldJoinResult = (
    transaction: WorkflowBranchJoinExecutionTransaction,
    stepId: string,
    result: WorkflowAnyJoinRuntimeResult,
    at: string,
  ): WorkflowBranchJoinExecutionCoordinatorResult => {
    if (result.state === "ready") {
      return {
        state: "ready",
        stepId,
        selectedBindingIds: result.decision.selection.selectedBindingIds,
        replayed: result.replayed,
      };
    }
    if (result.state === "waiting") return { state: "waiting", stepId };
    if (result.state === "cancelled") return { state: "cancelled", stepId };
    if (result.state === "needs_attention") {
      return foldTerminal(transaction, stepId, "needs_attention", at, result.reason);
    }
    if (result.state === "invalid") {
      return foldTerminal(transaction, stepId, "failed", at, result.reason);
    }
    const terminal =
      result.outcome === "fail"
        ? "failed"
        : result.outcome === "skip"
          ? "skipped"
          : "needs_attention";
    return foldTerminal(transaction, stepId, terminal, at, `Join exhausted: ${result.outcome}.`);
  };

  const coordinateTransactionStep = (
    transaction: WorkflowBranchJoinExecutionTransaction,
    input: WorkflowBranchJoinCoordinateStepInput,
  ): WorkflowBranchJoinExecutionCoordinatorResult => {
    if (transaction.runId !== input.runId) {
      throw new WorkflowBranchJoinExecutionCoordinatorError(
        `Branch/join transaction ${transaction.runId} cannot coordinate run ${input.runId}.`,
      );
    }
    const coordinatePinnedStep = (): WorkflowBranchJoinExecutionCoordinatorResult => {
      const executable = workflowBranchJoinExecutableForTransaction(transaction);
      const definition = executable.steps.find((step) => step.id === input.stepId);
      let projection = transaction.readStep(input.stepId);
      if (!definition || !projection) {
        throw new WorkflowBranchJoinExecutionCoordinatorError(
          `Unknown workflow step: ${input.stepId}`,
        );
      }
      active = { transaction, executable, stepId: input.stepId };
      try {
        if (projection.status === "needs_attention" && transaction.runStatus !== "cancelled") {
          const branchDecision = selectionStore.getBranchDecision(input.runId, input.stepId);
          const joinDecision = selectionStore.getDecision(input.runId, input.stepId);
          if (
            [branchDecision?.state, joinDecision?.state].some(
              (state) => state === "inert" || state === "cancelled",
            ) ||
            !transaction.resumeCoordinatorStep(input.stepId, input.at)
          ) {
            return { state: "needs_attention", stepId: input.stepId };
          }
          projection = transaction.readStep(input.stepId)!;
        }
        const commitReady = (
          ready: WorkflowBranchJoinReadyResult,
        ): WorkflowBranchJoinExecutionCoordinatorResult => {
          // Branch selection is execution too: commit it only after the same guarded
          // predecessor/join checks used by action and controller steps have passed.
          if (definition.kind === "branch") return evaluateBranch();
          if (
            definition.kind === "external_wait" &&
            definition.causality.kind === "dependency_completed"
          ) {
            const anchor = transaction.readStep(definition.causality.stepId);
            if (!anchor?.completedAt) {
              if (anchor?.status === "needs_attention")
                return foldTerminal(
                  transaction,
                  input.stepId,
                  "needs_attention",
                  input.at,
                  "unknown_completion",
                );
              return { state: "waiting" as const, stepId: input.stepId };
            }
          }
          const result = input.commitReady?.(ready);
          if (record(result) && "then" in result) {
            throw new WorkflowBranchJoinExecutionCoordinatorError(
              "Branch/join ready commit must be synchronous.",
            );
          }
          return ready;
        };
        const cancellation =
          transaction.runStatus === "cancelled"
            ? {
                fenced: true as const,
                cancellationFence: `${input.runId}:cancelled`,
                cancelledAt: transaction.cancelledAt ?? input.at,
              }
            : { fenced: false as const };
        if (transaction.runStatus === "failed" || transaction.runStatus === "succeeded") {
          throw new WorkflowBranchJoinExecutionCoordinatorError(
            `Terminal ${transaction.runStatus} workflow run cannot coordinate branch/join work.`,
          );
        }
        const evaluateBranch = (): WorkflowBranchJoinExecutionCoordinatorResult => {
          if (definition.kind !== "branch") {
            throw new WorkflowBranchJoinExecutionCoordinatorError("Expected a branch step.");
          }
          const result: WorkflowBranchRuntimeResult = runtime.evaluateBranch({
            runId: input.runId,
            branchStep: definition,
            selectionFence: newFence(),
            selectedAt: input.at,
            cancellation,
          });
          if (transaction.runStatus === "cancelled") {
            return { state: "cancelled", stepId: input.stepId };
          }
          if (result.state === "selected") {
            if (projection?.status === "pending") {
              transaction.transitionPendingStep({
                stepId: input.stepId,
                status: "succeeded",
                summary: `Selected branch outcome ${result.outcomeId}.`,
                at: input.at,
              });
            }
            return {
              state: "branch_selected",
              stepId: input.stepId,
              outcomeId: result.outcomeId,
              replayed: result.replayed,
            };
          }
          if (result.state === "waiting") return { state: "waiting", stepId: input.stepId };
          if (result.state === "cancelled") return { state: "cancelled", stepId: input.stepId };
          if (result.state === "needs_attention") {
            return foldTerminal(
              transaction,
              input.stepId,
              "needs_attention",
              input.at,
              result.reason,
            );
          }
          if (result.state === "unavailable") {
            return foldTerminal(
              transaction,
              input.stepId,
              "skipped",
              input.at,
              `Branch source ${result.sourceStatus}.`,
            );
          }
          return foldTerminal(transaction, input.stepId, "failed", input.at, result.reason);
        };

        const guarded = definition.dependsOn.map((edge) => ({
          edge,
          state: guardState(edge.availability),
        }));
        if (transaction.runStatus === "cancelled") {
          // Cancellation still fences the branch without evaluating its prerequisites.
          if (definition.kind === "branch") return evaluateBranch();
          if (definition.dependencyJoin.kind === "all") {
            return { state: "cancelled", stepId: input.stepId };
          }
          const common = {
            runId: input.runId,
            joinStepId: input.stepId,
            predecessorStepIds: definition.dependsOn.map((edge) => edge.stepId),
            selectionFence: newFence(),
            selectedAt: input.at,
            cancellation,
          };
          if (definition.dependencyJoin.kind === "any") {
            runtime.evaluateAnyJoin({
              ...common,
              onExhausted: definition.dependencyJoin.onExhausted,
            });
          } else {
            runtime.evaluateSelectedJoin({
              ...common,
              selectorStepId: definition.dependencyJoin.selector.stepId,
              routes: definition.dependencyJoin.routes,
              onSelectedNonSuccess: definition.dependencyJoin.onSelectedNonSuccess,
            });
          }
          return { state: "cancelled", stepId: input.stepId };
        }
        if (guarded.some((item) => item.state === "attention")) {
          return foldTerminal(
            transaction,
            input.stepId,
            "needs_attention",
            input.at,
            "guard_unknown",
          );
        }
        if (guarded.length > 0 && guarded.every((item) => item.state === "inactive")) {
          return foldTerminal(
            transaction,
            input.stepId,
            "skipped",
            input.at,
            "No branch path selected.",
          );
        }
        // Bindings add mandatory data dependencies, but must not become ANY candidates or
        // SELECTED route members. A guard selecting this very join is evaluated prospectively
        // by the selection store against the chosen predecessor; all other guards resolve first.
        const declared = new Set(definition.dependsOn.map((edge) => edge.stepId));
        const bindings = executable.dataBindings.filter(
          (binding) =>
            binding.source.kind === "step_output" &&
            binding.target.kind === "step_input" &&
            binding.target.stepId === input.stepId,
        );
        const eligibleBindingIds = new Set<string>();
        const supplementalBindingIds: string[] = [];
        const deferredBindings: typeof bindings = [];
        for (const binding of bindings) {
          if (binding.source.kind !== "step_output" || !("availability" in binding)) continue;
          const ownJoinGuard =
            binding.availability.kind === "join_predecessor_selected" &&
            binding.availability.stepId === input.stepId;
          // Only candidate-owned bindings can be selected prospectively by readPredecessors.
          // An independent source guarded by this join must wait for its actual durable choice.
          if (ownJoinGuard && !declared.has(binding.source.stepId)) {
            deferredBindings.push(binding);
            continue;
          }
          const state = ownJoinGuard ? "active" : guardState(binding.availability);
          if (state === "inactive") continue;
          if (state === "attention")
            return foldTerminal(
              transaction,
              input.stepId,
              "needs_attention",
              input.at,
              "guard_unknown",
            );
          if (state === "pending") return { state: "waiting", stepId: input.stepId };
          eligibleBindingIds.add(binding.id);
          if (definition.dependencyJoin.kind === "all" || !declared.has(binding.source.stepId)) {
            const status = candidateStatus(transaction.readStep(binding.source.stepId));
            if (status === "unknown_completion")
              return foldTerminal(
                transaction,
                input.stepId,
                "needs_attention",
                input.at,
                "unknown_completion",
              );
            if (status === "pending") return { state: "waiting", stepId: input.stepId };
            if (status !== "succeeded")
              return foldTerminal(
                transaction,
                input.stepId,
                "skipped",
                input.at,
                "Required binding source did not succeed.",
              );
            supplementalBindingIds.push(binding.id);
          }
        }
        requireActive().eligibleBindingIds = eligibleBindingIds;
        const candidates = guarded.map(({ edge, state }) => {
          const step = transaction.readStep(edge.stepId);
          return {
            stepId: edge.stepId,
            status:
              state === "inactive"
                ? ("skipped" as const)
                : state === "pending"
                  ? ("pending" as const)
                  : candidateStatus(step),
          };
        });
        requireActive().predecessorOverrides = new Map(
          candidates.map((candidate) => [candidate.stepId, candidate.status]),
        );
        if (definition.dependencyJoin.kind === "all") {
          if (guarded.some((item) => item.state === "pending")) {
            return { state: "waiting", stepId: input.stepId };
          }
          const activeCandidates = candidates.filter(
            (_, index) => guarded[index]?.state === "active",
          );
          if (activeCandidates.some((candidate) => candidate.status === "unknown_completion")) {
            return foldTerminal(
              transaction,
              input.stepId,
              "needs_attention",
              input.at,
              "unknown_completion",
            );
          }
          if (activeCandidates.some((candidate) => candidate.status === "pending")) {
            return { state: "waiting", stepId: input.stepId };
          }
          if (activeCandidates.some((candidate) => candidate.status !== "succeeded")) {
            return foldTerminal(
              transaction,
              input.stepId,
              "skipped",
              input.at,
              "ALL dependency did not succeed.",
            );
          }
          const selectedBindingIds = supplementalBindingIds;
          return commitReady({
            state: "ready",
            stepId: input.stepId,
            selectedBindingIds,
            replayed: false,
          });
        }
        const common = {
          runId: input.runId,
          joinStepId: input.stepId,
          predecessorStepIds: definition.dependsOn.map((edge) => edge.stepId),
          selectionFence: newFence(),
          selectedAt: input.at,
          cancellation,
        };
        const result =
          definition.dependencyJoin.kind === "any"
            ? foldJoinResult(
                transaction,
                input.stepId,
                runtime.evaluateAnyJoin({
                  ...common,
                  onExhausted: definition.dependencyJoin.onExhausted,
                }),
                input.at,
              )
            : foldJoinResult(
                transaction,
                input.stepId,
                runtime.evaluateSelectedJoin({
                  ...common,
                  selectorStepId: definition.dependencyJoin.selector.stepId,
                  routes: definition.dependencyJoin.routes,
                  onSelectedNonSuccess: definition.dependencyJoin.onSelectedNonSuccess,
                }),
                input.at,
              );
        if (result.state !== "ready") return result;
        for (const binding of deferredBindings) {
          if (binding.source.kind !== "step_output" || !("availability" in binding)) continue;
          const state = guardState(binding.availability);
          if (state === "inactive") continue;
          if (state !== "active") {
            throw new WorkflowBranchJoinExecutionCoordinatorError(
              `Selected join ${input.stepId} did not resolve binding ${binding.id}.`,
            );
          }
          const status = candidateStatus(transaction.readStep(binding.source.stepId));
          if (status === "unknown_completion")
            return foldTerminal(
              transaction,
              input.stepId,
              "needs_attention",
              input.at,
              "unknown_completion",
            );
          if (status === "pending") return { state: "waiting", stepId: input.stepId };
          if (status !== "succeeded")
            return foldTerminal(
              transaction,
              input.stepId,
              "skipped",
              input.at,
              "Required binding source did not succeed.",
            );
          supplementalBindingIds.push(binding.id);
        }
        return commitReady({
          ...result,
          selectedBindingIds: [...result.selectedBindingIds, ...supplementalBindingIds],
        });
      } finally {
        active = undefined;
      }
    };
    return coordinatePinnedStep();
  };

  const coordinateStep = (
    input: WorkflowBranchJoinCoordinateStepInput,
  ): WorkflowBranchJoinExecutionCoordinatorResult =>
    executionStore.withBranchJoinTransaction(input.runId, (transaction) =>
      coordinateTransactionStep(transaction, input),
    );

  return { coordinateStep, coordinateTransactionStep, selectionStore };
}

export type WorkflowBranchJoinExecutionCoordinator = ReturnType<
  typeof createWorkflowBranchJoinExecutionCoordinator
>;
