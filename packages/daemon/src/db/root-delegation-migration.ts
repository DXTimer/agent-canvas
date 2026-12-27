import type { SchemaDatabase } from "./migrations";

export function migrateRootDelegation(db: SchemaDatabase) {
  db.exec(`CREATE TABLE IF NOT EXISTS root_delegations (
    request_id TEXT PRIMARY KEY REFERENCES root_requests(id),
    host_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    launch_key TEXT NOT NULL UNIQUE,
    proposal_json TEXT NOT NULL,
    launch_request_json TEXT NOT NULL,
    operation_id TEXT UNIQUE,
    session_id TEXT UNIQUE,
    initiative_id TEXT UNIQUE,
    context_id TEXT NOT NULL,
    startup_state TEXT NOT NULL DEFAULT 'accepted',
    binding_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );`);
}
