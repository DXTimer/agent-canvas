import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { initializeDaemonDatabase } from "../db/schema";
import {
  createMemoryJsonlCursorStore,
  createPersistentJsonlCursorStore,
  type JsonlCursorDatabase,
} from "./jsonl-cursor-store";

// The position a reader has reached is the one piece of state whose ordering
// carries a durability guarantee: written before the work it covers, the lines
// below it are never re-read and are lost. So persistence is explicit and
// awaited here rather than hidden inside a map mutation.

describe("persistent jsonl cursor store", () => {
  const stateKey = "session-1:/tmp/transcript.jsonl";
  const cursor = { offset: 123, device: 4, inode: 5, checkpoint: "digest" };

  function store(db: Database) {
    return createPersistentJsonlCursorStore(
      db as unknown as JsonlCursorDatabase,
      createLoopbackDbClient(db),
      "claude-transcripts",
      () => "2026-08-29T00:00:00.000Z",
    );
  }

  test("a position survives a restart", async () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);

    await store(db).persist(stateKey, cursor);
    // A fresh store hydrates from the same connection, as a restarted daemon does.
    expect(store(db).get(stateKey)).toEqual(cursor);
    db.close();
  });

  test("forgetting a position removes it from memory and from the database", async () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);

    const first = store(db);
    await first.persist(stateKey, cursor);
    await first.forget(stateKey);

    expect(first.get(stateKey)).toBeUndefined();
    expect(store(db).get(stateKey)).toBeUndefined();
    db.close();
  });

  test("forgetting a session clears every position it owns, and no others", async () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);

    const first = store(db);
    await first.persist("session-1", cursor);
    await first.persist("session-1:/tmp/a.jsonl", cursor);
    await first.persist("session-2:/tmp/b.jsonl", cursor);
    await first.forgetSession("session-1");

    const restarted = store(db);
    expect(restarted.get("session-1")).toBeUndefined();
    expect(restarted.get("session-1:/tmp/a.jsonl")).toBeUndefined();
    // A different session's reader must not be reset by its neighbour's delete.
    expect(restarted.get("session-2:/tmp/b.jsonl")).toEqual(cursor);
    db.close();
  });

  test("a malformed stored position is ignored rather than crashing hydration", async () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    db.prepare(
      `INSERT INTO runtime_file_cursors (source, state_key, session_id, cursor_json, updated_at)
       VALUES ('claude-transcripts', ?, 'session-1', 'not json', '2026-08-29T00:00:00.000Z')`,
    ).run(stateKey);

    expect(store(db).get(stateKey)).toBeUndefined();
    db.close();
  });

  test("the in-memory store satisfies the same contract", async () => {
    const memory = createMemoryJsonlCursorStore();
    await memory.persist(stateKey, cursor);
    expect(memory.get(stateKey)).toEqual(cursor);
    expect(memory.has(stateKey)).toBe(true);
    await memory.forgetSession("session-1");
    expect(memory.get(stateKey)).toBeUndefined();
  });
});
