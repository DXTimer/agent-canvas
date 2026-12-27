import type { SchemaDatabase } from "./migrations";

export function migrateRootClarification(db: SchemaDatabase) {
  db.exec(`CREATE TABLE IF NOT EXISTS root_clarifications (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL REFERENCES root_requests(id),
    question TEXT NOT NULL,
    reason TEXT NOT NULL,
    answer TEXT,
    created_at TEXT NOT NULL,
    answered_at TEXT
  );
  CREATE INDEX IF NOT EXISTS root_clarifications_request ON root_clarifications(request_id, sequence);`);
}
