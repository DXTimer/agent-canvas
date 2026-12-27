import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { AttentionItemRecord, NormalizedEventRecord } from "@agent-canvas/shared";
import { persistAttention } from "../../attention/store";
import { insertSession, listEvents } from "../../sessions/store";
import { openDaemonConnection } from "../busy-timeout";
import { latestMigrationId } from "../migrations";
import { initializeDaemonDatabase } from "../schema";
import { createWorkerDbClient } from "./db-client";

/**
 * Recording an event now writes on the worker while the attention item it
 * triggers is still written on the main connection. That is two connections on
 * one WAL file, which is exactly the shape that killed a boot when the main
 * connection had no busy_timeout.
 *
 * The test that should have caught that one set the pragma on its own
 * connection first, so it demonstrated SQLite's behaviour instead of the
 * daemon's configuration. This one sets nothing: `openDaemonConnection` is the
 * production opener, and if the pragma were ever dropped from it this test
 * would fail rather than pass.
 */

const temporary: string[] = [];
function databasePath() {
  const dir = mkdtempSync(join(tmpdir(), "agent-canvas-contention-"));
  temporary.push(dir);
  const path = join(dir, "test.sqlite");
  const db = new Database(path, { create: true });
  initializeDaemonDatabase(db);
  db.close();
  return path;
}

afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const event = (index: number): NormalizedEventRecord => ({
  id: `event-${index}`,
  sessionId: "session-1",
  type: "progress",
  level: "info",
  summary: `step ${index}`,
  timestamp: new Date(Date.UTC(2026, 7, 28, 0, 0, index)).toISOString(),
});

const attention = (index: number): AttentionItemRecord => ({
  id: `attention-${index}`,
  hostId: "host-1",
  sessionId: "session-1",
  type: "approval_needed",
  severity: "normal",
  title: `needs input ${index}`,
  createdAt: new Date(Date.UTC(2026, 7, 28, 0, 0, index)).toISOString(),
  state: "open",
});

test("worker event inserts and main-thread attention writes interleave without SQLITE_BUSY", async () => {
  const path = databasePath();
  // Opened the way the daemon opens it. The pragma is deliberately NOT set here.
  const main = openDaemonConnection(path);
  const { client, ready } = createWorkerDbClient({
    databasePath: path,
    expectedMigrationId: latestMigrationId(),
  });

  try {
    await ready;
    const ROUNDS = 40;
    // Issue every worker insert first so they queue up, then write attention
    // items on this thread while the worker is draining them.
    const inserts = Array.from({ length: ROUNDS }, (_, index) =>
      client.call("insert_session_event", { event: event(index) }),
    );
    for (let index = 0; index < ROUNDS; index += 1) {
      persistAttention(main, attention(index));
    }
    await Promise.all(inserts);

    expect(listEvents(main, "session-1")).toHaveLength(ROUNDS);
    expect(
      (main.prepare("SELECT COUNT(*) AS total FROM attention_items").get() as { total: number })
        .total,
    ).toBe(ROUNDS);
  } finally {
    await client.close();
    main.close();
  }
});

test("a multi-statement worker transaction does not lock out main-thread writes", () => {
  // `update_session_state` holds a write transaction across a status UPDATE and
  // a resolve loop — a longer lock than any single insert. Main writes
  // attention items on its own connection throughout. This is the widest
  // two-connection window the migration has opened so far.
  const path = databasePath();
  const main = openDaemonConnection(path);
  insertSession(main, {
    id: "session-1",
    hostId: "host-1",
    contextId: "ctx-1",
    runtimeAdapter: "claude-code",
    status: "running",
    title: "Work",
    prompt: "go",
    createdAt: "2026-08-20T09:00:00.000Z",
    updatedAt: "2026-08-20T09:00:00.000Z",
  });
  const { client, ready } = createWorkerDbClient({
    databasePath: path,
    expectedMigrationId: latestMigrationId(),
  });

  return (async () => {
    try {
      await ready;
      const ROUNDS = 30;
      const transitions = Array.from({ length: ROUNDS }, (_, index) =>
        client.call("update_session_state", {
          sessionId: "session-1",
          status: index % 2 === 0 ? "needs_attention" : "running",
          resolveAttention: true,
          updatedAt: new Date(Date.UTC(2026, 7, 28, 0, 0, index)).toISOString(),
        }),
      );
      for (let index = 0; index < ROUNDS; index += 1) {
        persistAttention(main, attention(index));
      }
      await Promise.all(transitions);

      expect(
        (main.prepare("SELECT COUNT(*) AS total FROM attention_items").get() as { total: number })
          .total,
      ).toBe(ROUNDS);
    } finally {
      await client.close();
      main.close();
    }
  })();
});
