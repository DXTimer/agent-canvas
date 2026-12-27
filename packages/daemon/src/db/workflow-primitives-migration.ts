import type { SchemaDatabase } from "./migrations";

/** Additive storage only. Installing these tables does not admit v5 execution. */
export function migrateWorkflowPrimitives(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_primitive_deployments (
      workflow_id TEXT NOT NULL, version INTEGER NOT NULL, snapshot_json TEXT NOT NULL,
      execution_json TEXT NOT NULL, inputs_json TEXT NOT NULL, owner_id TEXT,
      enabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
      PRIMARY KEY(workflow_id, version)
    );
    CREATE TABLE IF NOT EXISTS workflow_primitive_definitions (
      workflow_id TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL,
      declarations_json TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(workflow_id, version)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS workflow_primitive_active_definition ON workflow_primitive_definitions(workflow_id) WHERE active = 1;
    CREATE TABLE IF NOT EXISTS workflow_state_namespaces (
      workflow_id TEXT NOT NULL, scope TEXT NOT NULL, namespace TEXT NOT NULL,
      schema_json TEXT NOT NULL, PRIMARY KEY(workflow_id, scope, namespace)
    );
    CREATE TABLE IF NOT EXISTS workflow_state_records (
      workflow_id TEXT NOT NULL, scope TEXT NOT NULL, run_id TEXT NOT NULL,
      namespace TEXT NOT NULL, entity_key TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0),
      value_json TEXT NOT NULL, digest TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(workflow_id, scope, run_id, namespace, entity_key)
    );
    CREATE TABLE IF NOT EXISTS workflow_state_history (
      workflow_id TEXT NOT NULL, scope TEXT NOT NULL, run_id TEXT NOT NULL,
      namespace TEXT NOT NULL, entity_key TEXT NOT NULL, revision INTEGER NOT NULL,
      record_json TEXT NOT NULL,
      PRIMARY KEY(workflow_id, scope, run_id, namespace, entity_key, revision)
    );
    CREATE TABLE IF NOT EXISTS workflow_state_commits (
      workflow_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_digest TEXT NOT NULL,
      result_json TEXT NOT NULL, PRIMARY KEY(workflow_id, idempotency_key)
    );
    CREATE TABLE IF NOT EXISTS workflow_primitive_instances (
      run_id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, workflow_version INTEGER NOT NULL,
      entity_key TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('planning','executing','paused','succeeded','closed')),
      processed_sequence INTEGER NOT NULL DEFAULT 0, handler_fence TEXT, handler_lease_until TEXT,
      handler_through_sequence INTEGER, snapshot_json TEXT, diagnostic TEXT, created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS workflow_primitive_active_key ON workflow_primitive_instances(workflow_id, entity_key) WHERE phase NOT IN ('succeeded','closed');
    CREATE TABLE IF NOT EXISTS workflow_primitive_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id TEXT NOT NULL, entity_key TEXT NOT NULL,
      event_id TEXT NOT NULL, event_type TEXT NOT NULL, payload_json TEXT NOT NULL, digest TEXT NOT NULL,
      run_id TEXT, accepted_at TEXT NOT NULL, consumed_at TEXT, diagnostic TEXT, ingress_id TEXT UNIQUE,
      UNIQUE(workflow_id, entity_key, event_id)
    );
    CREATE INDEX IF NOT EXISTS workflow_primitive_events_inbox ON workflow_primitive_events(run_id, consumed_at, sequence);
    CREATE TABLE IF NOT EXISTS workflow_primitive_artifacts (
      run_id TEXT NOT NULL, name TEXT NOT NULL, revision INTEGER NOT NULL, record_json TEXT NOT NULL,
      PRIMARY KEY(run_id, name, revision)
    );
    CREATE TABLE IF NOT EXISTS workflow_primitive_approvals (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('refreshing','open','approved','cancelled')),
      record_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workflow_primitive_approval_history (
      approval_id TEXT NOT NULL, revision INTEGER NOT NULL, record_json TEXT NOT NULL,
      PRIMARY KEY(approval_id, revision)
    );
    CREATE TABLE IF NOT EXISTS workflow_primitive_schedules (
      workflow_id TEXT NOT NULL, id TEXT NOT NULL, definition_json TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL,
      fence TEXT, lease_until TEXT, attempt INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(workflow_id, id)
    );
    CREATE TABLE IF NOT EXISTS workflow_primitive_schedule_attempts (
      workflow_id TEXT NOT NULL, schedule_id TEXT NOT NULL, attempt INTEGER NOT NULL,
      fence TEXT NOT NULL, status TEXT NOT NULL, result_json TEXT, started_at TEXT NOT NULL,
      PRIMARY KEY(workflow_id, schedule_id, attempt)
    );
    CREATE TABLE IF NOT EXISTS workflow_script_assets (
      id TEXT NOT NULL, digest TEXT NOT NULL, blob_digest TEXT NOT NULL, media_type TEXT NOT NULL,
      created_at TEXT NOT NULL, PRIMARY KEY(id, digest)
    );
    CREATE TABLE IF NOT EXISTS workflow_script_environments (
      id TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL, definition_json TEXT NOT NULL,
      PRIMARY KEY(id, version)
    );
    CREATE TABLE IF NOT EXISTS workflow_script_executions (
      id TEXT PRIMARY KEY, run_id TEXT, step_id TEXT, attempt_fence TEXT NOT NULL,
      script_digest TEXT NOT NULL, environment_digest TEXT NOT NULL, request_digest TEXT NOT NULL, state TEXT NOT NULL,
      process_identity_json TEXT, result_json TEXT, started_at TEXT NOT NULL, completed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS workflow_primitive_audit (
      id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, run_id TEXT,
      action TEXT NOT NULL, actor_json TEXT NOT NULL, details_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workflow_script_log_chunks (
      execution_id TEXT NOT NULL, stream TEXT NOT NULL CHECK(stream IN ('stdout','stderr')),
      ordinal INTEGER NOT NULL, blob_digest TEXT NOT NULL, size_bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL, PRIMARY KEY(execution_id,stream,ordinal)
    );
    CREATE TABLE IF NOT EXISTS workflow_primitive_handler_attempts (
      run_id TEXT NOT NULL, fence TEXT NOT NULL, through_sequence INTEGER NOT NULL,
      status TEXT NOT NULL, execution_ids_json TEXT NOT NULL DEFAULT '[]',
      result_json TEXT, started_at TEXT NOT NULL, completed_at TEXT,
      PRIMARY KEY(run_id, fence)
    );
  `);
  for (const table of [
    "workflow_state_history",
    "workflow_state_commits",
    "workflow_primitive_artifacts",
    "workflow_primitive_approval_history",
    "workflow_primitive_audit",
    "workflow_script_log_chunks",
  ]) {
    for (const operation of ["UPDATE", "DELETE"]) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_immutable_${operation.toLowerCase()} BEFORE ${operation} ON ${table}
        WHEN NOT EXISTS (SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore')
        BEGIN SELECT RAISE(ABORT, 'Workflow primitive journal is immutable'); END;`);
    }
  }
}
