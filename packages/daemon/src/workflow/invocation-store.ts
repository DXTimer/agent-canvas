import { createHash } from "node:crypto";
import {
  DEFAULT_WORKFLOW_CONTROL_LIMITS,
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type WorkflowExecutionVersionSnapshot,
  type WorkflowResolvedActionSnapshot,
  type WorkflowResolvedExecutionSnapshot,
  type WorkflowVersionReference,
} from "@agent-canvas/shared";
import { stableId } from "../system/ids";
import type { WorkflowExecutionRunTransactionCandidate } from "./execution-store";
import type { WorkflowDatabase } from "./store";

/**
 * Persistence-only control state. Methods intentionally open no transaction and
 * never mutate generic workflow runs, steps, attempts, or effects; later
 * orchestration must compose these writes inside its own outer transaction.
 */
export type WorkflowInvocationStatus =
  | "reserved"
  | "claimed"
  | "child_attached"
  | "succeeded"
  | "failed"
  | "cancelled";

export type WorkflowInvocationRootPacks = {
  rootRunId: string;
  closureDigest: string;
  closureJson: string;
  resolutionDigest: string;
  resolutionJson: string;
  createdAt: string;
};

export type WorkflowInvocationReservation = {
  id: string;
  rootRunId: string;
  parentRunId: string;
  parentStepId: string;
  invocationIndex: number;
  target: WorkflowVersionReference;
  inputDigest: string;
  inputJson: string;
  childVersionDigest: string;
  childVersionJson: string;
  childResolutionDigest: string;
  childResolutionJson: string;
  reservationDigest: string;
  status: WorkflowInvocationStatus;
  claimGeneration: number;
  claimFence?: string;
  leaseOwner?: string;
  leaseExpiresAt?: string;
  childRunId?: string;
  resultDigest?: string;
  resultJson?: string;
  error?: string;
  cancellationReason?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  cancelledAt?: string;
};

export type ReserveWorkflowInvocationInput = {
  rootRunId: string;
  parentRunId: string;
  parentStepId: string;
  invocationIndex: number;
  target: WorkflowVersionReference;
  inputs: unknown;
  versionSnapshot: WorkflowExecutionVersionSnapshot;
  resolution: {
    resolvedExecutions: Readonly<Record<string, WorkflowResolvedExecutionSnapshot>>;
    resolvedActions: Readonly<Record<string, WorkflowResolvedActionSnapshot>>;
  };
  createdAt: string;
  maxTotalChildRuns?: number;
};

export type WorkflowInvocationChildProvenance = {
  kind: "workflow_invocation";
  version: 1;
  reservationId: string;
  reservationDigest: string;
  rootRunId: string;
  parentRunId: string;
  parentStepId: string;
  invocationIndex: number;
};

export type WorkflowInvocationStoreErrorCode =
  | "root_pack_unknown"
  | "root_pack_collision"
  | "reservation_unknown"
  | "reservation_collision"
  | "reservation_not_claimable"
  | "claim_fence_stale"
  | "child_identity_mismatch"
  | "child_collision"
  | "child_unknown"
  | "root_child_limit"
  | "result_collision"
  | "persisted_state_invalid"
  | "input_invalid";

export class WorkflowInvocationStoreError extends Error {
  readonly code: WorkflowInvocationStoreErrorCode;

  constructor(code: WorkflowInvocationStoreErrorCode, message: string) {
    super(message);
    this.name = "WorkflowInvocationStoreError";
    this.code = code;
  }
}

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};
type InvocationDatabase = Omit<WorkflowDatabase, "prepare"> & {
  prepare(sql: string): Statement;
};
type ExactPack = { json: string; digest: string };
export type WorkflowInvocationStoredChildRun = {
  id: string;
  status: string;
  outputs: unknown;
  completedAt?: string;
};

const INVOCATION_STATUSES = new Set<WorkflowInvocationStatus>([
  "reserved",
  "claimed",
  "child_attached",
  "succeeded",
  "failed",
  "cancelled",
]);
const CHILD_RUN_STATUSES = new Set([
  "running",
  "waiting_human",
  "waiting_external",
  "waiting_child",
  "needs_attention",
  "succeeded",
  "failed",
  "cancelled",
]);

function statementChanges(result: unknown): number {
  if (
    typeof result !== "object" ||
    result === null ||
    !("changes" in result) ||
    typeof result.changes !== "number"
  ) {
    throw new WorkflowInvocationStoreError(
      "persisted_state_invalid",
      "Invocation persistence did not return a valid SQLite change count.",
    );
  }
  return result.changes;
}

function requireText(value: string, name: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new WorkflowInvocationStoreError("input_invalid", `${name} must be non-empty.`);
  }
  return trimmed;
}

function requireTimestamp(value: string, name: string): string {
  if (!Number.isFinite(Date.parse(value))) {
    throw new WorkflowInvocationStoreError("input_invalid", `${name} must be an ISO timestamp.`);
  }
  return value;
}

function invalidPersisted(message: string): never {
  throw new WorkflowInvocationStoreError("persisted_state_invalid", message);
}

function storedText(row: Record<string, unknown>, name: string): string {
  const value = row[name];
  if (typeof value !== "string" || value.length === 0) {
    return invalidPersisted(`Persisted ${name} must be a non-empty string.`);
  }
  return value;
}

function storedOptionalText(row: Record<string, unknown>, name: string): string | undefined {
  const value = row[name];
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    return invalidPersisted(`Persisted ${name} must be null or a non-empty string.`);
  }
  return value;
}

function storedInteger(row: Record<string, unknown>, name: string, minimum: number): number {
  const value = row[name];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    return invalidPersisted(`Persisted ${name} must be a safe integer >= ${minimum}.`);
  }
  return value;
}

function storedTimestamp(row: Record<string, unknown>, name: string): string {
  const value = storedText(row, name);
  if (!Number.isFinite(Date.parse(value))) {
    return invalidPersisted(`Persisted ${name} must be an ISO timestamp.`);
  }
  return value;
}

function storedOptionalTimestamp(row: Record<string, unknown>, name: string): string | undefined {
  const value = storedOptionalText(row, name);
  if (value !== undefined && !Number.isFinite(Date.parse(value))) {
    return invalidPersisted(`Persisted ${name} must be null or an ISO timestamp.`);
  }
  return value;
}

function exactDigest(bytes: string): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function exactPack(value: unknown): ExactPack {
  const json = canonicalWorkflowJson(value);
  return { json, digest: exactDigest(json) };
}

function parseExactJson(json: string, name: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(json) as unknown;
  } catch {
    return invalidPersisted(`Persisted ${name} is not valid JSON.`);
  }
  let canonical: string;
  try {
    canonical = canonicalWorkflowJson(value);
  } catch {
    return invalidPersisted(`Persisted ${name} is not canonical workflow JSON.`);
  }
  if (canonical !== json) {
    return invalidPersisted(`Persisted ${name} does not contain exact canonical bytes.`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactTarget(target: WorkflowVersionReference): WorkflowVersionReference {
  const workflowId = requireText(target.workflowId, "target.workflowId");
  const digest = requireText(target.digest, "target.digest");
  if (!Number.isSafeInteger(target.version) || target.version < 1) {
    throw new WorkflowInvocationStoreError(
      "input_invalid",
      "target.version must be a positive safe integer.",
    );
  }
  return { workflowId, version: target.version, digest };
}

function validateVersionSnapshot(
  snapshot: WorkflowExecutionVersionSnapshot,
  target: WorkflowVersionReference,
): ExactPack {
  if (
    snapshot.workflowId !== target.workflowId ||
    snapshot.version !== target.version ||
    snapshot.digest !== target.digest
  ) {
    throw new WorkflowInvocationStoreError(
      "input_invalid",
      "versionSnapshot identity must exactly match the invocation target.",
    );
  }
  if (!Number.isSafeInteger(snapshot.sourceDraftRevision) || snapshot.sourceDraftRevision < 0) {
    throw new WorkflowInvocationStoreError(
      "input_invalid",
      "versionSnapshot.sourceDraftRevision must be a non-negative safe integer.",
    );
  }
  const executableSnapshot = canonicalWorkflowJson(snapshot.executable);
  if (snapshot.executableSnapshot !== executableSnapshot) {
    throw new WorkflowInvocationStoreError(
      "input_invalid",
      "versionSnapshot.executableSnapshot must contain exact canonical executable bytes.",
    );
  }
  if (workflowExecutableDigest(snapshot.executable) !== target.digest) {
    throw new WorkflowInvocationStoreError(
      "input_invalid",
      "versionSnapshot executable digest does not match the invocation target.",
    );
  }
  return exactPack(snapshot);
}

function validateResolutionInput(input: ReserveWorkflowInvocationInput["resolution"]): ExactPack {
  if (!isRecord(input.resolvedExecutions) || !isRecord(input.resolvedActions)) {
    throw new WorkflowInvocationStoreError(
      "input_invalid",
      "resolution must contain resolvedExecutions and resolvedActions objects.",
    );
  }
  return exactPack({
    resolvedExecutions: input.resolvedExecutions,
    resolvedActions: input.resolvedActions,
  });
}

export function workflowInvocationReservationId(input: {
  rootRunId: string;
  parentRunId: string;
  parentStepId: string;
  invocationIndex: number;
}): string {
  return `workflow-invocation-${stableId(canonicalWorkflowJson(input))}`;
}

export function workflowInvocationChildRunId(reservationId: string): string {
  return `workflow-child-${stableId(requireText(reservationId, "reservationId"))}`;
}

function reservationDigest(input: {
  id: string;
  rootRunId: string;
  parentRunId: string;
  parentStepId: string;
  invocationIndex: number;
  target: WorkflowVersionReference;
  inputDigest: string;
  inputJson: string;
  childVersionDigest: string;
  childVersionJson: string;
  childResolutionDigest: string;
  childResolutionJson: string;
}): string {
  return exactDigest(canonicalWorkflowJson(input));
}

export function workflowInvocationChildProvenance(
  reservation: WorkflowInvocationReservation,
): WorkflowInvocationChildProvenance {
  return {
    kind: "workflow_invocation",
    version: 1,
    reservationId: reservation.id,
    reservationDigest: reservation.reservationDigest,
    rootRunId: reservation.rootRunId,
    parentRunId: reservation.parentRunId,
    parentStepId: reservation.parentStepId,
    invocationIndex: reservation.invocationIndex,
  };
}

export function validateWorkflowInvocationRootPacksRow(
  row: Record<string, unknown>,
): WorkflowInvocationRootPacks {
  const packs = {
    rootRunId: storedText(row, "root_run_id"),
    closureDigest: storedText(row, "closure_digest"),
    closureJson: storedText(row, "closure_json"),
    resolutionDigest: storedText(row, "resolution_digest"),
    resolutionJson: storedText(row, "resolution_json"),
    createdAt: storedTimestamp(row, "created_at"),
  };
  parseExactJson(packs.closureJson, "closure_json");
  parseExactJson(packs.resolutionJson, "resolution_json");
  if (exactDigest(packs.closureJson) !== packs.closureDigest) {
    return invalidPersisted(`Root pack ${packs.rootRunId} has an invalid closure digest.`);
  }
  if (exactDigest(packs.resolutionJson) !== packs.resolutionDigest) {
    return invalidPersisted(`Root pack ${packs.rootRunId} has an invalid resolution digest.`);
  }
  return packs;
}

function validateReservationLifecycle(reservation: WorkflowInvocationReservation): void {
  const noLease = !reservation.leaseOwner && !reservation.leaseExpiresAt;
  const noResult = !reservation.resultDigest && !reservation.resultJson;
  const noTerminal = !reservation.completedAt && !reservation.cancelledAt;
  const cleanError = !reservation.error;
  const cleanCancellation = !reservation.cancellationReason;
  let valid: boolean;
  if (reservation.status === "reserved") {
    valid =
      reservation.claimGeneration === 0 &&
      !reservation.claimFence &&
      noLease &&
      !reservation.childRunId &&
      noResult &&
      noTerminal &&
      cleanError &&
      cleanCancellation;
  } else if (reservation.status === "claimed") {
    valid =
      reservation.claimGeneration >= 1 &&
      Boolean(reservation.claimFence && reservation.leaseOwner && reservation.leaseExpiresAt) &&
      !reservation.childRunId &&
      noResult &&
      noTerminal &&
      cleanError &&
      cleanCancellation;
  } else if (reservation.status === "child_attached") {
    valid =
      reservation.claimGeneration >= 1 &&
      Boolean(reservation.claimFence && reservation.childRunId) &&
      noLease &&
      noResult &&
      noTerminal &&
      cleanError &&
      cleanCancellation;
  } else if (reservation.status === "succeeded" || reservation.status === "failed") {
    valid =
      reservation.claimGeneration >= 1 &&
      Boolean(
        reservation.claimFence &&
        reservation.childRunId &&
        reservation.resultDigest &&
        reservation.resultJson &&
        reservation.completedAt,
      ) &&
      noLease &&
      !reservation.cancelledAt &&
      cleanError &&
      cleanCancellation;
  } else {
    const validCancellationLineage =
      (reservation.claimGeneration === 0 && !reservation.claimFence && !reservation.childRunId) ||
      (reservation.claimGeneration >= 1 && Boolean(reservation.claimFence));
    valid =
      validCancellationLineage &&
      noLease &&
      noResult &&
      Boolean(
        reservation.cancellationReason && reservation.completedAt && reservation.cancelledAt,
      ) &&
      cleanError;
  }
  if (!valid) {
    invalidPersisted(
      `Invocation ${reservation.id} has an invalid ${reservation.status} lifecycle.`,
    );
  }
}

export function validateWorkflowInvocationReservationRow(
  row: Record<string, unknown>,
): WorkflowInvocationReservation {
  const status = storedText(row, "status");
  if (!INVOCATION_STATUSES.has(status as WorkflowInvocationStatus)) {
    return invalidPersisted(`Persisted workflow invocation status ${status} is invalid.`);
  }
  const reservation: WorkflowInvocationReservation = {
    id: storedText(row, "id"),
    rootRunId: storedText(row, "root_run_id"),
    parentRunId: storedText(row, "parent_run_id"),
    parentStepId: storedText(row, "parent_step_id"),
    invocationIndex: storedInteger(row, "invocation_index", 0),
    target: {
      workflowId: storedText(row, "target_workflow_id"),
      version: storedInteger(row, "target_workflow_version", 1),
      digest: storedText(row, "target_workflow_digest"),
    },
    inputDigest: storedText(row, "input_digest"),
    inputJson: storedText(row, "input_json"),
    childVersionDigest: storedText(row, "child_version_digest"),
    childVersionJson: storedText(row, "child_version_json"),
    childResolutionDigest: storedText(row, "child_resolution_digest"),
    childResolutionJson: storedText(row, "child_resolution_json"),
    reservationDigest: storedText(row, "reservation_digest"),
    status: status as WorkflowInvocationStatus,
    claimGeneration: storedInteger(row, "claim_generation", 0),
    claimFence: storedOptionalText(row, "claim_fence"),
    leaseOwner: storedOptionalText(row, "lease_owner"),
    leaseExpiresAt: storedOptionalTimestamp(row, "lease_expires_at"),
    childRunId: storedOptionalText(row, "child_run_id"),
    resultDigest: storedOptionalText(row, "result_digest"),
    resultJson: storedOptionalText(row, "result_json"),
    error: storedOptionalText(row, "error"),
    cancellationReason: storedOptionalText(row, "cancellation_reason"),
    createdAt: storedTimestamp(row, "created_at"),
    updatedAt: storedTimestamp(row, "updated_at"),
    completedAt: storedOptionalTimestamp(row, "completed_at"),
    cancelledAt: storedOptionalTimestamp(row, "cancelled_at"),
  };
  const expectedId = workflowInvocationReservationId({
    rootRunId: reservation.rootRunId,
    parentRunId: reservation.parentRunId,
    parentStepId: reservation.parentStepId,
    invocationIndex: reservation.invocationIndex,
  });
  if (reservation.id !== expectedId) {
    return invalidPersisted(`Invocation ${reservation.id} has an invalid deterministic identity.`);
  }
  parseExactJson(reservation.inputJson, "input_json");
  const version = parseExactJson(reservation.childVersionJson, "child_version_json");
  const resolution = parseExactJson(reservation.childResolutionJson, "child_resolution_json");
  if (!isRecord(version) || !isRecord(resolution)) {
    return invalidPersisted(`Invocation ${reservation.id} has invalid child snapshot shapes.`);
  }
  if (
    !isRecord(resolution.resolvedExecutions) ||
    !isRecord(resolution.resolvedActions) ||
    exactDigest(reservation.inputJson) !== reservation.inputDigest ||
    exactDigest(reservation.childVersionJson) !== reservation.childVersionDigest ||
    exactDigest(reservation.childResolutionJson) !== reservation.childResolutionDigest
  ) {
    return invalidPersisted(`Invocation ${reservation.id} has invalid exact child packs.`);
  }
  const typedVersion = version as WorkflowExecutionVersionSnapshot;
  if (
    typedVersion.workflowId !== reservation.target.workflowId ||
    typedVersion.version !== reservation.target.version ||
    typedVersion.digest !== reservation.target.digest ||
    !Number.isSafeInteger(typedVersion.sourceDraftRevision) ||
    typedVersion.sourceDraftRevision < 0 ||
    !isRecord(typedVersion.executable) ||
    typedVersion.executableSnapshot !== canonicalWorkflowJson(typedVersion.executable) ||
    workflowExecutableDigest(typedVersion.executable) !== reservation.target.digest
  ) {
    return invalidPersisted(`Invocation ${reservation.id} has an invalid child version snapshot.`);
  }
  const expectedDigest = reservationDigest({
    id: reservation.id,
    rootRunId: reservation.rootRunId,
    parentRunId: reservation.parentRunId,
    parentStepId: reservation.parentStepId,
    invocationIndex: reservation.invocationIndex,
    target: reservation.target,
    inputDigest: reservation.inputDigest,
    inputJson: reservation.inputJson,
    childVersionDigest: reservation.childVersionDigest,
    childVersionJson: reservation.childVersionJson,
    childResolutionDigest: reservation.childResolutionDigest,
    childResolutionJson: reservation.childResolutionJson,
  });
  if (expectedDigest !== reservation.reservationDigest) {
    return invalidPersisted(`Invocation ${reservation.id} has an invalid reservation digest.`);
  }
  validateReservationLifecycle(reservation);
  if (
    reservation.childRunId &&
    reservation.childRunId !== workflowInvocationChildRunId(reservation.id)
  ) {
    return invalidPersisted(`Invocation ${reservation.id} has a non-deterministic child run id.`);
  }
  if (reservation.resultJson) {
    const result = parseExactJson(reservation.resultJson, "result_json");
    if (
      exactDigest(reservation.resultJson) !== reservation.resultDigest ||
      !isRecord(result) ||
      result.status !== reservation.status ||
      !("outputs" in result) ||
      canonicalWorkflowJson(result) !==
        canonicalWorkflowJson({ status: reservation.status, outputs: result.outputs })
    ) {
      return invalidPersisted(`Invocation ${reservation.id} has an invalid terminal result.`);
    }
  }
  return reservation;
}

export function validateWorkflowInvocationChildRunRow(
  reservation: WorkflowInvocationReservation,
  row: Record<string, unknown>,
): WorkflowInvocationStoredChildRun {
  const childRunId = workflowInvocationChildRunId(reservation.id);
  const id = storedText(row, "id");
  const workflowId = storedText(row, "workflow_id");
  const workflowVersion = storedInteger(row, "workflow_version", 1);
  const workflowDigest = storedText(row, "workflow_digest");
  const versionJson = storedText(row, "version_snapshot_json");
  const executionsJson = storedText(row, "resolved_executions_json");
  const actionsJson = storedText(row, "resolved_action_executions_json");
  const inputsJson = storedText(row, "inputs_json");
  const provenanceJson = storedText(row, "trigger_provenance_json");
  const outputsJson = storedText(row, "outputs_json");
  const status = storedText(row, "status");
  const version = parseExactJson(versionJson, "workflow_execution_runs.version_snapshot_json");
  const executions = parseExactJson(
    executionsJson,
    "workflow_execution_runs.resolved_executions_json",
  );
  const actions = parseExactJson(
    actionsJson,
    "workflow_execution_runs.resolved_action_executions_json",
  );
  parseExactJson(inputsJson, "workflow_execution_runs.inputs_json");
  const provenance = parseExactJson(
    provenanceJson,
    "workflow_execution_runs.trigger_provenance_json",
  );
  const outputs = parseExactJson(outputsJson, "workflow_execution_runs.outputs_json");
  if (!CHILD_RUN_STATUSES.has(status)) {
    return invalidPersisted(`Child run ${id} has invalid status ${status}.`);
  }
  const exactResolutionJson = canonicalWorkflowJson({
    resolvedExecutions: executions,
    resolvedActions: actions,
  });
  const expectedProvenance = canonicalWorkflowJson(workflowInvocationChildProvenance(reservation));
  if (
    id !== childRunId ||
    workflowId !== reservation.target.workflowId ||
    workflowVersion !== reservation.target.version ||
    workflowDigest !== reservation.target.digest ||
    canonicalWorkflowJson(version) !== reservation.childVersionJson ||
    exactResolutionJson !== reservation.childResolutionJson ||
    inputsJson !== reservation.inputJson ||
    canonicalWorkflowJson(provenance) !== expectedProvenance
  ) {
    throw new WorkflowInvocationStoreError(
      "child_identity_mismatch",
      `Persisted child run ${id} does not exactly match reservation ${reservation.id}.`,
    );
  }
  return {
    id,
    status,
    outputs,
    completedAt: storedOptionalTimestamp(row, "completed_at"),
  };
}

export function createWorkflowInvocationStore({
  db,
  newFence,
  now,
}: {
  db: InvocationDatabase;
  newFence: () => string;
  now: () => string;
}) {
  const authorityNow = () => requireTimestamp(now(), "now");

  const getRootPacks = (rootRunId: string): WorkflowInvocationRootPacks | undefined => {
    const row = db
      .prepare("SELECT * FROM workflow_invocation_root_packs WHERE root_run_id = ?")
      .get(rootRunId) as Record<string, unknown> | undefined;
    return row ? validateWorkflowInvocationRootPacksRow(row) : undefined;
  };

  const sealRootPacks = (input: {
    rootRunId: string;
    closure: unknown;
    resolution: unknown;
    createdAt: string;
  }): { packs: WorkflowInvocationRootPacks; created: boolean } => {
    const rootRunId = requireText(input.rootRunId, "rootRunId");
    const createdAt = requireTimestamp(input.createdAt, "createdAt");
    const closure = exactPack(input.closure);
    const resolution = exactPack(input.resolution);
    const existing = getRootPacks(rootRunId);
    if (existing) {
      if (
        existing.closureDigest !== closure.digest ||
        existing.closureJson !== closure.json ||
        existing.resolutionDigest !== resolution.digest ||
        existing.resolutionJson !== resolution.json
      ) {
        throw new WorkflowInvocationStoreError(
          "root_pack_collision",
          `Root run ${rootRunId} is already sealed with different exact packs.`,
        );
      }
      return { packs: existing, created: false };
    }
    db.prepare(
      `INSERT INTO workflow_invocation_root_packs
       (root_run_id, closure_digest, closure_json, resolution_digest, resolution_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(rootRunId, closure.digest, closure.json, resolution.digest, resolution.json, createdAt);
    return { packs: getRootPacks(rootRunId)!, created: true };
  };

  const get = (id: string): WorkflowInvocationReservation | undefined => {
    const row = db.prepare("SELECT * FROM workflow_invocations WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? validateWorkflowInvocationReservationRow(row) : undefined;
  };

  const getByChildRunId = (childRunId: string): WorkflowInvocationReservation | undefined => {
    const row = db
      .prepare("SELECT * FROM workflow_invocations WHERE child_run_id = ?")
      .get(childRunId) as Record<string, unknown> | undefined;
    return row ? validateWorkflowInvocationReservationRow(row) : undefined;
  };

  const list = (rootRunId?: string): WorkflowInvocationReservation[] => {
    const rows = (
      rootRunId
        ? db
            .prepare(
              "SELECT * FROM workflow_invocations WHERE root_run_id = ? ORDER BY created_at, id",
            )
            .all(rootRunId)
        : db.prepare("SELECT * FROM workflow_invocations ORDER BY created_at, id").all()
    ) as Record<string, unknown>[];
    return rows.map(validateWorkflowInvocationReservationRow);
  };

  const requireReservation = (id: string) => {
    const reservation = get(id);
    if (!reservation) {
      throw new WorkflowInvocationStoreError(
        "reservation_unknown",
        `Unknown workflow invocation reservation: ${id}`,
      );
    }
    return reservation;
  };

  const validateStoredChild = (
    reservation: WorkflowInvocationReservation,
  ): WorkflowInvocationStoredChildRun | undefined => {
    const childRunId = workflowInvocationChildRunId(reservation.id);
    const row = db.prepare("SELECT * FROM workflow_execution_runs WHERE id = ?").get(childRunId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    return validateWorkflowInvocationChildRunRow(reservation, row);
  };

  const reserve = (
    input: ReserveWorkflowInvocationInput,
  ): { reservation: WorkflowInvocationReservation; created: boolean } => {
    const rootRunId = requireText(input.rootRunId, "rootRunId");
    const parentRunId = requireText(input.parentRunId, "parentRunId");
    const parentStepId = requireText(input.parentStepId, "parentStepId");
    const createdAt = requireTimestamp(input.createdAt, "createdAt");
    const maxTotalChildRuns =
      input.maxTotalChildRuns ?? DEFAULT_WORKFLOW_CONTROL_LIMITS.maxTotalChildRuns;
    if (!Number.isSafeInteger(maxTotalChildRuns) || maxTotalChildRuns < 1) {
      throw new WorkflowInvocationStoreError(
        "input_invalid",
        "maxTotalChildRuns must be a positive safe integer.",
      );
    }
    if (!Number.isSafeInteger(input.invocationIndex) || input.invocationIndex < 0) {
      throw new WorkflowInvocationStoreError(
        "input_invalid",
        "invocationIndex must be a non-negative safe integer.",
      );
    }
    if (!getRootPacks(rootRunId)) {
      throw new WorkflowInvocationStoreError(
        "root_pack_unknown",
        `Root run ${rootRunId} has no sealed closure and resolution packs.`,
      );
    }
    const target = exactTarget(input.target);
    const packedInputs = exactPack(input.inputs);
    const packedVersion = validateVersionSnapshot(input.versionSnapshot, target);
    const packedResolution = validateResolutionInput(input.resolution);
    const id = workflowInvocationReservationId({
      rootRunId,
      parentRunId,
      parentStepId,
      invocationIndex: input.invocationIndex,
    });
    const digest = reservationDigest({
      id,
      rootRunId,
      parentRunId,
      parentStepId,
      invocationIndex: input.invocationIndex,
      target,
      inputDigest: packedInputs.digest,
      inputJson: packedInputs.json,
      childVersionDigest: packedVersion.digest,
      childVersionJson: packedVersion.json,
      childResolutionDigest: packedResolution.digest,
      childResolutionJson: packedResolution.json,
    });
    const existing = get(id);
    if (existing) {
      if (
        existing.rootRunId !== rootRunId ||
        existing.parentRunId !== parentRunId ||
        existing.parentStepId !== parentStepId ||
        existing.invocationIndex !== input.invocationIndex ||
        canonicalWorkflowJson(existing.target) !== canonicalWorkflowJson(target) ||
        existing.inputDigest !== packedInputs.digest ||
        existing.inputJson !== packedInputs.json ||
        existing.childVersionDigest !== packedVersion.digest ||
        existing.childVersionJson !== packedVersion.json ||
        existing.childResolutionDigest !== packedResolution.digest ||
        existing.childResolutionJson !== packedResolution.json ||
        existing.reservationDigest !== digest
      ) {
        throw new WorkflowInvocationStoreError(
          "reservation_collision",
          `Invocation reservation ${id} already exists with different exact bytes.`,
        );
      }
      return { reservation: existing, created: false };
    }
    const inserted = db
      .prepare(
        `INSERT INTO workflow_invocations
       (id, root_run_id, parent_run_id, parent_step_id, invocation_index,
        target_workflow_id, target_workflow_version, target_workflow_digest,
        input_digest, input_json, child_version_digest, child_version_json,
        child_resolution_digest, child_resolution_json, reservation_digest, status,
        claim_generation, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', 0, ?, ?
       WHERE (SELECT COUNT(*) FROM workflow_invocations WHERE root_run_id = ?) < ?`,
      )
      .run(
        id,
        rootRunId,
        parentRunId,
        parentStepId,
        input.invocationIndex,
        target.workflowId,
        target.version,
        target.digest,
        packedInputs.digest,
        packedInputs.json,
        packedVersion.digest,
        packedVersion.json,
        packedResolution.digest,
        packedResolution.json,
        digest,
        createdAt,
        createdAt,
        rootRunId,
        maxTotalChildRuns,
      );
    if (statementChanges(inserted) !== 1) {
      const raced = get(id);
      if (raced) return reserve(input);
      throw new WorkflowInvocationStoreError(
        "root_child_limit",
        `Root run ${rootRunId} reached its ${maxTotalChildRuns} child-run limit.`,
      );
    }
    return { reservation: get(id)!, created: true };
  };

  const assertClaimedChildStart = (input: {
    id: string;
    claimFence: string;
    claimGeneration: number;
    leaseOwner: string;
    candidate: WorkflowExecutionRunTransactionCandidate;
  }): WorkflowInvocationReservation => {
    const current = requireReservation(input.id);
    const checkedAt = authorityNow();
    if (
      current.status !== "claimed" ||
      current.claimFence !== requireText(input.claimFence, "claimFence") ||
      current.claimGeneration !== input.claimGeneration ||
      current.leaseOwner !== requireText(input.leaseOwner, "leaseOwner") ||
      Date.parse(current.leaseExpiresAt ?? "") <= Date.parse(checkedAt)
    ) {
      throw new WorkflowInvocationStoreError(
        "claim_fence_stale",
        `Claim lease for reservation ${current.id} is stale.`,
      );
    }
    const candidateResolution = canonicalWorkflowJson({
      resolvedExecutions: input.candidate.resolvedExecutions,
      resolvedActions: input.candidate.resolvedActions,
    });
    if (
      input.candidate.runId !== workflowInvocationChildRunId(current.id) ||
      input.candidate.versionSnapshot.workflowId !== current.target.workflowId ||
      input.candidate.versionSnapshot.version !== current.target.version ||
      input.candidate.versionSnapshot.digest !== current.target.digest ||
      canonicalWorkflowJson(input.candidate.versionSnapshot) !== current.childVersionJson ||
      candidateResolution !== current.childResolutionJson ||
      canonicalWorkflowJson(input.candidate.inputs) !== current.inputJson ||
      canonicalWorkflowJson(input.candidate.triggerProvenance) !==
        canonicalWorkflowJson(workflowInvocationChildProvenance(current))
    ) {
      throw new WorkflowInvocationStoreError(
        "child_identity_mismatch",
        `Child start candidate does not exactly match reservation ${current.id}.`,
      );
    }
    return current;
  };

  const claim = (input: {
    id: string;
    leaseOwner: string;
    claimedAt: string;
    leaseExpiresAt: string;
  }):
    | { claimed: true; reservation: WorkflowInvocationReservation }
    | {
        claimed: false;
        reason: "leased" | "unavailable";
        reservation: WorkflowInvocationReservation;
      } => {
    const current = requireReservation(input.id);
    const leaseOwner = requireText(input.leaseOwner, "leaseOwner");
    const claimedAt = requireTimestamp(input.claimedAt, "claimedAt");
    const leaseExpiresAt = requireTimestamp(input.leaseExpiresAt, "leaseExpiresAt");
    const checkedAt = authorityNow();
    if (Date.parse(leaseExpiresAt) <= Date.parse(checkedAt)) {
      throw new WorkflowInvocationStoreError(
        "input_invalid",
        "leaseExpiresAt must be later than the trusted current time.",
      );
    }
    if (
      current.status === "claimed" &&
      Date.parse(current.leaseExpiresAt ?? "") > Date.parse(checkedAt)
    ) {
      return { claimed: false, reason: "leased", reservation: current };
    }
    if (current.status !== "reserved" && current.status !== "claimed") {
      return { claimed: false, reason: "unavailable", reservation: current };
    }
    const claimGeneration = current.claimGeneration + 1;
    const claimFence = requireText(newFence(), "claimFence");
    const updated = db
      .prepare(
        `UPDATE workflow_invocations
         SET status = 'claimed', claim_generation = ?, claim_fence = ?, lease_owner = ?,
             lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND claim_generation = ? AND status IN ('reserved', 'claimed')
           AND (status = 'reserved' OR julianday(lease_expires_at) <= julianday(?))`,
      )
      .run(
        claimGeneration,
        claimFence,
        leaseOwner,
        leaseExpiresAt,
        claimedAt,
        current.id,
        current.claimGeneration,
        checkedAt,
      );
    if (statementChanges(updated) === 1) {
      return { claimed: true, reservation: requireReservation(current.id) };
    }
    const lost = requireReservation(current.id);
    if (
      lost.status === "claimed" &&
      Date.parse(lost.leaseExpiresAt ?? "") > Date.parse(checkedAt)
    ) {
      return { claimed: false, reason: "leased", reservation: lost };
    }
    return { claimed: false, reason: "unavailable", reservation: lost };
  };

  const attachClaimedChild = (input: {
    id: string;
    claimFence: string;
    claimGeneration: number;
    leaseOwner: string;
    attachedAt: string;
  }):
    | { adopted: true; reservation: WorkflowInvocationReservation }
    | {
        adopted: false;
        reason: "duplicate" | "cancelled";
        reservation: WorkflowInvocationReservation;
      } => {
    const current = requireReservation(input.id);
    const claimFence = requireText(input.claimFence, "claimFence");
    const leaseOwner = requireText(input.leaseOwner, "leaseOwner");
    const attachedAt = requireTimestamp(input.attachedAt, "attachedAt");
    const checkedAt = authorityNow();
    if (!Number.isSafeInteger(input.claimGeneration) || input.claimGeneration < 1) {
      throw new WorkflowInvocationStoreError(
        "input_invalid",
        "claimGeneration must be a positive safe integer.",
      );
    }
    if (current.status === "cancelled") {
      return { adopted: false, reason: "cancelled", reservation: current };
    }
    const childRunId = workflowInvocationChildRunId(current.id);
    if (current.childRunId === childRunId) {
      validateStoredChild(current);
      return { adopted: false, reason: "duplicate", reservation: current };
    }
    if (
      current.status !== "claimed" ||
      current.claimFence !== claimFence ||
      current.claimGeneration !== input.claimGeneration ||
      current.leaseOwner !== leaseOwner ||
      Date.parse(current.leaseExpiresAt ?? "") <= Date.parse(checkedAt)
    ) {
      throw new WorkflowInvocationStoreError(
        "claim_fence_stale",
        `Claim lease for reservation ${current.id} is stale.`,
      );
    }
    const child = validateStoredChild(current);
    if (!child) {
      throw new WorkflowInvocationStoreError(
        "child_unknown",
        `Deterministic child run ${childRunId} has not been persisted.`,
      );
    }
    const other = getByChildRunId(child.id);
    if (other && other.id !== current.id) {
      throw new WorkflowInvocationStoreError(
        "child_collision",
        `Child run ${child.id} belongs to reservation ${other.id}.`,
      );
    }
    const updated = db
      .prepare(
        `UPDATE workflow_invocations
         SET status = 'child_attached', child_run_id = ?, lease_owner = NULL,
             lease_expires_at = NULL, updated_at = ?
         WHERE id = ? AND status = 'claimed' AND child_run_id IS NULL
           AND claim_fence = ? AND claim_generation = ? AND lease_owner = ?
           AND julianday(lease_expires_at) > julianday(?)`,
      )
      .run(
        child.id,
        attachedAt,
        current.id,
        claimFence,
        input.claimGeneration,
        leaseOwner,
        checkedAt,
      );
    if (statementChanges(updated) === 1) {
      return { adopted: true, reservation: requireReservation(current.id) };
    }
    const lost = requireReservation(current.id);
    if (lost.childRunId === child.id) {
      validateStoredChild(lost);
      return { adopted: false, reason: "duplicate", reservation: lost };
    }
    if (lost.status === "cancelled") {
      return { adopted: false, reason: "cancelled", reservation: lost };
    }
    throw new WorkflowInvocationStoreError(
      "claim_fence_stale",
      `Claim lease for reservation ${current.id} lost its compare-and-swap race.`,
    );
  };

  const adoptExistingChild = (input: {
    id: string;
    adoptedAt: string;
  }):
    | { adopted: true; reservation: WorkflowInvocationReservation }
    | {
        adopted: false;
        reason: "missing" | "duplicate" | "cancelled";
        reservation: WorkflowInvocationReservation;
      } => {
    const current = requireReservation(input.id);
    const adoptedAt = requireTimestamp(input.adoptedAt, "adoptedAt");
    if (current.status === "cancelled") {
      return { adopted: false, reason: "cancelled", reservation: current };
    }
    const childRunId = workflowInvocationChildRunId(current.id);
    if (current.childRunId === childRunId) {
      validateStoredChild(current);
      return { adopted: false, reason: "duplicate", reservation: current };
    }
    if (current.status !== "claimed") {
      throw new WorkflowInvocationStoreError(
        "reservation_not_claimable",
        `Reservation ${current.id} has no claimed child start to reconcile.`,
      );
    }
    const child = validateStoredChild(current);
    if (!child) {
      return { adopted: false, reason: "missing", reservation: current };
    }
    const other = getByChildRunId(child.id);
    if (other && other.id !== current.id) {
      throw new WorkflowInvocationStoreError(
        "child_collision",
        `Child run ${child.id} belongs to reservation ${other.id}.`,
      );
    }
    const updated = db
      .prepare(
        `UPDATE workflow_invocations
         SET status = 'child_attached', child_run_id = ?, lease_owner = NULL,
             lease_expires_at = NULL, updated_at = ?
         WHERE id = ? AND child_run_id IS NULL AND status = 'claimed'`,
      )
      .run(child.id, adoptedAt, current.id);
    if (statementChanges(updated) === 1) {
      return { adopted: true, reservation: requireReservation(current.id) };
    }
    const lost = requireReservation(current.id);
    if (lost.childRunId === child.id) {
      validateStoredChild(lost);
      return { adopted: false, reason: "duplicate", reservation: lost };
    }
    if (lost.status === "cancelled") {
      return { adopted: false, reason: "cancelled", reservation: lost };
    }
    throw new WorkflowInvocationStoreError(
      "child_collision",
      `Reservation ${current.id} could not adopt deterministic child ${child.id}.`,
    );
  };

  const reconcileStoredChildOutcome = (input: {
    id: string;
    reconciledAt: string;
  }):
    | { applied: true; reservation: WorkflowInvocationReservation }
    | {
        applied: false;
        reason: "pending" | "child_cancelled" | "duplicate" | "cancelled";
        reservation: WorkflowInvocationReservation;
      } => {
    const current = requireReservation(input.id);
    requireTimestamp(input.reconciledAt, "reconciledAt");
    if (current.status === "cancelled") {
      return { applied: false, reason: "cancelled", reservation: current };
    }
    if (!current.childRunId) {
      throw new WorkflowInvocationStoreError(
        "child_unknown",
        `Reservation ${current.id} has no adopted child run.`,
      );
    }
    const child = validateStoredChild(current);
    if (!child || child.id !== current.childRunId) {
      throw new WorkflowInvocationStoreError(
        "child_identity_mismatch",
        `Reservation ${current.id} is not attached to its exact persisted child.`,
      );
    }
    if (child.status === "cancelled") {
      return { applied: false, reason: "child_cancelled", reservation: current };
    }
    if (child.status !== "succeeded" && child.status !== "failed") {
      return { applied: false, reason: "pending", reservation: current };
    }
    if (!child.completedAt) {
      return invalidPersisted(`Terminal child run ${child.id} has no completion timestamp.`);
    }
    const packedResult = exactPack({ status: child.status, outputs: child.outputs });
    if (current.status === "succeeded" || current.status === "failed") {
      if (
        current.resultDigest !== packedResult.digest ||
        current.resultJson !== packedResult.json
      ) {
        throw new WorkflowInvocationStoreError(
          "result_collision",
          `Child run ${child.id} already has a different exact result.`,
        );
      }
      return { applied: false, reason: "duplicate", reservation: current };
    }
    const updated = db
      .prepare(
        `UPDATE workflow_invocations
         SET status = ?, result_digest = ?, result_json = ?, error = NULL,
             completed_at = ?, updated_at = ?
         WHERE id = ? AND child_run_id = ? AND status = 'child_attached'`,
      )
      .run(
        child.status,
        packedResult.digest,
        packedResult.json,
        child.completedAt,
        child.completedAt,
        current.id,
        child.id,
      );
    if (statementChanges(updated) === 1) {
      return { applied: true, reservation: requireReservation(current.id) };
    }
    const lost = requireReservation(current.id);
    if (
      (lost.status === "succeeded" || lost.status === "failed") &&
      lost.resultDigest === packedResult.digest &&
      lost.resultJson === packedResult.json
    ) {
      return { applied: false, reason: "duplicate", reservation: lost };
    }
    if (lost.status === "cancelled") {
      return { applied: false, reason: "cancelled", reservation: lost };
    }
    throw new WorkflowInvocationStoreError(
      "result_collision",
      `Child run ${child.id} result lost its exact-match race.`,
    );
  };

  const cancel = (input: {
    id: string;
    reason: string;
    cancelledAt: string;
  }): { cancelled: boolean; reservation: WorkflowInvocationReservation } => {
    const current = requireReservation(input.id);
    const reason = requireText(input.reason, "reason");
    const cancelledAt = requireTimestamp(input.cancelledAt, "cancelledAt");
    if (
      current.status === "cancelled" ||
      current.status === "succeeded" ||
      current.status === "failed"
    ) {
      return { cancelled: false, reservation: current };
    }
    const updated = db
      .prepare(
        `UPDATE workflow_invocations
         SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL,
             cancellation_reason = ?, cancelled_at = ?, completed_at = ?, updated_at = ?
         WHERE id = ? AND status IN ('reserved', 'claimed', 'child_attached')`,
      )
      .run(reason, cancelledAt, cancelledAt, cancelledAt, current.id);
    const cancelled = requireReservation(current.id);
    return { cancelled: statementChanges(updated) === 1, reservation: cancelled };
  };

  return {
    getRootPacks,
    sealRootPacks,
    get,
    getByChildRunId,
    list,
    reserve,
    claim,
    assertClaimedChildStart,
    attachClaimedChild,
    adoptExistingChild,
    reconcileStoredChildOutcome,
    cancel,
  };
}

export type WorkflowInvocationStore = ReturnType<typeof createWorkflowInvocationStore>;
