import type { SchemaDatabase } from "./migrations";

export function migrateConversationAnswers(db: SchemaDatabase): void {
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_answers (
    session_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    intent_hash TEXT NOT NULL,
    response_json TEXT NOT NULL,
    PRIMARY KEY(session_id, request_id)
  )`);
}
