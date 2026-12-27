import { canonicalWorkflowJson } from "@agent-canvas/shared";
import {
  resolveWorkflowAnyJoin,
  resolveWorkflowSelectedJoin,
  selectWorkflowBranchOutcome,
  workflowBranchJoinCanonicalDigest,
  type WorkflowAnyJoinCandidate,
  type WorkflowBranchScalar,
  type WorkflowBranchStepV4,
  type WorkflowJoinCandidateStatus,
  type WorkflowJoinSelectionRecord,
  type WorkflowSelectedJoinCandidate,
  type WorkflowSelectedJoinRoute,
} from "../../../shared/src/workflow-branch-join-contract";

type Statement = {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type WorkflowBranchJoinSelectionDatabase = {
  prepare(sql: string): Statement;
};

export type WorkflowBranchJoinPredecessorSnapshot = {
  stepId: string;
  status: WorkflowJoinCandidateStatus;
  durableOrder?: number;
  selectedBindingIds: readonly string[];
};

export type WorkflowBranchJoinSelectorSnapshot =
  | {
      stepId: string;
      status: "pending" | "failed" | "skipped" | "cancelled" | "unknown_completion";
    }
  | { stepId: string; status: "succeeded"; outcomeId: string };

export type WorkflowBranchSourceSnapshot =
  | {
      branchStepId: string;
      status: "pending" | "failed" | "skipped" | "cancelled" | "unknown_completion";
    }
  | { branchStepId: string; status: "succeeded"; value: WorkflowBranchScalar };

export type WorkflowBranchJoinAuthoritativeState = {
  /** Called synchronously inside the scheduler-owned transaction. */
  readPredecessors(input: {
    runId: string;
    predecessorStepIds: readonly string[];
  }): readonly WorkflowBranchJoinPredecessorSnapshot[];
  /** Called synchronously inside the scheduler-owned transaction. */
  readSelector(input: {
    runId: string;
    selectorStepId: string;
  }): WorkflowBranchJoinSelectorSnapshot;
  /** Reads the pinned executable's immutable SELECTED routing contract. */
  readSelectedJoinRoutes(input: {
    runId: string;
    joinStepId: string;
    selectorStepId: string;
  }): readonly WorkflowSelectedJoinRoute[];
  /** Resolves a workflow-input or step-output source from authoritative run rows. */
  readBranchSource(input: {
    runId: string;
    branchStep: WorkflowBranchStepV4;
  }): WorkflowBranchSourceSnapshot;
};

export type StoredWorkflowBranchSelection = {
  state: "selected";
  runId: string;
  branchStepId: string;
  outcomeId: string;
  sourceValue: WorkflowBranchScalar;
  sourceValueDigest: string;
  selectionFence: string;
  selectedAt: string;
  decisionDigest: string;
};

export type StoredWorkflowBranchCancellation = {
  state: "cancelled";
  runId: string;
  branchStepId: string;
  cancellationFence: string;
  cancelledAt: string;
  decisionDigest: string;
};

export type StoredWorkflowBranchDecision =
  | StoredWorkflowBranchSelection
  | StoredWorkflowBranchCancellation
  | {
      state: "inert";
      runId: string;
      branchStepId: string;
      sourceDecisionKind: "selected" | "cancelled";
      decisionDigest: string;
    };

export type StageWorkflowBranchSelectionInput = {
  runId: string;
  branchStep: WorkflowBranchStepV4;
  outcomeId: string;
  selectionFence: string;
  selectedAt: string;
};

export type FenceWorkflowBranchCancellationInput = {
  runId: string;
  branchStepId: string;
  cancellationFence: string;
  cancelledAt: string;
};

export type StoredWorkflowBranchJoinSelection = {
  state: "selected";
  runId: string;
  joinStepId: string;
  selection: WorkflowJoinSelectionRecord;
  selectorSnapshot?: WorkflowBranchJoinSelectorSnapshot;
  selectedRoutes?: readonly WorkflowSelectedJoinRoute[];
  declaredPredecessorStepIds: readonly string[];
  predecessorSnapshot: readonly WorkflowBranchJoinPredecessorSnapshot[];
  decisionDigest: string;
};

export type StoredWorkflowBranchJoinCancellation = {
  state: "cancelled";
  runId: string;
  joinStepId: string;
  cancellationFence: string;
  cancelledAt: string;
  decisionDigest: string;
};

export type StoredWorkflowBranchJoinDecision =
  | StoredWorkflowBranchJoinSelection
  | StoredWorkflowBranchJoinCancellation
  | {
      state: "inert";
      runId: string;
      joinStepId: string;
      sourceDecisionKind: "any" | "selected" | "cancelled";
      decisionDigest: string;
    };

export type StageWorkflowBranchJoinSelectionInput = {
  runId: string;
  selection: WorkflowJoinSelectionRecord;
  selectorStepId?: string;
  declaredPredecessorStepIds: readonly string[];
};

export type FenceWorkflowBranchJoinCancellationInput = {
  runId: string;
  joinStepId: string;
  cancellationFence: string;
  cancelledAt: string;
};

export type StageWorkflowBranchJoinSelectionResult =
  | { outcome: "selected"; decision: StoredWorkflowBranchJoinSelection; replayed: boolean }
  | { outcome: "cancelled"; decision: StoredWorkflowBranchJoinCancellation };

export type FenceWorkflowBranchJoinCancellationResult =
  | { outcome: "cancelled"; decision: StoredWorkflowBranchJoinCancellation; replayed: boolean }
  | { outcome: "already_selected"; decision: StoredWorkflowBranchJoinSelection };

export type StageWorkflowBranchSelectionResult =
  | { outcome: "selected"; decision: StoredWorkflowBranchSelection; replayed: boolean }
  | { outcome: "cancelled"; decision: StoredWorkflowBranchCancellation };

export type FenceWorkflowBranchCancellationResult =
  | { outcome: "cancelled"; decision: StoredWorkflowBranchCancellation; replayed: boolean }
  | { outcome: "already_selected"; decision: StoredWorkflowBranchSelection };

export type WorkflowBranchJoinSelectionStoreErrorCode = "invalid" | "conflict" | "corrupt";

export class WorkflowBranchJoinSelectionStoreError extends Error {
  constructor(
    readonly code: WorkflowBranchJoinSelectionStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkflowBranchJoinSelectionStoreError";
  }
}

type DecisionRow = {
  run_id: unknown;
  join_step_id: unknown;
  decision_kind: unknown;
  selection_fence: unknown;
  cancellation_fence: unknown;
  winner_step_id: unknown;
  durable_order: unknown;
  selected_outcome_id: unknown;
  selector_step_id: unknown;
  selector_snapshot_json: unknown;
  selected_routes_json: unknown;
  selected_predecessor_ids_json: unknown;
  selected_binding_ids_json: unknown;
  declared_predecessor_ids_json: unknown;
  predecessor_snapshot_json: unknown;
  imported_inert: unknown;
  decision_json: unknown;
  decision_digest: unknown;
  created_at: unknown;
};

type BranchDecisionRow = {
  run_id: unknown;
  branch_step_id: unknown;
  decision_kind: unknown;
  selection_fence: unknown;
  cancellation_fence: unknown;
  outcome_id: unknown;
  source_value_json: unknown;
  source_value_digest: unknown;
  imported_inert: unknown;
  decision_json: unknown;
  decision_digest: unknown;
  created_at: unknown;
};

function assertIdentifier(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 200) {
    throw new WorkflowBranchJoinSelectionStoreError("invalid", `${label} is invalid.`);
  }
}

function assertTimestamp(value: unknown, label: string): asserts value is string {
  if (
    typeof value !== "string" ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    throw new WorkflowBranchJoinSelectionStoreError("invalid", `${label} is invalid.`);
  }
}

function assertUniqueIdentifiers(
  values: readonly unknown[],
  label: string,
): asserts values is readonly string[] {
  for (const value of values) assertIdentifier(value, label);
  if (new Set(values).size !== values.length) {
    throw new WorkflowBranchJoinSelectionStoreError("invalid", `${label} must be unique.`);
  }
}

function assertExactKeys(value: object, allowed: readonly string[], label: string) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new WorkflowBranchJoinSelectionStoreError(
      "invalid",
      `${label} contains unsupported fields: ${unknown.join(", ")}.`,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertBranchScalar(value: unknown, label: string): asserts value is WorkflowBranchScalar {
  if (
    value !== null &&
    typeof value !== "string" &&
    typeof value !== "boolean" &&
    !(typeof value === "number" && Number.isFinite(value))
  ) {
    throw new WorkflowBranchJoinSelectionStoreError("invalid", `${label} is invalid.`);
  }
}

function asCorrupt(action: () => void, message: string) {
  try {
    action();
  } catch (error) {
    if (error instanceof WorkflowBranchJoinSelectionStoreError) {
      throw new WorkflowBranchJoinSelectionStoreError("corrupt", message);
    }
    throw error;
  }
}

function exactArray(left: readonly string[], right: readonly string[]) {
  return canonicalWorkflowJson(left) === canonicalWorkflowJson(right);
}

function decisionPayloadDigest(decision: unknown): string {
  return workflowBranchJoinCanonicalDigest(decision);
}

function assertJoinAuditColumns(row: DecisionRow, value: Record<string, unknown>) {
  if (value.state === "cancelled") {
    if (
      row.selection_fence !== null ||
      row.cancellation_fence !== value.cancellationFence ||
      row.winner_step_id !== null ||
      row.durable_order !== null ||
      row.selected_outcome_id !== null ||
      row.selector_step_id !== null ||
      row.selector_snapshot_json !== null ||
      row.selected_routes_json !== null ||
      row.selected_predecessor_ids_json !== null ||
      row.selected_binding_ids_json !== "[]" ||
      row.declared_predecessor_ids_json !== "[]" ||
      row.predecessor_snapshot_json !== "[]" ||
      row.created_at !== value.cancelledAt
    ) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "corrupt",
        "Branch/join cancellation audit columns disagree with the payload.",
      );
    }
    return;
  }
  const selection = value.selection as Record<string, unknown>;
  const selected = selection.joinKind === "selected";
  if (
    row.selection_fence !== selection.selectionFence ||
    row.cancellation_fence !== null ||
    row.winner_step_id !== (selected ? null : selection.winnerStepId) ||
    row.durable_order !== (selected ? null : selection.durableOrder) ||
    row.selected_outcome_id !== (selected ? selection.selectedOutcomeId : null) ||
    row.selector_step_id !==
      (selected ? (value.selectorSnapshot as Record<string, unknown>).stepId : null) ||
    row.selector_snapshot_json !==
      (selected ? canonicalWorkflowJson(value.selectorSnapshot) : null) ||
    row.selected_routes_json !== (selected ? canonicalWorkflowJson(value.selectedRoutes) : null) ||
    row.selected_predecessor_ids_json !==
      (selected ? canonicalWorkflowJson(selection.selectedPredecessorStepIds) : null) ||
    row.selected_binding_ids_json !== canonicalWorkflowJson(selection.selectedBindingIds) ||
    row.declared_predecessor_ids_json !== canonicalWorkflowJson(value.declaredPredecessorStepIds) ||
    row.predecessor_snapshot_json !== canonicalWorkflowJson(value.predecessorSnapshot) ||
    row.created_at !== selection.selectedAt
  ) {
    throw new WorkflowBranchJoinSelectionStoreError(
      "corrupt",
      "Branch/join selection audit columns disagree with the payload.",
    );
  }
}

function assertBranchAuditColumns(row: BranchDecisionRow, value: Record<string, unknown>) {
  if (value.state === "cancelled") {
    if (
      row.selection_fence !== null ||
      row.cancellation_fence !== value.cancellationFence ||
      row.outcome_id !== null ||
      row.source_value_json !== null ||
      row.source_value_digest !== null ||
      row.created_at !== value.cancelledAt
    ) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "corrupt",
        "Branch cancellation audit columns disagree with the payload.",
      );
    }
    return;
  }
  if (
    row.selection_fence !== value.selectionFence ||
    row.cancellation_fence !== null ||
    row.outcome_id !== value.outcomeId ||
    row.source_value_json !== canonicalWorkflowJson(value.sourceValue) ||
    row.source_value_digest !== value.sourceValueDigest ||
    row.created_at !== value.selectedAt
  ) {
    throw new WorkflowBranchJoinSelectionStoreError(
      "corrupt",
      "Branch selection audit columns disagree with the payload.",
    );
  }
}

function parseDecision(row: DecisionRow): StoredWorkflowBranchJoinDecision {
  if (
    typeof row.run_id !== "string" ||
    typeof row.join_step_id !== "string" ||
    typeof row.decision_kind !== "string" ||
    typeof row.imported_inert !== "number" ||
    typeof row.decision_json !== "string" ||
    typeof row.decision_digest !== "string"
  ) {
    throw new WorkflowBranchJoinSelectionStoreError(
      "corrupt",
      "Branch/join decision row is malformed.",
    );
  }
  if (row.imported_inert !== 0 && row.imported_inert !== 1) {
    throw new WorkflowBranchJoinSelectionStoreError(
      "corrupt",
      "Branch/join imported-inert marker is invalid.",
    );
  }
  if (row.imported_inert === 1) {
    if (
      row.decision_kind !== "any" &&
      row.decision_kind !== "selected" &&
      row.decision_kind !== "cancelled"
    ) {
      throw new WorkflowBranchJoinSelectionStoreError("corrupt", "Inert decision kind is invalid.");
    }
    return {
      state: "inert",
      runId: row.run_id,
      joinStepId: row.join_step_id,
      sourceDecisionKind: row.decision_kind as "any" | "selected" | "cancelled",
      decisionDigest: row.decision_digest,
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(row.decision_json);
  } catch {
    throw new WorkflowBranchJoinSelectionStoreError(
      "corrupt",
      "Branch/join decision JSON is invalid.",
    );
  }
  if (!isRecord(value)) {
    throw new WorkflowBranchJoinSelectionStoreError(
      "corrupt",
      "Branch/join decision payload is malformed.",
    );
  }
  if (value.state === "cancelled") {
    asCorrupt(() => {
      assertExactKeys(
        value,
        ["state", "runId", "joinStepId", "cancellationFence", "cancelledAt"],
        "Persisted cancellation",
      );
      if (
        value.runId !== row.run_id ||
        value.joinStepId !== row.join_step_id ||
        row.decision_kind !== "cancelled" ||
        typeof value.cancellationFence !== "string" ||
        typeof value.cancelledAt !== "string"
      ) {
        throw new WorkflowBranchJoinSelectionStoreError("invalid", "identity mismatch");
      }
      assertIdentifier(value.cancellationFence, "Cancellation fence");
      assertTimestamp(value.cancelledAt, "Cancellation timestamp");
    }, "Branch/join cancellation payload is malformed.");
  } else if (value.state === "selected") {
    asCorrupt(() => {
      if (!isRecord(value.selection)) {
        throw new WorkflowBranchJoinSelectionStoreError("invalid", "selection is invalid");
      }
      const joinKind = value.selection.joinKind;
      assertExactKeys(
        value,
        joinKind === "selected"
          ? [
              "state",
              "runId",
              "joinStepId",
              "selection",
              "selectorSnapshot",
              "selectedRoutes",
              "declaredPredecessorStepIds",
              "predecessorSnapshot",
            ]
          : [
              "state",
              "runId",
              "joinStepId",
              "selection",
              "declaredPredecessorStepIds",
              "predecessorSnapshot",
            ],
        "Persisted selection",
      );
      if (
        value.runId !== row.run_id ||
        value.joinStepId !== row.join_step_id ||
        (joinKind !== "any" && joinKind !== "selected") ||
        joinKind !== row.decision_kind ||
        !Array.isArray(value.declaredPredecessorStepIds) ||
        !value.declaredPredecessorStepIds.every((item) => typeof item === "string") ||
        !Array.isArray(value.predecessorSnapshot)
      ) {
        throw new WorkflowBranchJoinSelectionStoreError("invalid", "identity mismatch");
      }
      const selection = value.selection;
      assertExactKeys(
        selection,
        joinKind === "any"
          ? [
              "joinStepId",
              "joinKind",
              "winnerStepId",
              "durableOrder",
              "selectedBindingIds",
              "selectionFence",
              "selectedAt",
            ]
          : [
              "joinStepId",
              "joinKind",
              "selectedOutcomeId",
              "selectedPredecessorStepIds",
              "selectedBindingIds",
              "selectionFence",
              "selectedAt",
            ],
        "Persisted join selection",
      );
      if (
        selection.joinStepId !== row.join_step_id ||
        typeof selection.selectionFence !== "string" ||
        typeof selection.selectedAt !== "string" ||
        !Array.isArray(selection.selectedBindingIds) ||
        !selection.selectedBindingIds.every((item) => typeof item === "string")
      ) {
        throw new WorkflowBranchJoinSelectionStoreError("invalid", "selection fields invalid");
      }
      assertIdentifier(selection.selectionFence, "Selection fence");
      assertTimestamp(selection.selectedAt, "Selection timestamp");
      assertUniqueIdentifiers(selection.selectedBindingIds, "Selected binding id");
      validatePredecessorUniverse(
        value.declaredPredecessorStepIds,
        value.predecessorSnapshot as WorkflowBranchJoinPredecessorSnapshot[],
      );
      if (joinKind === "any") {
        if (
          typeof selection.winnerStepId !== "string" ||
          !Number.isSafeInteger(selection.durableOrder) ||
          (selection.durableOrder as number) < 0
        ) {
          throw new WorkflowBranchJoinSelectionStoreError("invalid", "ANY fields invalid");
        }
        assertIdentifier(selection.winnerStepId, "ANY winner step id");
      } else {
        if (
          typeof selection.selectedOutcomeId !== "string" ||
          !Array.isArray(selection.selectedPredecessorStepIds) ||
          !selection.selectedPredecessorStepIds.every((item) => typeof item === "string") ||
          !isRecord(value.selectorSnapshot) ||
          !Array.isArray(value.selectedRoutes)
        ) {
          throw new WorkflowBranchJoinSelectionStoreError("invalid", "SELECTED fields invalid");
        }
        assertIdentifier(selection.selectedOutcomeId, "SELECTED outcome id");
        assertUniqueIdentifiers(selection.selectedPredecessorStepIds, "Selected predecessor id");
        assertExactKeys(
          value.selectorSnapshot,
          ["stepId", "status", "outcomeId"],
          "Persisted selector snapshot",
        );
        if (
          typeof value.selectorSnapshot.stepId !== "string" ||
          value.selectorSnapshot.status !== "succeeded" ||
          value.selectorSnapshot.outcomeId !== selection.selectedOutcomeId
        ) {
          throw new WorkflowBranchJoinSelectionStoreError("invalid", "selector fields invalid");
        }
        assertIdentifier(value.selectorSnapshot.stepId, "Selector step id");
      }
      validateSelection(
        {
          runId: value.runId as string,
          selection: selection as unknown as WorkflowJoinSelectionRecord,
          ...(joinKind === "selected"
            ? {
                selectorStepId: (value.selectorSnapshot as Record<string, unknown>)
                  .stepId as string,
              }
            : {}),
          declaredPredecessorStepIds: value.declaredPredecessorStepIds,
        },
        value.predecessorSnapshot as WorkflowBranchJoinPredecessorSnapshot[],
        joinKind === "selected"
          ? (value.selectorSnapshot as unknown as WorkflowBranchJoinSelectorSnapshot)
          : undefined,
        joinKind === "selected" ? (value.selectedRoutes as WorkflowSelectedJoinRoute[]) : undefined,
      );
    }, "Branch/join selection payload is malformed.");
  } else {
    throw new WorkflowBranchJoinSelectionStoreError(
      "corrupt",
      "Branch/join decision state is invalid.",
    );
  }
  if (decisionPayloadDigest(value) !== row.decision_digest) {
    throw new WorkflowBranchJoinSelectionStoreError(
      "corrupt",
      "Branch/join decision digest is invalid.",
    );
  }
  assertJoinAuditColumns(row, value);
  return { ...value, decisionDigest: row.decision_digest } as StoredWorkflowBranchJoinDecision;
}

function parseBranchDecision(row: BranchDecisionRow): StoredWorkflowBranchDecision {
  if (
    typeof row.run_id !== "string" ||
    typeof row.branch_step_id !== "string" ||
    (row.decision_kind !== "selected" && row.decision_kind !== "cancelled") ||
    typeof row.imported_inert !== "number" ||
    typeof row.decision_json !== "string" ||
    typeof row.decision_digest !== "string"
  ) {
    throw new WorkflowBranchJoinSelectionStoreError("corrupt", "Branch decision row is malformed.");
  }
  if (row.imported_inert !== 0 && row.imported_inert !== 1) {
    throw new WorkflowBranchJoinSelectionStoreError(
      "corrupt",
      "Branch imported-inert marker is invalid.",
    );
  }
  if (row.imported_inert === 1) {
    return {
      state: "inert",
      runId: row.run_id,
      branchStepId: row.branch_step_id,
      sourceDecisionKind: row.decision_kind,
      decisionDigest: row.decision_digest,
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(row.decision_json);
  } catch {
    throw new WorkflowBranchJoinSelectionStoreError("corrupt", "Branch decision JSON is invalid.");
  }
  if (!isRecord(value)) {
    throw new WorkflowBranchJoinSelectionStoreError(
      "corrupt",
      "Branch decision payload is malformed.",
    );
  }
  asCorrupt(() => {
    assertExactKeys(
      value,
      value.state === "selected"
        ? [
            "state",
            "runId",
            "branchStepId",
            "outcomeId",
            "sourceValue",
            "sourceValueDigest",
            "selectionFence",
            "selectedAt",
          ]
        : ["state", "runId", "branchStepId", "cancellationFence", "cancelledAt"],
      "Persisted branch decision",
    );
    if (
      (value.state !== "selected" && value.state !== "cancelled") ||
      value.runId !== row.run_id ||
      value.branchStepId !== row.branch_step_id ||
      value.state !== row.decision_kind
    ) {
      throw new WorkflowBranchJoinSelectionStoreError("invalid", "identity mismatch");
    }
    if (value.state === "selected") {
      if (
        typeof value.outcomeId !== "string" ||
        typeof value.sourceValueDigest !== "string" ||
        typeof value.selectionFence !== "string" ||
        typeof value.selectedAt !== "string"
      ) {
        throw new WorkflowBranchJoinSelectionStoreError("invalid", "selection fields invalid");
      }
      assertIdentifier(value.outcomeId, "Branch outcome id");
      assertBranchScalar(value.sourceValue, "Branch source value");
      assertIdentifier(value.selectionFence, "Branch selection fence");
      assertTimestamp(value.selectedAt, "Branch selection timestamp");
      if (workflowBranchJoinCanonicalDigest(value.sourceValue) !== value.sourceValueDigest) {
        throw new WorkflowBranchJoinSelectionStoreError("invalid", "source digest mismatch");
      }
    } else {
      if (typeof value.cancellationFence !== "string" || typeof value.cancelledAt !== "string") {
        throw new WorkflowBranchJoinSelectionStoreError("invalid", "cancellation fields invalid");
      }
      assertIdentifier(value.cancellationFence, "Branch cancellation fence");
      assertTimestamp(value.cancelledAt, "Branch cancellation timestamp");
    }
  }, "Branch decision payload is malformed.");
  if (decisionPayloadDigest(value) !== row.decision_digest) {
    throw new WorkflowBranchJoinSelectionStoreError(
      "corrupt",
      "Branch decision digest is invalid.",
    );
  }
  assertBranchAuditColumns(row, value);
  return { ...value, decisionDigest: row.decision_digest } as StoredWorkflowBranchDecision;
}

function validatePredecessorUniverse(
  declaredPredecessorStepIds: readonly string[],
  predecessorSnapshot: readonly WorkflowBranchJoinPredecessorSnapshot[],
) {
  assertUniqueIdentifiers(declaredPredecessorStepIds, "Declared predecessor id");
  if (predecessorSnapshot.some((candidate) => !isRecord(candidate))) {
    throw new WorkflowBranchJoinSelectionStoreError(
      "invalid",
      "Predecessor snapshot entries must be objects.",
    );
  }
  const snapshotIds = predecessorSnapshot.map((candidate) => candidate.stepId);
  assertUniqueIdentifiers(snapshotIds, "Predecessor snapshot id");
  if (
    declaredPredecessorStepIds.length === 0 ||
    new Set(declaredPredecessorStepIds).size !== new Set(snapshotIds).size ||
    declaredPredecessorStepIds.some((stepId) => !snapshotIds.includes(stepId))
  ) {
    throw new WorkflowBranchJoinSelectionStoreError(
      "invalid",
      "Predecessor snapshot must exactly cover the declared predecessor universe.",
    );
  }
  for (const candidate of predecessorSnapshot) {
    assertExactKeys(
      candidate,
      ["stepId", "status", "durableOrder", "selectedBindingIds"],
      `Predecessor ${candidate.stepId}`,
    );
    if (
      !["pending", "succeeded", "failed", "skipped", "cancelled", "unknown_completion"].includes(
        candidate.status,
      ) ||
      !Array.isArray(candidate.selectedBindingIds)
    ) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "invalid",
        `Predecessor ${candidate.stepId} status or bindings are invalid.`,
      );
    }
    assertUniqueIdentifiers(candidate.selectedBindingIds, "Selected binding id");
    if (
      candidate.durableOrder !== undefined &&
      (!Number.isSafeInteger(candidate.durableOrder) || candidate.durableOrder < 0)
    ) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "invalid",
        `Predecessor ${candidate.stepId} has an invalid durable order.`,
      );
    }
  }
}

function validateSelection(
  input: StageWorkflowBranchJoinSelectionInput,
  predecessorSnapshot: readonly WorkflowBranchJoinPredecessorSnapshot[],
  selectorSnapshot?: WorkflowBranchJoinSelectorSnapshot,
  selectedRoutes?: readonly WorkflowSelectedJoinRoute[],
) {
  assertIdentifier(input.runId, "Run id");
  assertIdentifier(input.selection.joinStepId, "Join step id");
  assertIdentifier(input.selection.selectionFence, "Selection fence");
  assertTimestamp(input.selection.selectedAt, "Selection timestamp");
  assertUniqueIdentifiers(input.selection.selectedBindingIds, "Selected binding id");
  validatePredecessorUniverse(input.declaredPredecessorStepIds, predecessorSnapshot);
  if (input.selection.joinKind === "any") {
    if (
      input.selectorStepId !== undefined ||
      selectedRoutes !== undefined ||
      selectorSnapshot !== undefined
    ) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "invalid",
        "ANY joins cannot persist a selector snapshot.",
      );
    }
    assertIdentifier(input.selection.winnerStepId, "ANY winner step id");
    const resolution = resolveWorkflowAnyJoin({
      predecessorStepIds: input.declaredPredecessorStepIds,
      candidates: predecessorSnapshot as readonly WorkflowAnyJoinCandidate[],
      onExhausted: "fail",
      cancellationFenced: false,
    });
    if (
      resolution.state !== "ready" ||
      resolution.winnerStepId !== input.selection.winnerStepId ||
      resolution.durableOrder !== input.selection.durableOrder ||
      !exactArray(resolution.selectedBindingIds, input.selection.selectedBindingIds)
    ) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "invalid",
        "ANY selection does not match the first durable successful predecessor and binding set.",
      );
    }
    return;
  }
  if (!input.selectorStepId || !selectorSnapshot || !selectedRoutes) {
    throw new WorkflowBranchJoinSelectionStoreError(
      "invalid",
      "SELECTED joins require an authoritative selector snapshot.",
    );
  }
  assertExactKeys(
    selectorSnapshot,
    selectorSnapshot.status === "succeeded"
      ? ["stepId", "status", "outcomeId"]
      : ["stepId", "status"],
    "Selector snapshot",
  );
  assertIdentifier(input.selectorStepId, "Selector step id");
  if (
    selectorSnapshot.stepId !== input.selectorStepId ||
    selectorSnapshot.status !== "succeeded" ||
    selectorSnapshot.outcomeId !== input.selection.selectedOutcomeId
  ) {
    throw new WorkflowBranchJoinSelectionStoreError(
      "invalid",
      "SELECTED outcome does not match the authoritative successful selector.",
    );
  }
  assertIdentifier(input.selection.selectedOutcomeId, "SELECTED outcome id");
  for (const route of selectedRoutes) {
    if (!isRecord(route)) {
      throw new WorkflowBranchJoinSelectionStoreError("invalid", "SELECTED route is invalid.");
    }
    assertExactKeys(route, ["outcomeId", "predecessorStepIds"], "SELECTED route");
    assertIdentifier(route.outcomeId, "SELECTED route outcome id");
    if (!Array.isArray(route.predecessorStepIds)) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "invalid",
        "SELECTED route predecessors are invalid.",
      );
    }
    assertUniqueIdentifiers(route.predecessorStepIds, "SELECTED route predecessor id");
    if (
      route.predecessorStepIds.length === 0 ||
      route.predecessorStepIds.some(
        (predecessorStepId) => !input.declaredPredecessorStepIds.includes(predecessorStepId),
      )
    ) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "invalid",
        "SELECTED routes must contain declared predecessors.",
      );
    }
  }
  const resolution = resolveWorkflowSelectedJoin({
    selectedOutcomeId: selectorSnapshot.outcomeId,
    routes: selectedRoutes,
    candidates: predecessorSnapshot as readonly WorkflowSelectedJoinCandidate[],
    onSelectedNonSuccess: "fail",
    cancellationFenced: false,
  });
  if (
    resolution.state !== "ready" ||
    !exactArray(
      resolution.selectedPredecessorStepIds,
      input.selection.selectedPredecessorStepIds,
    ) ||
    !exactArray(resolution.selectedBindingIds, input.selection.selectedBindingIds)
  ) {
    throw new WorkflowBranchJoinSelectionStoreError(
      "invalid",
      "SELECTED selection must exactly match the authoritative selected route and binding set.",
    );
  }
}

export function createWorkflowBranchJoinSelectionStore({
  db,
  authoritativeState,
}: {
  db: WorkflowBranchJoinSelectionDatabase;
  authoritativeState: WorkflowBranchJoinAuthoritativeState;
}) {
  const readPredecessors = (runId: string, predecessorStepIds: readonly string[]) => {
    const snapshot = structuredClone(
      authoritativeState.readPredecessors({ runId, predecessorStepIds }),
    );
    validatePredecessorUniverse(predecessorStepIds, snapshot);
    return snapshot;
  };

  const readSelector = (runId: string, selectorStepId: string) => {
    const snapshot = structuredClone(authoritativeState.readSelector({ runId, selectorStepId }));
    assertIdentifier(snapshot.stepId, "Selector snapshot step id");
    if (snapshot.stepId !== selectorStepId) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "invalid",
        "Authoritative selector snapshot does not match the requested selector.",
      );
    }
    assertExactKeys(
      snapshot,
      snapshot.status === "succeeded" ? ["stepId", "status", "outcomeId"] : ["stepId", "status"],
      "Selector snapshot",
    );
    if (
      !["pending", "succeeded", "failed", "skipped", "cancelled", "unknown_completion"].includes(
        snapshot.status,
      )
    ) {
      throw new WorkflowBranchJoinSelectionStoreError("invalid", "Selector status is invalid.");
    }
    if (snapshot.status === "succeeded")
      assertIdentifier(snapshot.outcomeId, "Selector outcome id");
    return snapshot;
  };

  const readSelectedJoinRoutes = (runId: string, joinStepId: string, selectorStepId: string) => {
    const routes = structuredClone(
      authoritativeState.readSelectedJoinRoutes({ runId, joinStepId, selectorStepId }),
    );
    if (!Array.isArray(routes)) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "invalid",
        "Authoritative SELECTED routes are invalid.",
      );
    }
    return routes;
  };

  const readBranchSource = (runId: string, branchStep: WorkflowBranchStepV4) => {
    const snapshot = structuredClone(authoritativeState.readBranchSource({ runId, branchStep }));
    assertIdentifier(snapshot.branchStepId, "Branch source snapshot step id");
    if (snapshot.branchStepId !== branchStep.id) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "invalid",
        "Authoritative branch source snapshot does not match the requested branch.",
      );
    }
    assertExactKeys(
      snapshot,
      snapshot.status === "succeeded"
        ? ["branchStepId", "status", "value"]
        : ["branchStepId", "status"],
      "Branch source snapshot",
    );
    if (
      !["pending", "succeeded", "failed", "skipped", "cancelled", "unknown_completion"].includes(
        snapshot.status,
      )
    ) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "invalid",
        "Branch source status is invalid.",
      );
    }
    if (snapshot.status === "succeeded") {
      assertBranchScalar(snapshot.value, "Branch source value");
    }
    return snapshot;
  };

  const getDecision = (
    runId: string,
    joinStepId: string,
  ): StoredWorkflowBranchJoinDecision | undefined => {
    const row = db
      .prepare(
        `SELECT run_id, join_step_id, decision_kind, selection_fence, cancellation_fence,
                winner_step_id, durable_order, selected_outcome_id, selector_step_id,
                selector_snapshot_json, selected_routes_json, selected_predecessor_ids_json,
                selected_binding_ids_json,
                declared_predecessor_ids_json, predecessor_snapshot_json, decision_json,
                decision_digest, imported_inert, created_at
         FROM workflow_branch_join_decisions WHERE run_id = ? AND join_step_id = ?`,
      )
      .get(runId, joinStepId) as DecisionRow | undefined;
    return row ? parseDecision(row) : undefined;
  };

  const getBranchDecision = (
    runId: string,
    branchStepId: string,
  ): StoredWorkflowBranchDecision | undefined => {
    const row = db
      .prepare(
        `SELECT run_id, branch_step_id, decision_kind, selection_fence, cancellation_fence,
                outcome_id, source_value_json, source_value_digest, decision_json,
                decision_digest, imported_inert, created_at
         FROM workflow_branch_selections WHERE run_id = ? AND branch_step_id = ?`,
      )
      .get(runId, branchStepId) as BranchDecisionRow | undefined;
    return row ? parseBranchDecision(row) : undefined;
  };

  const stageBranchSelection = (
    input: StageWorkflowBranchSelectionInput,
  ): StageWorkflowBranchSelectionResult => {
    assertIdentifier(input.runId, "Run id");
    assertIdentifier(input.branchStep.id, "Branch step id");
    assertIdentifier(input.outcomeId, "Branch outcome id");
    assertIdentifier(input.selectionFence, "Branch selection fence");
    assertTimestamp(input.selectedAt, "Branch selection timestamp");
    const source = readBranchSource(input.runId, input.branchStep);
    if (source.status !== "succeeded") {
      throw new WorkflowBranchJoinSelectionStoreError(
        "invalid",
        "A branch can be selected only from an authoritative successful source snapshot.",
      );
    }
    const selected = selectWorkflowBranchOutcome(input.branchStep, source.value);
    if (selected.state !== "selected" || selected.outcomeId !== input.outcomeId) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "invalid",
        "Branch outcome does not match the authoritative source value.",
      );
    }
    const sourceValueDigest = workflowBranchJoinCanonicalDigest(source.value);
    const payload: Omit<StoredWorkflowBranchSelection, "decisionDigest"> = {
      state: "selected",
      runId: input.runId,
      branchStepId: input.branchStep.id,
      outcomeId: input.outcomeId,
      sourceValue: source.value,
      sourceValueDigest,
      selectionFence: input.selectionFence,
      selectedAt: input.selectedAt,
    };
    const decisionDigest = decisionPayloadDigest(payload);
    const existingBefore = getBranchDecision(input.runId, input.branchStep.id);
    if (existingBefore) {
      if (existingBefore.state === "cancelled") {
        return { outcome: "cancelled", decision: existingBefore };
      }
      if (existingBefore.state === "inert") {
        throw new WorkflowBranchJoinSelectionStoreError(
          "conflict",
          "An imported inert branch decision cannot resume or select work.",
        );
      }
      if (existingBefore.decisionDigest !== decisionDigest) {
        throw new WorkflowBranchJoinSelectionStoreError(
          "conflict",
          "A different immutable branch selection already exists.",
        );
      }
      return { outcome: "selected", decision: existingBefore, replayed: true };
    }
    db.prepare(
      `INSERT OR IGNORE INTO workflow_branch_selections
       (run_id, branch_step_id, decision_kind, selection_fence, cancellation_fence,
        outcome_id, source_value_json, source_value_digest, decision_json, decision_digest,
        created_at)
       VALUES (?, ?, 'selected', ?, NULL, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.runId,
      input.branchStep.id,
      input.selectionFence,
      input.outcomeId,
      canonicalWorkflowJson(source.value),
      sourceValueDigest,
      canonicalWorkflowJson(payload),
      decisionDigest,
      input.selectedAt,
    );
    const stored = getBranchDecision(input.runId, input.branchStep.id);
    if (!stored) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "conflict",
        "Branch selection was not inserted and no competing decision exists.",
      );
    }
    if (stored.state === "cancelled") return { outcome: "cancelled", decision: stored };
    if (stored.state === "inert") {
      throw new WorkflowBranchJoinSelectionStoreError(
        "conflict",
        "An imported inert branch decision cannot resume or select work.",
      );
    }
    if (stored.decisionDigest !== decisionDigest) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "conflict",
        "A different immutable branch selection already exists.",
      );
    }
    return { outcome: "selected", decision: stored, replayed: false };
  };

  const fenceBranchCancellation = (
    input: FenceWorkflowBranchCancellationInput,
  ): FenceWorkflowBranchCancellationResult => {
    assertIdentifier(input.runId, "Run id");
    assertIdentifier(input.branchStepId, "Branch step id");
    assertIdentifier(input.cancellationFence, "Branch cancellation fence");
    assertTimestamp(input.cancelledAt, "Branch cancellation timestamp");
    const payload: Omit<StoredWorkflowBranchCancellation, "decisionDigest"> = {
      state: "cancelled",
      runId: input.runId,
      branchStepId: input.branchStepId,
      cancellationFence: input.cancellationFence,
      cancelledAt: input.cancelledAt,
    };
    const decisionDigest = decisionPayloadDigest(payload);
    const existingBefore = getBranchDecision(input.runId, input.branchStepId);
    if (existingBefore) {
      if (existingBefore.state === "selected") {
        return { outcome: "already_selected", decision: existingBefore };
      }
      if (existingBefore.state === "inert") {
        throw new WorkflowBranchJoinSelectionStoreError(
          "conflict",
          "An imported inert branch decision cannot resume or cancel work.",
        );
      }
      if (existingBefore.decisionDigest !== decisionDigest) {
        throw new WorkflowBranchJoinSelectionStoreError(
          "conflict",
          "A different immutable branch cancellation already exists.",
        );
      }
      return { outcome: "cancelled", decision: existingBefore, replayed: true };
    }
    db.prepare(
      `INSERT OR IGNORE INTO workflow_branch_selections
       (run_id, branch_step_id, decision_kind, selection_fence, cancellation_fence,
        outcome_id, source_value_json, source_value_digest, decision_json, decision_digest,
        created_at)
       VALUES (?, ?, 'cancelled', NULL, ?, NULL, NULL, NULL, ?, ?, ?)`,
    ).run(
      input.runId,
      input.branchStepId,
      input.cancellationFence,
      canonicalWorkflowJson(payload),
      decisionDigest,
      input.cancelledAt,
    );
    const stored = getBranchDecision(input.runId, input.branchStepId);
    if (!stored) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "conflict",
        "Branch cancellation was not inserted and no competing decision exists.",
      );
    }
    if (stored.state === "selected") return { outcome: "already_selected", decision: stored };
    if (stored.state === "inert") {
      throw new WorkflowBranchJoinSelectionStoreError(
        "conflict",
        "An imported inert branch decision cannot resume or cancel work.",
      );
    }
    if (stored.decisionDigest !== decisionDigest) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "conflict",
        "A different immutable branch cancellation already exists.",
      );
    }
    return { outcome: "cancelled", decision: stored, replayed: false };
  };

  /**
   * Transaction-neutral CAS. The scheduler must call this inside the same transaction that marks
   * the downstream step ready; a returned `selected` decision has already been durably inserted.
   */
  const stageSelection = (
    input: StageWorkflowBranchJoinSelectionInput,
  ): StageWorkflowBranchJoinSelectionResult => {
    const predecessorSnapshot = readPredecessors(input.runId, input.declaredPredecessorStepIds);
    const selectorSnapshot = input.selectorStepId
      ? readSelector(input.runId, input.selectorStepId)
      : undefined;
    const joinStepId = input.selection.joinStepId;
    const selectedRoutes =
      input.selection.joinKind === "selected" && input.selectorStepId
        ? readSelectedJoinRoutes(input.runId, joinStepId, input.selectorStepId)
        : undefined;
    validateSelection(input, predecessorSnapshot, selectorSnapshot, selectedRoutes);
    const payload: Omit<StoredWorkflowBranchJoinSelection, "decisionDigest"> = {
      state: "selected",
      runId: input.runId,
      joinStepId,
      selection: structuredClone(input.selection),
      ...(selectorSnapshot ? { selectorSnapshot } : {}),
      ...(selectedRoutes ? { selectedRoutes } : {}),
      declaredPredecessorStepIds: [...input.declaredPredecessorStepIds],
      predecessorSnapshot,
    };
    const decisionDigest = decisionPayloadDigest(payload);
    const existingBefore = getDecision(input.runId, joinStepId);
    if (existingBefore) {
      if (existingBefore.state === "cancelled") {
        return { outcome: "cancelled", decision: existingBefore };
      }
      if (existingBefore.state === "inert") {
        throw new WorkflowBranchJoinSelectionStoreError(
          "conflict",
          "An imported inert branch/join decision cannot resume or select work.",
        );
      }
      if (existingBefore.decisionDigest !== decisionDigest) {
        throw new WorkflowBranchJoinSelectionStoreError(
          "conflict",
          "A different immutable branch/join selection already exists.",
        );
      }
      return { outcome: "selected", decision: existingBefore, replayed: true };
    }
    db.prepare(
      `INSERT OR IGNORE INTO workflow_branch_join_decisions
       (run_id, join_step_id, decision_kind, selection_fence, cancellation_fence,
        winner_step_id, durable_order, selected_outcome_id, selector_step_id, selector_snapshot_json,
        selected_routes_json, selected_predecessor_ids_json,
        selected_binding_ids_json, declared_predecessor_ids_json, predecessor_snapshot_json,
        decision_json, decision_digest, created_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.runId,
      joinStepId,
      input.selection.joinKind,
      input.selection.selectionFence,
      input.selection.joinKind === "any" ? input.selection.winnerStepId : null,
      input.selection.joinKind === "any" ? input.selection.durableOrder : null,
      input.selection.joinKind === "selected" ? input.selection.selectedOutcomeId : null,
      input.selection.joinKind === "selected" ? input.selectorStepId : null,
      selectorSnapshot ? canonicalWorkflowJson(selectorSnapshot) : null,
      selectedRoutes ? canonicalWorkflowJson(selectedRoutes) : null,
      input.selection.joinKind === "selected"
        ? canonicalWorkflowJson(input.selection.selectedPredecessorStepIds)
        : null,
      canonicalWorkflowJson(input.selection.selectedBindingIds),
      canonicalWorkflowJson(input.declaredPredecessorStepIds),
      canonicalWorkflowJson(predecessorSnapshot),
      canonicalWorkflowJson(payload),
      decisionDigest,
      input.selection.selectedAt,
    );
    const stored = getDecision(input.runId, joinStepId);
    if (!stored) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "conflict",
        "Branch/join selection was not inserted and no competing decision exists.",
      );
    }
    if (stored.state === "cancelled") return { outcome: "cancelled", decision: stored };
    if (stored.state === "inert") {
      throw new WorkflowBranchJoinSelectionStoreError(
        "conflict",
        "An imported inert branch/join decision cannot resume or select work.",
      );
    }
    if (stored.decisionDigest !== decisionDigest) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "conflict",
        "A different immutable branch/join selection already exists.",
      );
    }
    return { outcome: "selected", decision: stored, replayed: false };
  };

  /** Transaction-neutral CAS; a prior selection wins, while a prior cancellation fences selection. */
  const fenceCancellation = (
    input: FenceWorkflowBranchJoinCancellationInput,
  ): FenceWorkflowBranchJoinCancellationResult => {
    assertIdentifier(input.runId, "Run id");
    assertIdentifier(input.joinStepId, "Join step id");
    assertIdentifier(input.cancellationFence, "Cancellation fence");
    assertTimestamp(input.cancelledAt, "Cancellation timestamp");
    const payload: Omit<StoredWorkflowBranchJoinCancellation, "decisionDigest"> = {
      state: "cancelled",
      runId: input.runId,
      joinStepId: input.joinStepId,
      cancellationFence: input.cancellationFence,
      cancelledAt: input.cancelledAt,
    };
    const decisionDigest = decisionPayloadDigest(payload);
    const existingBefore = getDecision(input.runId, input.joinStepId);
    if (existingBefore) {
      if (existingBefore.state === "selected") {
        return { outcome: "already_selected", decision: existingBefore };
      }
      if (existingBefore.state === "inert") {
        throw new WorkflowBranchJoinSelectionStoreError(
          "conflict",
          "An imported inert branch/join decision cannot resume or cancel work.",
        );
      }
      if (existingBefore.decisionDigest !== decisionDigest) {
        throw new WorkflowBranchJoinSelectionStoreError(
          "conflict",
          "A different immutable branch/join cancellation already exists.",
        );
      }
      return { outcome: "cancelled", decision: existingBefore, replayed: true };
    }
    db.prepare(
      `INSERT OR IGNORE INTO workflow_branch_join_decisions
       (run_id, join_step_id, decision_kind, selection_fence, cancellation_fence,
        winner_step_id, durable_order, selected_outcome_id, selector_step_id, selector_snapshot_json,
        selected_routes_json, selected_predecessor_ids_json,
        selected_binding_ids_json, declared_predecessor_ids_json, predecessor_snapshot_json,
        decision_json, decision_digest, created_at)
       VALUES (?, ?, 'cancelled', NULL, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '[]', '[]', '[]', ?, ?, ?)`,
    ).run(
      input.runId,
      input.joinStepId,
      input.cancellationFence,
      canonicalWorkflowJson(payload),
      decisionDigest,
      input.cancelledAt,
    );
    const stored = getDecision(input.runId, input.joinStepId);
    if (!stored) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "conflict",
        "Branch/join cancellation was not inserted and no competing decision exists.",
      );
    }
    if (stored.state === "selected") return { outcome: "already_selected", decision: stored };
    if (stored.state === "inert") {
      throw new WorkflowBranchJoinSelectionStoreError(
        "conflict",
        "An imported inert branch/join decision cannot resume or cancel work.",
      );
    }
    if (stored.decisionDigest !== decisionDigest) {
      throw new WorkflowBranchJoinSelectionStoreError(
        "conflict",
        "A different immutable branch/join cancellation already exists.",
      );
    }
    return { outcome: "cancelled", decision: stored, replayed: false };
  };

  return {
    getDecision,
    getBranchDecision,
    readPredecessors,
    readSelector,
    readSelectedJoinRoutes,
    readBranchSource,
    stageSelection,
    stageBranchSelection,
    fenceCancellation,
    fenceBranchCancellation,
  };
}

export type WorkflowBranchJoinSelectionStore = ReturnType<
  typeof createWorkflowBranchJoinSelectionStore
>;
