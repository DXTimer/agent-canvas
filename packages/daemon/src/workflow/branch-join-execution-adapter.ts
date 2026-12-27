import type {
  WorkflowAvailabilityGuard,
  WorkflowExecutableDocumentV4,
} from "../../../shared/src/workflow-branch-join-contract";
import {
  workflowBranchJoinExecutableForTransaction,
  type WorkflowBranchJoinExecutionCoordinator,
  type WorkflowBranchJoinExecutionCoordinatorResult,
  type WorkflowBranchJoinReadyResult,
} from "./branch-join-execution-coordinator";
import type { WorkflowBranchJoinExecutionTransaction } from "./execution-store";

export type WorkflowBranchJoinReadyCommit = {
  transaction: WorkflowBranchJoinExecutionTransaction;
  ready: WorkflowBranchJoinReadyResult;
  inputs: Readonly<Record<string, unknown>>;
  consumedBindingIds: readonly string[];
  at: string;
};

export type WorkflowBranchJoinRunProjection = {
  transaction: WorkflowBranchJoinExecutionTransaction;
  outputs: Readonly<Record<string, unknown>>;
  activeBindingIds: readonly string[];
  unresolvedBindingIds: readonly string[];
  at: string;
};

/**
 * Host operations that must be implemented by the existing execution engine.
 * Both callbacks run synchronously inside its already-open transaction.
 */
export type WorkflowBranchJoinExecutionAdapterHost = {
  commitReady(input: WorkflowBranchJoinReadyCommit): unknown;
  commitProjection(input: WorkflowBranchJoinRunProjection): unknown;
};

export type WorkflowBranchJoinAdvanceResult = {
  results: readonly WorkflowBranchJoinExecutionCoordinatorResult[];
  readyStepIds: readonly string[];
  projection: Omit<WorkflowBranchJoinRunProjection, "transaction" | "at">;
};

export class WorkflowBranchJoinExecutionAdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowBranchJoinExecutionAdapterError";
  }
}

function assertSynchronous(result: unknown, label: string) {
  if (
    ((typeof result === "object" && result !== null) || typeof result === "function") &&
    "then" in result
  ) {
    throw new WorkflowBranchJoinExecutionAdapterError(`${label} must be synchronous.`);
  }
}

function guardState(
  coordinator: WorkflowBranchJoinExecutionCoordinator,
  transaction: WorkflowBranchJoinExecutionTransaction,
  guard: WorkflowAvailabilityGuard,
): "active" | "inactive" | "pending" | "attention" {
  if (guard.kind === "always") return "active";
  if (guard.kind === "branch_outcome_selected") {
    const decision = coordinator.selectionStore.getBranchDecision(transaction.runId, guard.stepId);
    if (decision?.state === "inert") return "attention";
    if (decision?.state === "cancelled") return "inactive";
    if (decision?.state === "selected") {
      return decision.outcomeId === guard.outcomeId ? "active" : "inactive";
    }
    const source = transaction.readStep(guard.stepId);
    if (source?.status === "succeeded" || source?.status === "needs_attention") return "attention";
    if (source && ["failed", "skipped", "cancelled"].includes(source.status)) return "inactive";
    return "pending";
  }
  const decision = coordinator.selectionStore.getDecision(transaction.runId, guard.stepId);
  if (decision?.state === "inert") return "attention";
  if (decision?.state === "cancelled") return "inactive";
  if (decision?.state === "selected") {
    const selected =
      decision.selection.joinKind === "any"
        ? decision.selection.winnerStepId === guard.predecessorStepId
        : decision.selection.selectedPredecessorStepIds.includes(guard.predecessorStepId);
    return selected ? "active" : "inactive";
  }
  const source = transaction.readStep(guard.stepId);
  if (source?.status === "succeeded" || source?.status === "needs_attention") return "attention";
  if (source && ["failed", "skipped", "cancelled"].includes(source.status)) return "inactive";
  return "pending";
}

function inputsForReadyStep(
  transaction: WorkflowBranchJoinExecutionTransaction,
  executable: WorkflowExecutableDocumentV4,
  ready: WorkflowBranchJoinReadyResult,
) {
  const selected = new Set(ready.selectedBindingIds);
  const consumed = new Set<string>();
  const inputs: Record<string, unknown> = {};
  for (const binding of executable.dataBindings) {
    if (binding.target.kind !== "step_input" || binding.target.stepId !== ready.stepId) continue;
    let value: unknown;
    if (binding.source.kind === "workflow_input") {
      value = transaction.inputs[binding.source.inputId];
    } else {
      if (!selected.has(binding.id)) continue;
      const source = transaction.readStep(binding.source.stepId);
      if (source?.status !== "succeeded") {
        throw new WorkflowBranchJoinExecutionAdapterError(
          `Selected binding ${binding.id} does not have a succeeded source step.`,
        );
      }
      value = source.outputs[binding.source.outputId];
    }
    if (value === undefined) continue;
    if (Object.prototype.hasOwnProperty.call(inputs, binding.target.inputId)) {
      throw new WorkflowBranchJoinExecutionAdapterError(
        `Multiple active bindings target ${ready.stepId}.${binding.target.inputId}.`,
      );
    }
    inputs[binding.target.inputId] = value;
    consumed.add(binding.id);
  }
  const missing = [...selected].filter((bindingId) => !consumed.has(bindingId));
  if (missing.length > 0) {
    throw new WorkflowBranchJoinExecutionAdapterError(
      `Selected bindings are unavailable for ${ready.stepId}: ${missing.join(", ")}.`,
    );
  }
  return { inputs, consumedBindingIds: [...consumed] };
}

function projectionForRun(
  coordinator: WorkflowBranchJoinExecutionCoordinator,
  transaction: WorkflowBranchJoinExecutionTransaction,
  executable: WorkflowExecutableDocumentV4,
): Omit<WorkflowBranchJoinRunProjection, "transaction" | "at"> {
  const outputs: Record<string, unknown> = {};
  const activeBindingIds: string[] = [];
  const unresolvedBindingIds: string[] = [];
  for (const binding of executable.dataBindings) {
    if (binding.target.kind !== "workflow_output") continue;
    let value: unknown;
    if (binding.source.kind === "workflow_input") {
      value = transaction.inputs[binding.source.inputId];
    } else {
      if (!("availability" in binding)) {
        throw new WorkflowBranchJoinExecutionAdapterError(
          `Step-output binding ${binding.id} has no availability guard.`,
        );
      }
      const state = guardState(coordinator, transaction, binding.availability);
      if (state === "inactive") continue;
      if (state === "pending" || state === "attention") {
        unresolvedBindingIds.push(binding.id);
        continue;
      }
      const source = transaction.readStep(binding.source.stepId);
      if (source?.status !== "succeeded") {
        unresolvedBindingIds.push(binding.id);
        continue;
      }
      value = source.outputs[binding.source.outputId];
    }
    if (value === undefined) {
      unresolvedBindingIds.push(binding.id);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(outputs, binding.target.outputId)) {
      throw new WorkflowBranchJoinExecutionAdapterError(
        `Multiple active bindings target workflow output ${binding.target.outputId}.`,
      );
    }
    outputs[binding.target.outputId] = value;
    activeBindingIds.push(binding.id);
  }
  return { outputs, activeBindingIds, unresolvedBindingIds };
}

export function createWorkflowBranchJoinExecutionAdapter({
  coordinator,
  host,
}: {
  coordinator: WorkflowBranchJoinExecutionCoordinator;
  host: WorkflowBranchJoinExecutionAdapterHost;
}) {
  const commitProjection = (
    transaction: WorkflowBranchJoinExecutionTransaction,
    executable: WorkflowExecutableDocumentV4,
    at: string,
  ) => {
    const projection = projectionForRun(coordinator, transaction, executable);
    assertSynchronous(
      host.commitProjection({ transaction, ...projection, at }),
      "Branch/join run projection commit",
    );
    return projection;
  };

  const advanceTransaction = (
    transaction: WorkflowBranchJoinExecutionTransaction,
    input: { at: string },
  ): WorkflowBranchJoinAdvanceResult => {
    const executable = workflowBranchJoinExecutableForTransaction(transaction);
    if (transaction.runStatus === "cancelled") {
      cancelTransaction(transaction, input);
      return {
        results: [],
        readyStepIds: [],
        projection: commitProjection(transaction, executable, input.at),
      };
    }
    if (transaction.runStatus === "failed" || transaction.runStatus === "succeeded") {
      return {
        results: [],
        readyStepIds: [],
        projection: commitProjection(transaction, executable, input.at),
      };
    }
    const results: WorkflowBranchJoinExecutionCoordinatorResult[] = [];
    const readyStepIds: string[] = [];
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const definition of executable.steps) {
        if (["cancelled", "failed", "succeeded"].includes(transaction.runStatus)) break;
        const before = transaction.readStep(definition.id);
        if (
          before?.status !== "pending" &&
          !(before?.status === "needs_attention" && before.summary?.startsWith("branch_join_wait:"))
        )
          continue;
        let readyCommitted = false;
        const result = coordinator.coordinateTransactionStep(transaction, {
          runId: transaction.runId,
          stepId: definition.id,
          at: input.at,
          commitReady: (ready) => {
            const mapped = inputsForReadyStep(transaction, executable, ready);
            assertSynchronous(
              host.commitReady({ transaction, ready, ...mapped, at: input.at }),
              "Branch/join ready commit",
            );
            if (transaction.readStep(definition.id)?.status === "pending") {
              throw new WorkflowBranchJoinExecutionAdapterError(
                `Ready host did not commit step ${definition.id} inside the transaction.`,
              );
            }
            readyCommitted = true;
            readyStepIds.push(definition.id);
          },
        });
        results.push(result);
        if (result.state === "ready" && !readyCommitted) {
          throw new WorkflowBranchJoinExecutionAdapterError(
            `Ready step ${definition.id} was exposed without a host commit.`,
          );
        }
        if (transaction.readStep(definition.id)?.status !== before.status) progressed = true;
      }
    }
    return {
      results,
      readyStepIds,
      projection: commitProjection(transaction, executable, input.at),
    };
  };

  const cancelTransaction = (
    transaction: WorkflowBranchJoinExecutionTransaction,
    input: { at: string },
  ) => {
    const executable = workflowBranchJoinExecutableForTransaction(transaction);
    if (transaction.runStatus !== "cancelled") {
      throw new WorkflowBranchJoinExecutionAdapterError(
        `Cancellation fencing requires a cancelled run, received ${transaction.runStatus}.`,
      );
    }
    const fencedStepIds: string[] = [];
    for (const definition of executable.steps) {
      if (
        definition.kind !== "branch" &&
        definition.dependencyJoin.kind !== "any" &&
        definition.dependencyJoin.kind !== "selected"
      ) {
        continue;
      }
      const result = coordinator.coordinateTransactionStep(transaction, {
        runId: transaction.runId,
        stepId: definition.id,
        at: input.at,
        commitReady: () => {
          throw new WorkflowBranchJoinExecutionAdapterError(
            `Cancellation attempted to expose readiness for ${definition.id}.`,
          );
        },
      });
      if (result.state !== "cancelled") {
        throw new WorkflowBranchJoinExecutionAdapterError(
          `Cancellation fencing returned ${result.state} for ${definition.id}.`,
        );
      }
      fencedStepIds.push(definition.id);
    }
    return { fencedStepIds };
  };

  const projectTransaction = (
    transaction: WorkflowBranchJoinExecutionTransaction,
    input: { at: string },
  ) =>
    commitProjection(
      transaction,
      workflowBranchJoinExecutableForTransaction(transaction),
      input.at,
    );

  /** Read only the immutable guards that supplied an already-admitted step. */
  const selectedStepOutputBindingIds = (
    transaction: WorkflowBranchJoinExecutionTransaction,
    stepId: string,
  ): readonly string[] => {
    const executable = workflowBranchJoinExecutableForTransaction(transaction);
    return executable.dataBindings.flatMap((binding) => {
      if (
        binding.target.kind !== "step_input" ||
        binding.target.stepId !== stepId ||
        binding.source.kind !== "step_output" ||
        !("availability" in binding)
      )
        return [];
      const state = guardState(coordinator, transaction, binding.availability);
      if (state === "pending" || state === "attention")
        throw new WorkflowBranchJoinExecutionAdapterError(
          `Step ${stepId} has unresolved binding authority ${binding.id}.`,
        );
      return state === "active" ? [binding.id] : [];
    });
  };
  return {
    advanceTransaction,
    cancelTransaction,
    projectTransaction,
    selectedStepOutputBindingIds,
  };
}

export type WorkflowBranchJoinExecutionAdapter = ReturnType<
  typeof createWorkflowBranchJoinExecutionAdapter
>;
