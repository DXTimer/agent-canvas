import type { SchemaDatabase } from "./migrations";

export function migrateApprovalLifecycle(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_approvals (
      approval_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      record_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_approvals_session ON session_approvals(session_id);
    CREATE TABLE IF NOT EXISTS session_approval_actions (
      approval_id TEXT NOT NULL,
      action_id TEXT NOT NULL,
      request_json TEXT NOT NULL,
      PRIMARY KEY (approval_id, action_id)
    );
  `);
}
