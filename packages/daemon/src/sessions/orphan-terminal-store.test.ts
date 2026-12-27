import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { FilesystemContextRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { isSessionTombstoned, recoverOrphanTerminalSession } from "./orphan-terminal-store";

const sessionId = "8b703fef-f7d9-43d4-be23-6b59c6a9782f";
const observedAt = "2026-07-31T12:00:00.000Z";
const context: FilesystemContextRecord = {
  id: "context-1",
  hostId: "host-1",
  path: "/workspace/project",
  type: "repo_main",
  label: "project",
  createdAt: "2026-07-01T00:00:00.000Z",
  lastUsedAt: observedAt,
};

function database() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare(
    `
      INSERT INTO session_usage (
        id, session_id, host_id, runtime_adapter, session_title, session_status,
        source, scope, input_tokens, cached_input_tokens,
        cache_creation_input_tokens, cache_read_input_tokens,
        cache_write_input_tokens, output_tokens, reasoning_output_tokens,
        total_tokens, metadata_json, timestamp, usage_relation
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, 0, ?, ?, 'direct')
    `,
  ).run(
    "usage-1",
    sessionId,
    "host-1",
    "claude-code",
    "pull-latest-main",
    "running",
    "claude-code-result",
    "run",
    JSON.stringify({ cwd: context.path }),
    "2026-07-30T10:00:00.000Z",
  );
  return db;
}

test("recovers a missing live terminal record from retained usage metadata", () => {
  const db = database();
  const recovered = recoverOrphanTerminalSession({
    db,
    sessionId,
    hostId: "host-1",
    contexts: [context],
    cwd: context.path,
    observedAt,
  });

  expect(recovered).toMatchObject({
    id: sessionId,
    contextId: context.id,
    runtimeAdapter: "claude-code",
    status: "running",
    title: "pull-latest-main",
  });
  expect(db.prepare("SELECT id FROM sessions WHERE id = ?").get(sessionId)).toEqual({
    id: sessionId,
  });
});

test("does not resurrect a deliberately deleted session", () => {
  const db = database();
  db.prepare("INSERT INTO session_tombstones (session_id, deleted_at) VALUES (?, ?)").run(
    sessionId,
    observedAt,
  );

  expect(isSessionTombstoned(db, sessionId)).toBe(true);
  expect(
    recoverOrphanTerminalSession({
      db,
      sessionId,
      hostId: "host-1",
      contexts: [context],
      observedAt,
    }),
  ).toBeUndefined();
  expect(db.prepare("SELECT id FROM sessions WHERE id = ?").get(sessionId)).toBeNull();
});
