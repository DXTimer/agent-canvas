import type { SchemaDatabase } from "./migrations";

export function migrateAutomations(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS automations (
      id TEXT PRIMARY KEY, host_id TEXT NOT NULL, status TEXT NOT NULL,
      next_run_at TEXT, definition_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS automations_due ON automations(status, next_run_at);
    CREATE TABLE IF NOT EXISTS automation_runs (
      id TEXT PRIMARY KEY, automation_id TEXT NOT NULL REFERENCES automations(id),
      revision INTEGER NOT NULL, due_at TEXT NOT NULL, source TEXT NOT NULL,
      state TEXT NOT NULL, session_id TEXT, run_json TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS automation_occurrence
      ON automation_runs(automation_id, revision, due_at) WHERE source = 'schedule';
    CREATE INDEX IF NOT EXISTS automation_run_history ON automation_runs(automation_id, due_at DESC);
    CREATE INDEX IF NOT EXISTS automation_run_session ON automation_runs(session_id);
    CREATE INDEX IF NOT EXISTS automation_run_state ON automation_runs(state);
  `);
}
