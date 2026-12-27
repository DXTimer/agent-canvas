import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { initializeDaemonDatabase } from "./schema";

test("legacy session rows receive an authoritative epoch-zero placement", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      host_id TEXT NOT NULL,
      context_id TEXT NOT NULL,
      runtime_adapter TEXT NOT NULL,
      status TEXT NOT NULL,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO sessions VALUES (
      'legacy-session', 'legacy-host', 'context-1', 'codex-cli', 'stopped',
      'Legacy', 'History', '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'
    );
  `);

  initializeDaemonDatabase(db);

  expect(
    db
      .prepare("SELECT placement_owner_host_id, placement_epoch FROM sessions WHERE id = ?")
      .get("legacy-session"),
  ).toEqual({ placement_owner_host_id: "legacy-host", placement_epoch: 0 });
  expect(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_relocation_operations'",
      )
      .get(),
  ).toEqual({ name: "session_relocation_operations" });
  expect(
    db
      .prepare("PRAGMA table_info(session_relocation_operations)")
      .all()
      .map((column) => (column as { name: string }).name),
  ).toEqual(
    expect.arrayContaining(["target_workspace_path", "continuity_mode", "provider_metadata_json"]),
  );
  db.close();
});

test("legacy relocation tables gain explicit continuity columns", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE session_relocation_operations (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      request_hash TEXT NOT NULL,
      session_id TEXT NOT NULL,
      source_host_id TEXT NOT NULL,
      target_host_id TEXT NOT NULL,
      base_placement_epoch INTEGER NOT NULL,
      target_placement_epoch INTEGER NOT NULL,
      phase TEXT NOT NULL,
      message TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 0,
      quiesce_ref TEXT,
      checkpoint_ref TEXT,
      workspace_transfer_ref TEXT,
      import_ref TEXT,
      validation_ref TEXT,
      error TEXT,
      rollback_error TEXT,
      failure_phase TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      committed_at TEXT,
      completed_at TEXT,
      rolled_back_at TEXT
    );
  `);

  initializeDaemonDatabase(db);

  const columns = db
    .prepare("PRAGMA table_info(session_relocation_operations)")
    .all()
    .map((row) => String((row as { name: unknown }).name));
  expect(columns).toContain("continuity_mode");
  expect(columns).toContain("target_adapter_session_id");
  db.close();
});
