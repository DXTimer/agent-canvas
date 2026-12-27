import type { SchemaDatabase } from "./migrations";

export function migrateRootFollowUps(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS root_follow_ups (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id TEXT NOT NULL UNIQUE REFERENCES root_requests(id),
      host_id TEXT NOT NULL,
      submission_id TEXT NOT NULL,
      task_id TEXT NOT NULL REFERENCES supervision_initiatives(id),
      worker_session_id TEXT NOT NULL,
      title TEXT NOT NULL,
      instruction TEXT NOT NULL,
      input_json TEXT NOT NULL,
      ordered_at TEXT,
      conductor_turn_id TEXT,
      state TEXT NOT NULL DEFAULT 'accepted',
      message TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(host_id, submission_id)
    );
    CREATE INDEX IF NOT EXISTS root_follow_ups_task ON root_follow_ups(task_id, sequence);
    CREATE TRIGGER IF NOT EXISTS root_follow_up_revision_insert AFTER INSERT ON root_follow_ups BEGIN
      UPDATE root_requests SET revision = revision WHERE id = NEW.request_id;
    END;
    CREATE TRIGGER IF NOT EXISTS root_follow_up_revision_update AFTER UPDATE ON root_follow_ups BEGIN
      UPDATE root_requests SET revision = revision WHERE id = NEW.request_id;
    END;
  `);
}
