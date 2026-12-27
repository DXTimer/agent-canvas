import type { SchemaDatabase } from "./migrations";

export function migrateWorkflowHandlerAuthoring(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_private_handlers (
      workflow_id TEXT PRIMARY KEY REFERENCES workflow_records(id),
      owner_workflow_id TEXT NOT NULL REFERENCES workflow_records(id),
      handler_key TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(owner_workflow_id, handler_key)
    );
    CREATE TABLE IF NOT EXISTS workflow_version_sources (
      workflow_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      source_json TEXT NOT NULL,
      handlers_json TEXT NOT NULL,
      PRIMARY KEY(workflow_id, version),
      FOREIGN KEY(workflow_id, version) REFERENCES workflow_versions(workflow_id, version)
    );
    CREATE TABLE IF NOT EXISTS workflow_handler_library_versions (
      id TEXT NOT NULL,
      version INTEGER NOT NULL,
      digest TEXT NOT NULL,
      title TEXT NOT NULL,
      definition_json TEXT NOT NULL,
      published_by_json TEXT NOT NULL,
      published_at TEXT NOT NULL,
      PRIMARY KEY(id, version)
    );
    CREATE TABLE IF NOT EXISTS workflow_handler_publications (
      idempotency_key TEXT PRIMARY KEY,
      request_json TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workflow_script_checks (
      id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      request_json TEXT NOT NULL,
      status TEXT NOT NULL,
      execution_id TEXT,
      result_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS workflow_script_checks_running ON workflow_script_checks(scope_id,request_digest) WHERE status='running';
  `);
  for (const table of [
    "workflow_private_handlers",
    "workflow_version_sources",
    "workflow_handler_library_versions",
    "workflow_handler_publications",
  ]) {
    for (const operation of ["UPDATE", "DELETE"])
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_immutable_${operation.toLowerCase()} BEFORE ${operation} ON ${table}
      WHEN NOT EXISTS (SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore')
      BEGIN SELECT RAISE(ABORT, 'Workflow authoring history is immutable'); END;`);
  }
}

export function fenceWorkflowScriptCheckReceipts(db: SchemaDatabase) {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS workflow_script_checks_identity_immutable BEFORE UPDATE ON workflow_script_checks
      WHEN NOT EXISTS (SELECT 1 FROM workflow_restore_markers WHERE id='portable-clean-restore') AND
        (OLD.status <> 'running' OR NEW.id IS NOT OLD.id OR NEW.scope_id IS NOT OLD.scope_id OR NEW.request_digest IS NOT OLD.request_digest OR NEW.request_json IS NOT OLD.request_json OR NEW.execution_id IS NOT OLD.execution_id OR NEW.created_at IS NOT OLD.created_at)
      BEGIN SELECT RAISE(ABORT, 'Check identities and completed receipts are immutable; retry creates a new receipt'); END;
    CREATE TRIGGER IF NOT EXISTS workflow_script_checks_history_immutable BEFORE DELETE ON workflow_script_checks
      WHEN NOT EXISTS (SELECT 1 FROM workflow_restore_markers WHERE id='portable-clean-restore')
      BEGIN SELECT RAISE(ABORT, 'Check history is immutable'); END;
  `);
}
