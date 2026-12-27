type Statement = {
  all(...params: unknown[]): unknown[];
};

export type WorkflowRecoveryMigrationDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
};

function ensureColumn(
  db: WorkflowRecoveryMigrationDatabase,
  table: string,
  column: string,
  definition: string,
) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((candidate) => candidate.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/**
 * Reserved, unregistered migration 0058 body for source-owned workflow recovery.
 * The integration owner registers it after the active 0055-0057 queue.
 */
export function migrateWorkflowRecovery0058(db: WorkflowRecoveryMigrationDatabase) {
  ensureColumn(db, "workflow_execution_attempts", "failure_json", "TEXT");
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_execution_recovery_events (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      request_digest TEXT NOT NULL,
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      attempt INTEGER NOT NULL CHECK (attempt > 0),
      effect_id TEXT NOT NULL,
      expected_attempt_fence TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('retry', 'reconcile', 'fail')),
      outcome TEXT NOT NULL CHECK (outcome IN (
        'retry_enqueued', 'still_unknown', 'confirmed_not_started',
        'confirmed_failed', 'confirmed_succeeded', 'failed_by_human'
      )),
      actor_json TEXT NOT NULL,
      reason TEXT NOT NULL,
      receipt_json TEXT,
      receipt_digest TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES workflow_execution_runs(id),
      FOREIGN KEY (attempt_id) REFERENCES workflow_execution_attempts(id)
    );

    CREATE INDEX IF NOT EXISTS idx_workflow_execution_recovery_events_attempt
      ON workflow_execution_recovery_events (run_id, step_id, attempt, created_at);

    CREATE TRIGGER IF NOT EXISTS workflow_execution_terminal_attempts_immutable
      BEFORE UPDATE ON workflow_execution_attempts
      WHEN OLD.status IN ('succeeded', 'failed', 'unknown_completion', 'cancelled')
        AND NOT EXISTS (
          SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
        )
    BEGIN
      SELECT RAISE(ABORT, 'terminal workflow execution attempts are immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_execution_terminal_runs_immutable
      BEFORE UPDATE ON workflow_execution_runs
      WHEN OLD.status IN ('succeeded', 'failed', 'cancelled')
        AND NOT EXISTS (
          SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
        )
    BEGIN
      SELECT RAISE(ABORT, 'terminal workflow execution runs are immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_execution_recovery_events_immutable
      BEFORE UPDATE ON workflow_execution_recovery_events
    BEGIN
      SELECT RAISE(ABORT, 'workflow execution recovery events are immutable');
    END;

    CREATE TRIGGER IF NOT EXISTS workflow_execution_recovery_events_permanent
      BEFORE DELETE ON workflow_execution_recovery_events
      WHEN NOT EXISTS (
        SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
      )
    BEGIN
      SELECT RAISE(ABORT, 'workflow execution recovery events are permanent outside restore');
    END;
  `);
}
