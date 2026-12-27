import type { SchemaDatabase } from "../db/migrations";

export function migrateMaestro(db: SchemaDatabase) {
  const columns = db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[];
  if (!columns.some((column) => column.name === "role"))
    db.exec("ALTER TABLE sessions ADD COLUMN role TEXT");
  db.exec(`
    CREATE TABLE IF NOT EXISTS maestro_conversations (
      session_id TEXT PRIMARY KEY, host_id TEXT NOT NULL, owner_id TEXT NOT NULL,
      state TEXT NOT NULL, record_json TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS maestro_foreground ON maestro_conversations(host_id, owner_id) WHERE state = 'active';
    CREATE INDEX IF NOT EXISTS maestro_owner ON maestro_conversations(host_id, owner_id, state);
    CREATE TABLE IF NOT EXISTS maestro_objectives (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, owner_id TEXT NOT NULL,
      state TEXT NOT NULL, record_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS maestro_objectives_session ON maestro_objectives(session_id, state);
    CREATE TABLE IF NOT EXISTS maestro_operations (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, objective_id TEXT NOT NULL,
      state TEXT NOT NULL, record_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS maestro_operations_session ON maestro_operations(session_id, state);
    CREATE TABLE IF NOT EXISTS maestro_inbox (
      id TEXT PRIMARY KEY, objective_id TEXT NOT NULL, source_session_id TEXT NOT NULL,
      event_json TEXT NOT NULL, submission_id TEXT, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS maestro_inbox_pending ON maestro_inbox(submission_id, created_at);
    CREATE TABLE IF NOT EXISTS maestro_legacy_imports (request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL);
  `);
}
