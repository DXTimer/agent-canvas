import type {
  SessionContinuityMode,
  SessionRelocationOperation,
  SessionRelocationPhase,
} from "@agent-canvas/shared";
import { assertSessionRelocationTransition } from "./relocation-state-machine";

type StatementResult = { changes?: number };
type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): StatementResult | unknown;
};

export type SessionRelocationDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
};

export type StoredSessionRelocation = SessionRelocationOperation & {
  requestHash: string;
};

function jsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function fromRow(row: Record<string, unknown>): StoredSessionRelocation {
  return {
    id: String(row.id),
    idempotencyKey: String(row.idempotency_key),
    requestHash: String(row.request_hash),
    sessionId: String(row.session_id),
    sourceHostId: String(row.source_host_id),
    targetHostId: String(row.target_host_id),
    targetWorkspacePath: row.target_workspace_path ? String(row.target_workspace_path) : undefined,
    basePlacementEpoch: Number(row.base_placement_epoch),
    targetPlacementEpoch: Number(row.target_placement_epoch),
    phase: String(row.phase) as SessionRelocationPhase,
    message: String(row.message),
    attempt: Number(row.attempt),
    continuityMode: row.continuity_mode
      ? (String(row.continuity_mode) as SessionContinuityMode)
      : undefined,
    targetAdapterSessionId: row.target_adapter_session_id
      ? String(row.target_adapter_session_id)
      : undefined,
    quiesceRef: row.quiesce_ref ? String(row.quiesce_ref) : undefined,
    checkpointRef: row.checkpoint_ref ? String(row.checkpoint_ref) : undefined,
    workspaceTransferRef: row.workspace_transfer_ref
      ? String(row.workspace_transfer_ref)
      : undefined,
    importRef: row.import_ref ? String(row.import_ref) : undefined,
    validationRef: row.validation_ref ? String(row.validation_ref) : undefined,
    providerMetadata: jsonRecord(row.provider_metadata_json),
    error: row.error ? String(row.error) : undefined,
    rollbackError: row.rollback_error ? String(row.rollback_error) : undefined,
    failurePhase: row.failure_phase
      ? (String(row.failure_phase) as StoredSessionRelocation["failurePhase"])
      : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    committedAt: row.committed_at ? String(row.committed_at) : undefined,
    completedAt: row.completed_at ? String(row.completed_at) : undefined,
    rolledBackAt: row.rolled_back_at ? String(row.rolled_back_at) : undefined,
  };
}

export function getSessionRelocation(
  db: SessionRelocationDatabase,
  id: string,
): StoredSessionRelocation | undefined {
  const row = db
    .prepare("SELECT * FROM session_relocation_operations WHERE id = ? LIMIT 1")
    .get(id) as Record<string, unknown> | undefined;
  return row ? fromRow(row) : undefined;
}

export function getSessionRelocationByIdempotencyKey(
  db: SessionRelocationDatabase,
  key: string,
): StoredSessionRelocation | undefined {
  const row = db
    .prepare("SELECT * FROM session_relocation_operations WHERE idempotency_key = ? LIMIT 1")
    .get(key) as Record<string, unknown> | undefined;
  return row ? fromRow(row) : undefined;
}

export function getActiveSessionRelocation(
  db: SessionRelocationDatabase,
  sessionId: string,
): StoredSessionRelocation | undefined {
  const row = db
    .prepare(
      `SELECT * FROM session_relocation_operations
       WHERE session_id = ? AND phase NOT IN ('completed', 'failed')
       ORDER BY created_at ASC, id ASC LIMIT 1`,
    )
    .get(sessionId) as Record<string, unknown> | undefined;
  return row ? fromRow(row) : undefined;
}

export function listSessionRelocations(db: SessionRelocationDatabase): StoredSessionRelocation[] {
  return db
    .prepare("SELECT * FROM session_relocation_operations ORDER BY created_at DESC, id DESC")
    .all()
    .map((row) => fromRow(row as Record<string, unknown>));
}

export function insertSessionRelocation(
  db: SessionRelocationDatabase,
  operation: StoredSessionRelocation,
) {
  db.prepare(
    `INSERT INTO session_relocation_operations (
       id, idempotency_key, request_hash, session_id, source_host_id, target_host_id,
       target_workspace_path,
       base_placement_epoch, target_placement_epoch, phase, message, attempt,
       continuity_mode, target_adapter_session_id, quiesce_ref, checkpoint_ref,
       workspace_transfer_ref, import_ref, validation_ref, provider_metadata_json,
       error, rollback_error, failure_phase, created_at, updated_at, committed_at,
       completed_at, rolled_back_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    operation.id,
    operation.idempotencyKey,
    operation.requestHash,
    operation.sessionId,
    operation.sourceHostId,
    operation.targetHostId,
    operation.targetWorkspacePath ?? null,
    operation.basePlacementEpoch,
    operation.targetPlacementEpoch,
    operation.phase,
    operation.message,
    operation.attempt,
    operation.continuityMode ?? null,
    operation.targetAdapterSessionId ?? null,
    operation.quiesceRef ?? null,
    operation.checkpointRef ?? null,
    operation.workspaceTransferRef ?? null,
    operation.importRef ?? null,
    operation.validationRef ?? null,
    operation.providerMetadata ? JSON.stringify(operation.providerMetadata) : null,
    operation.error ?? null,
    operation.rollbackError ?? null,
    operation.failurePhase ?? null,
    operation.createdAt,
    operation.updatedAt,
    operation.committedAt ?? null,
    operation.completedAt ?? null,
    operation.rolledBackAt ?? null,
  );
}

export type SessionRelocationTransition = {
  phase: SessionRelocationPhase;
  message: string;
  attempt?: number;
  continuityMode?: SessionContinuityMode | null;
  targetAdapterSessionId?: string | null;
  quiesceRef?: string | null;
  checkpointRef?: string | null;
  workspaceTransferRef?: string | null;
  importRef?: string | null;
  validationRef?: string | null;
  providerMetadata?: Record<string, unknown> | null;
  error?: string | null;
  rollbackError?: string | null;
  failurePhase?: StoredSessionRelocation["failurePhase"] | null;
  updatedAt: string;
  committedAt?: string | null;
  completedAt?: string | null;
  rolledBackAt?: string | null;
};

export function transitionSessionRelocation(
  db: SessionRelocationDatabase,
  id: string,
  expectedPhase: SessionRelocationPhase,
  update: SessionRelocationTransition,
) {
  assertSessionRelocationTransition(expectedPhase, update.phase);
  const current = getSessionRelocation(db, id);
  if (!current || current.phase !== expectedPhase) {
    throw new Error(`Session relocation ${id} is no longer in ${expectedPhase}.`);
  }
  const result = db
    .prepare(
      `UPDATE session_relocation_operations SET
       phase = ?, message = ?, attempt = ?, continuity_mode = ?,
       target_adapter_session_id = ?, quiesce_ref = ?, checkpoint_ref = ?,
       workspace_transfer_ref = ?, import_ref = ?, validation_ref = ?,
       provider_metadata_json = ?, error = ?, rollback_error = ?, failure_phase = ?,
       updated_at = ?, committed_at = ?, completed_at = ?, rolled_back_at = ?
     WHERE id = ? AND phase = ?`,
    )
    .run(
      update.phase,
      update.message,
      update.attempt ?? current.attempt,
      update.continuityMode === undefined
        ? (current.continuityMode ?? null)
        : update.continuityMode,
      update.targetAdapterSessionId === undefined
        ? (current.targetAdapterSessionId ?? null)
        : update.targetAdapterSessionId,
      update.quiesceRef === undefined ? (current.quiesceRef ?? null) : update.quiesceRef,
      update.checkpointRef === undefined ? (current.checkpointRef ?? null) : update.checkpointRef,
      update.workspaceTransferRef === undefined
        ? (current.workspaceTransferRef ?? null)
        : update.workspaceTransferRef,
      update.importRef === undefined ? (current.importRef ?? null) : update.importRef,
      update.validationRef === undefined ? (current.validationRef ?? null) : update.validationRef,
      update.providerMetadata === undefined
        ? current.providerMetadata
          ? JSON.stringify(current.providerMetadata)
          : null
        : update.providerMetadata
          ? JSON.stringify(update.providerMetadata)
          : null,
      update.error === undefined ? (current.error ?? null) : update.error,
      update.rollbackError === undefined ? (current.rollbackError ?? null) : update.rollbackError,
      update.failurePhase === undefined ? (current.failurePhase ?? null) : update.failurePhase,
      update.updatedAt,
      update.committedAt === undefined ? (current.committedAt ?? null) : update.committedAt,
      update.completedAt === undefined ? (current.completedAt ?? null) : update.completedAt,
      update.rolledBackAt === undefined ? (current.rolledBackAt ?? null) : update.rolledBackAt,
      id,
      expectedPhase,
    ) as StatementResult;
  if (Number(result?.changes ?? 0) !== 1) {
    throw new Error(`Session relocation ${id} changed concurrently.`);
  }
  return getSessionRelocation(db, id)!;
}

/**
 * The sole ownership mutation. Placement and the `committing` fence are stored
 * in one SQLite transaction and guarded by the source owner/base epoch.
 */
export function commitSessionRelocationPlacement(
  db: SessionRelocationDatabase,
  id: string,
  timestamp: string,
  validationRef?: string,
  provider?: {
    continuityMode?: SessionContinuityMode | null;
    providerMetadata?: Record<string, unknown> | null;
  },
) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const operation = getSessionRelocation(db, id);
    if (!operation || operation.phase !== "validating") {
      throw new Error(`Session relocation ${id} is no longer ready to commit.`);
    }
    const result = db
      .prepare(
        `UPDATE sessions
       SET host_id = ?, placement_owner_host_id = ?, placement_epoch = ?, updated_at = ?
       WHERE id = ?
         AND COALESCE(placement_owner_host_id, host_id) = ?
         AND placement_epoch = ?`,
      )
      .run(
        operation.targetHostId,
        operation.targetHostId,
        operation.targetPlacementEpoch,
        timestamp,
        operation.sessionId,
        operation.sourceHostId,
        operation.basePlacementEpoch,
      ) as StatementResult;
    if (Number(result?.changes ?? 0) !== 1) {
      throw new Error("Session placement changed after relocation preflight.");
    }
    const committed = transitionSessionRelocation(db, id, "validating", {
      phase: "committing",
      message: "Placement committed; finalizing relocation.",
      updatedAt: timestamp,
      committedAt: timestamp,
      validationRef: validationRef ?? operation.validationRef ?? null,
      continuityMode: provider?.continuityMode ?? operation.continuityMode ?? null,
      providerMetadata: provider?.providerMetadata ?? operation.providerMetadata ?? null,
    });
    db.exec("COMMIT");
    return committed;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function recordSessionRelocationCommitError(
  db: SessionRelocationDatabase,
  id: string,
  message: string,
  error: string,
  timestamp: string,
) {
  const result = db
    .prepare(
      `UPDATE session_relocation_operations
     SET message = ?, error = ?, updated_at = ?
     WHERE id = ? AND phase = 'committing'`,
    )
    .run(message, error, timestamp, id) as StatementResult;
  if (Number(result?.changes ?? 0) !== 1) {
    throw new Error(`Session relocation ${id} is no longer committing.`);
  }
  return getSessionRelocation(db, id)!;
}

/**
 * Finish a committed relocation and, for replay continuity, replace the old
 * source-native resume identity with the target-native identity atomically.
 * The placement fence prevents a stale activation retry from mutating a newer
 * owner epoch.
 */
export function completeSessionRelocation(
  db: SessionRelocationDatabase,
  id: string,
  timestamp: string,
  targetAdapterSessionId?: string,
) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const operation = getSessionRelocation(db, id);
    if (!operation || operation.phase !== "committing") {
      throw new Error(`Session relocation ${id} is no longer committing.`);
    }
    if (targetAdapterSessionId) {
      const result = db
        .prepare(
          `UPDATE sessions
           SET adapter_session_id = ?, updated_at = ?
           WHERE id = ?
             AND COALESCE(placement_owner_host_id, host_id) = ?
             AND placement_epoch = ?`,
        )
        .run(
          targetAdapterSessionId,
          timestamp,
          operation.sessionId,
          operation.targetHostId,
          operation.targetPlacementEpoch,
        ) as StatementResult;
      if (Number(result?.changes ?? 0) !== 1) {
        throw new Error("Committed session placement changed before target activation completed.");
      }
      db.prepare(
        `UPDATE provider_session_bindings
         SET adapter_session_id = ?, resume_cursor = ?
         WHERE session_id = ?`,
      ).run(targetAdapterSessionId, targetAdapterSessionId, operation.sessionId);
    }
    const completed = transitionSessionRelocation(db, id, "committing", {
      phase: "completed",
      message: "Session relocation completed.",
      error: null,
      updatedAt: timestamp,
      completedAt: timestamp,
      targetAdapterSessionId: targetAdapterSessionId ?? operation.targetAdapterSessionId ?? null,
    });
    db.exec("COMMIT");
    return completed;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
