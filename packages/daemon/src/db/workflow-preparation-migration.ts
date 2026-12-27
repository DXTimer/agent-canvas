import type { SchemaDatabase } from "./migrations";

export function migrateWorkflowPreparation(db: SchemaDatabase) {
  db.exec(`CREATE TABLE IF NOT EXISTS workflow_trigger_preparations (
    workflow_id TEXT NOT NULL,
    trigger_id TEXT NOT NULL,
    setup_digest TEXT NOT NULL,
    source_id TEXT NOT NULL,
    source_revision INTEGER NOT NULL,
    checked_at TEXT NOT NULL,
    PRIMARY KEY(workflow_id, trigger_id)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS workflow_trigger_activations (
    release_id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    expected_etag TEXT NOT NULL,
    admission_fence INTEGER NOT NULL,
    response_json TEXT
  )`);
}
