import type { SchemaDatabase } from "./migrations";

export function migrateRootConversation(db: SchemaDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS root_conversations (
      host_id TEXT PRIMARY KEY,
      configuration_json TEXT NOT NULL,
      generation_id TEXT
    );
    CREATE TABLE IF NOT EXISTS root_requests (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      host_id TEXT NOT NULL,
      text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      reply TEXT,
      error TEXT,
      sources_json TEXT NOT NULL DEFAULT '[]',
      generation_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS root_requests_host_sequence ON root_requests(host_id, sequence);
    CREATE TABLE IF NOT EXISTS root_generations (
      id TEXT PRIMARY KEY,
      host_id TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      request_id TEXT NOT NULL REFERENCES root_requests(id),
      configuration_json TEXT NOT NULL,
      context_ids_json TEXT NOT NULL,
      token_digest TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      query_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
  `);
}
