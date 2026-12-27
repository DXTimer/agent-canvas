import type { SchemaDatabase } from "./migrations";

export function migrateConversationSubmissionIndexes(db: SchemaDatabase) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS conversation_submissions_state
      ON conversation_submissions(session_id, json_extract(record_json, '$.state'), created_at);
    CREATE INDEX IF NOT EXISTS conversation_submissions_turn
      ON conversation_submissions(session_id, json_extract(record_json, '$.providerTurnId'));
  `);
}

export function migrateConversation(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_items (
      session_id TEXT NOT NULL,
      item_key TEXT NOT NULL,
      first_sequence INTEGER NOT NULL,
      last_sequence INTEGER NOT NULL,
      event_json TEXT NOT NULL,
      PRIMARY KEY (session_id, item_key)
    );
    CREATE INDEX IF NOT EXISTS conversation_items_page ON conversation_items(session_id, first_sequence);
    CREATE TABLE IF NOT EXISTS conversation_state (
      session_id TEXT PRIMARY KEY,
      last_sequence INTEGER NOT NULL DEFAULT 0,
      active_turn_id TEXT,
      catalog_json TEXT
    );
    CREATE TABLE IF NOT EXISTS conversation_submissions (
      session_id TEXT NOT NULL,
      submission_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      record_json TEXT NOT NULL,
      PRIMARY KEY (session_id, submission_id)
    );
    CREATE INDEX IF NOT EXISTS conversation_submissions_order ON conversation_submissions(session_id, created_at);
    CREATE TABLE IF NOT EXISTS conversation_attachments (
      attachment_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      record_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversation_event_receipts (
      session_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      PRIMARY KEY (session_id, event_id)
    );
    INSERT OR IGNORE INTO conversation_items(session_id, item_key, first_sequence, last_sequence, event_json)
      SELECT session_id, 'legacy:' || seq, seq, seq, event_json FROM runtime_events
      WHERE NOT EXISTS (SELECT 1 FROM conversation_state WHERE conversation_state.session_id = runtime_events.session_id);
    INSERT OR IGNORE INTO conversation_state(session_id, last_sequence)
      SELECT session_id, MAX(seq) FROM runtime_events GROUP BY session_id;
  `);
}
