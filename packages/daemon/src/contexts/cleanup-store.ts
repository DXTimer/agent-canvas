import type { WorkspaceCleanupOperation, WorkspaceCleanupPhase } from "@agent-canvas/shared";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type WorkspaceCleanupDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
};

export type StoredWorkspaceCleanup = WorkspaceCleanupOperation & {
  cancelRequested: boolean;
};

function fromRow(row: Record<string, unknown>): StoredWorkspaceCleanup {
  return {
    id: String(row.id),
    idempotencyKey: String(row.idempotency_key),
    contextId: String(row.context_id),
    hostId: String(row.host_id),
    repositoryKey: String(row.repository_key),
    path: String(row.path),
    phase: String(row.phase) as WorkspaceCleanupPhase,
    message: String(row.message),
    removed: row.removed === null || row.removed === undefined ? undefined : Boolean(row.removed),
    hooks: row.hooks_json ? (JSON.parse(String(row.hooks_json)) as string[]) : undefined,
    error: row.error ? String(row.error) : undefined,
    ownerSessionId: row.owner_session_id ? String(row.owner_session_id) : undefined,
    cleanupIntent: row.cleanup_intent
      ? (String(row.cleanup_intent) as WorkspaceCleanupOperation["cleanupIntent"])
      : undefined,
    cleanupIntentId: row.cleanup_intent_id ? String(row.cleanup_intent_id) : undefined,
    discardChanges: Boolean(row.discard_changes),
    attempt: Number(row.attempt),
    cancelRequested: Boolean(row.cancel_requested),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: row.completed_at ? String(row.completed_at) : undefined,
    nextAttemptAt: row.next_attempt_at ? String(row.next_attempt_at) : undefined,
    supersedesOperationId: row.supersedes_operation_id
      ? String(row.supersedes_operation_id)
      : undefined,
    supersededByOperationId: row.superseded_by_operation_id
      ? String(row.superseded_by_operation_id)
      : undefined,
    lineageProjectedAt: row.lineage_projected_at ? String(row.lineage_projected_at) : undefined,
  };
}

export function listWorkspaceCleanups(db: WorkspaceCleanupDatabase): StoredWorkspaceCleanup[] {
  return db
    .prepare("SELECT * FROM workspace_cleanup_operations ORDER BY created_at ASC, id ASC")
    .all()
    .map((row) => fromRow(row as Record<string, unknown>));
}

export function getWorkspaceCleanup(
  db: WorkspaceCleanupDatabase,
  id: string,
): StoredWorkspaceCleanup | undefined {
  const row = db
    .prepare("SELECT * FROM workspace_cleanup_operations WHERE id = ? LIMIT 1")
    .get(id) as Record<string, unknown> | undefined;
  return row ? fromRow(row) : undefined;
}

export function getWorkspaceCleanupByIdempotencyKey(
  db: WorkspaceCleanupDatabase,
  key: string,
): StoredWorkspaceCleanup | undefined {
  const row = db
    .prepare("SELECT * FROM workspace_cleanup_operations WHERE idempotency_key = ? LIMIT 1")
    .get(key) as Record<string, unknown> | undefined;
  return row ? fromRow(row) : undefined;
}

export function getActiveWorkspaceCleanupForContext(
  db: WorkspaceCleanupDatabase,
  contextId: string,
): StoredWorkspaceCleanup | undefined {
  const row = db
    .prepare(
      `SELECT * FROM workspace_cleanup_operations
       WHERE context_id = ? AND phase NOT IN ('cleaned', 'failed', 'canceled')
       ORDER BY created_at ASC LIMIT 1`,
    )
    .get(contextId) as Record<string, unknown> | undefined;
  return row ? fromRow(row) : undefined;
}

export function insertWorkspaceCleanup(
  db: WorkspaceCleanupDatabase,
  operation: StoredWorkspaceCleanup,
) {
  db.prepare(
    `INSERT INTO workspace_cleanup_operations (
       id, idempotency_key, context_id, host_id, repository_key, path,
       phase, message, removed, hooks_json, error, owner_session_id, cleanup_intent,
       cleanup_intent_id, discard_changes, attempt, cancel_requested, created_at, updated_at, completed_at,
       next_attempt_at, supersedes_operation_id, superseded_by_operation_id,
       lineage_projected_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    operation.id,
    operation.idempotencyKey,
    operation.contextId,
    operation.hostId,
    operation.repositoryKey,
    operation.path,
    operation.phase,
    operation.message,
    operation.removed === undefined ? null : operation.removed ? 1 : 0,
    operation.hooks ? JSON.stringify(operation.hooks) : null,
    operation.error ?? null,
    operation.ownerSessionId ?? null,
    operation.cleanupIntent ?? null,
    operation.cleanupIntentId ?? null,
    operation.discardChanges ? 1 : 0,
    operation.attempt,
    operation.cancelRequested ? 1 : 0,
    operation.createdAt,
    operation.updatedAt,
    operation.completedAt ?? null,
    operation.nextAttemptAt ?? null,
    operation.supersedesOperationId ?? null,
    operation.supersededByOperationId ?? null,
    operation.lineageProjectedAt ?? null,
  );
}

export function updateWorkspaceCleanup(
  db: WorkspaceCleanupDatabase,
  id: string,
  update: {
    phase?: WorkspaceCleanupPhase;
    message?: string;
    removed?: boolean | null;
    hooks?: string[] | null;
    error?: string | null;
    attempt?: number;
    cancelRequested?: boolean;
    updatedAt: string;
    completedAt?: string | null;
    nextAttemptAt?: string | null;
    supersededByOperationId?: string | null;
    lineageProjectedAt?: string | null;
  },
) {
  const current = getWorkspaceCleanup(db, id);
  if (!current) return undefined;
  db.prepare(
    `UPDATE workspace_cleanup_operations SET
       phase = ?, message = ?, removed = ?, hooks_json = ?, error = ?, attempt = ?,
       cancel_requested = ?, updated_at = ?, completed_at = ?, next_attempt_at = ?,
       superseded_by_operation_id = ?, lineage_projected_at = ?
     WHERE id = ?`,
  ).run(
    update.phase ?? current.phase,
    update.message ?? current.message,
    update.removed === undefined
      ? current.removed === undefined
        ? null
        : current.removed
          ? 1
          : 0
      : update.removed === null
        ? null
        : update.removed
          ? 1
          : 0,
    update.hooks === undefined
      ? current.hooks
        ? JSON.stringify(current.hooks)
        : null
      : update.hooks === null
        ? null
        : JSON.stringify(update.hooks),
    update.error === undefined ? (current.error ?? null) : update.error,
    update.attempt ?? current.attempt,
    update.cancelRequested === undefined
      ? current.cancelRequested
        ? 1
        : 0
      : update.cancelRequested
        ? 1
        : 0,
    update.updatedAt,
    update.completedAt === undefined ? (current.completedAt ?? null) : update.completedAt,
    update.nextAttemptAt === undefined ? (current.nextAttemptAt ?? null) : update.nextAttemptAt,
    update.supersededByOperationId === undefined
      ? (current.supersededByOperationId ?? null)
      : update.supersededByOperationId,
    update.lineageProjectedAt === undefined
      ? (current.lineageProjectedAt ?? null)
      : update.lineageProjectedAt,
    id,
  );
  return getWorkspaceCleanup(db, id);
}

export function supersedeQueuedWorkspaceCleanup(
  db: WorkspaceCleanupDatabase,
  existingId: string,
  replacement: StoredWorkspaceCleanup,
  timestamp: string,
) {
  db.exec("BEGIN IMMEDIATE");
  try {
    insertWorkspaceCleanup(db, replacement);
    const current = getWorkspaceCleanup(db, existingId);
    if (!current || current.phase !== "queued") {
      throw new Error("Only a queued workspace cleanup can be superseded.");
    }
    updateWorkspaceCleanup(db, existingId, {
      phase: "canceled",
      message: "Workspace cleanup was superseded by stronger confirmation.",
      error: null,
      cancelRequested: false,
      completedAt: timestamp,
      nextAttemptAt: null,
      supersededByOperationId: replacement.id,
      updatedAt: timestamp,
    });
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function recoverInterruptedWorkspaceCleanups(
  db: WorkspaceCleanupDatabase,
  timestamp: string,
) {
  db.prepare(
    `UPDATE workspace_cleanup_operations
     SET phase = 'queued', message = 'Recovered cleanup after daemon restart.',
         updated_at = ?, cancel_requested = 0
     WHERE phase IN ('inspecting', 'removing', 'finalizing')`,
  ).run(timestamp);
  db.prepare(
    `UPDATE workspace_cleanup_operations
     SET phase = 'canceled', message = 'Cancellation recovered after daemon restart.',
         updated_at = ?, completed_at = ?, cancel_requested = 0
     WHERE phase = 'canceling'`,
  ).run(timestamp, timestamp);
}
