import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createLoopbackDbClient } from "../db/worker/db-client";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import {
  deleteRuntimeEvents,
  getSession,
  insertSession,
  insertRuntimeEvent,
  listRuntimeEvents,
  pruneRuntimeEvents,
  type SessionStoreDatabase,
} from "./store";
import { createPersistentRuntimeEventBuffer } from "./runtime-event-persistence";
import { runtimeObservationWaits, type SessionRecord } from "@agent-canvas/shared";

const evt = (overrides: Partial<RuntimeEvent> = {}): RuntimeEvent =>
  ({
    sessionId: "session-1",
    providerInstanceId: "claude-code",
    providerKind: "claude-code",
    timestamp: "2026-07-05T00:00:00.000Z",
    type: "message_chunk",
    role: "assistant",
    text: "hi",
    ...overrides,
  }) as RuntimeEvent;

const textOf = (event: RuntimeEvent) => (event.type === "message_chunk" ? event.text : "");

function freshDb(): SessionStoreDatabase {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  return sqlite as unknown as SessionStoreDatabase;
}

test("runtime attention survives event pruning and restart until its correlated resolution", async () => {
  const db = freshDb();
  insertSession(db, {
    id: "session-1",
    hostId: "host-1",
    contextId: "context-1",
    placement: { ownerHostId: "host-1", epoch: 0 },
    runtimeAdapter: "claude-code",
    status: "running",
    title: "Test",
    prompt: "Test",
    createdAt: "2026-07-05T00:00:00.000Z",
    updatedAt: "2026-07-05T00:00:00.000Z",
  } as SessionRecord);
  const buffer = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db), 3);
  const wait = evt({
    type: "runtime_observation",
    source: "claude-hooks",
    attention: { id: "question-1", kind: "input", state: "waiting" },
  });
  await buffer.append(wait);
  for (let index = 0; index < 5; index++) await buffer.append(evt({ text: String(index) }));
  const restarted = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db), 3);
  expect(
    (await restarted.list("session-1")).some((event) => event.type === "runtime_observation"),
  ).toBe(false);
  expect(runtimeObservationWaits(getSession(db, "session-1", "host-1")?.runtimeState)).toHaveLength(
    1,
  );
  await restarted.append(
    evt({
      type: "runtime_observation",
      source: "claude-hooks",
      timestamp: "2026-07-05T00:01:00.000Z",
      attention: { id: "question-1", kind: "input", state: "resolved" },
    }),
  );
  await restarted.append(wait);
  expect(runtimeObservationWaits(getSession(db, "session-1", "host-1")?.runtimeState)).toHaveLength(
    0,
  );
});

test("insert + listRuntimeEvents round-trips events oldest->newest per session", async () => {
  const db = freshDb();
  insertRuntimeEvent(db, evt({ text: "a" }));
  insertRuntimeEvent(db, evt({ text: "b" }));
  insertRuntimeEvent(db, evt({ text: "c" }));
  // A sibling session is isolated.
  insertRuntimeEvent(db, evt({ sessionId: "session-2", text: "other" }));

  expect(listRuntimeEvents(db, "session-1").map(textOf)).toEqual(["a", "b", "c"]);
  expect(listRuntimeEvents(db, "session-2").map(textOf)).toEqual(["other"]);
  expect(listRuntimeEvents(db, "missing")).toEqual([]);
});

test("listRuntimeEvents preserves full event payload, not just the envelope", async () => {
  const db = freshDb();
  const toolCall = evt({
    type: "tool_call",
    toolCallId: "tc-1",
    name: "read_file",
    status: "completed",
    input: { path: "/tmp/x" },
    output: { bytes: 42 },
  } as Partial<RuntimeEvent>);
  insertRuntimeEvent(db, toolCall);

  const [restored] = listRuntimeEvents(db, "session-1");
  expect(restored).toEqual(toolCall);
});

test("pruneRuntimeEvents keeps only the newest N, evicting oldest", async () => {
  const db = freshDb();
  const keep = 5;
  const total = keep + 4;
  for (let i = 0; i < total; i += 1) insertRuntimeEvent(db, evt({ text: String(i) }));

  pruneRuntimeEvents(db, "session-1", keep);

  const events = listRuntimeEvents(db, "session-1", keep);
  expect(events).toHaveLength(keep);
  // Oldest (0..3) dropped; newest retained in order.
  expect(events.map(textOf)).toEqual(["4", "5", "6", "7", "8"]);
});

test("listRuntimeEvents caps to the requested last N in order", async () => {
  const db = freshDb();
  for (let i = 0; i < 10; i += 1) insertRuntimeEvent(db, evt({ text: String(i) }));
  // Without pruning, the read itself caps to the last N.
  expect(listRuntimeEvents(db, "session-1", 3).map(textOf)).toEqual(["7", "8", "9"]);
});

test("deleteRuntimeEvents clears a session, leaving siblings intact", async () => {
  const db = freshDb();
  insertRuntimeEvent(db, evt({ text: "a" }));
  insertRuntimeEvent(db, evt({ text: "b" }));
  insertRuntimeEvent(db, evt({ sessionId: "session-2", text: "keep" }));

  deleteRuntimeEvents(db, "session-1");

  expect(listRuntimeEvents(db, "session-1")).toEqual([]);
  expect(listRuntimeEvents(db, "session-2").map(textOf)).toEqual(["keep"]);
});

test("admission retains semantic history and transient replay without a SQLite replay row", async () => {
  const db = freshDb();
  const buffer = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db));

  await buffer.append(evt({ text: "a" }));
  await buffer.append(evt({ text: "b" }));

  // In-memory cache.
  expect(buffer.size("session-1")).toBe(2);
  expect((await buffer.list("session-1")).map(textOf)).toEqual(["a", "b"]);
  // Persisted rows (independent read straight from the DB).
  expect(listRuntimeEvents(db, "session-1").map(textOf)).toEqual(["a", "b"]);
  expect(db.prepare("SELECT COUNT(*) AS n FROM runtime_events").get()).toEqual({ n: 0 });
});

test("append assigns monotonic per-session sequences and replay resumes after a cursor", async () => {
  const db = freshDb();
  const buffer = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db));

  expect(await buffer.append(evt({ text: "a" }))).toBe(1);
  expect(await buffer.append(evt({ text: "b" }))).toBe(2);
  expect(await buffer.append(evt({ text: "c" }))).toBe(3);
  expect(await buffer.append(evt({ sessionId: "session-2", text: "other" }))).toBe(1);

  const full = await buffer.replay("session-1");
  expect(full.reset).toBe(true);
  expect(full.lastSequence).toBe(3);
  expect(full.events.map((item) => textOf(item.event))).toEqual(["a", "b", "c"]);

  const incremental = await buffer.replay("session-1", 2);
  expect(incremental.reset).toBe(false);
  expect(incremental.lastSequence).toBe(3);
  expect(incremental.events).toMatchObject([{ sequence: 3, event: evt({ text: "c" }) }]);
});

test("replay resets when the requested cursor fell outside retention", async () => {
  const db = freshDb();
  const buffer = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db), 3);
  for (let index = 0; index < 5; index += 1) await buffer.append(evt({ text: String(index + 1) }));

  const replay = await buffer.replay("session-1", 1);

  expect(replay.reset).toBe(true);
  expect(replay.lastSequence).toBe(5);
  expect(replay.events.map((item) => item.sequence)).toEqual([3, 4, 5]);
  expect(replay.events.map((item) => textOf(item.event))).toEqual(["3", "4", "5"]);
});

test("replay eviction does not prune retained conversation history", async () => {
  const db = freshDb();
  const cap = 3;
  const buffer = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db), cap);
  for (let i = 0; i < 7; i += 1) await buffer.append(evt({ text: String(i) }));

  // The replay cache is bounded; semantic history keeps older records.
  expect((await buffer.list("session-1")).map(textOf)).toEqual(["4", "5", "6"]);
  expect(listRuntimeEvents(db, "session-1", 1000).map(textOf)).toEqual([
    "0",
    "1",
    "2",
    "3",
    "4",
    "5",
    "6",
  ]);
});

// THE KEY TEST: durability across a daemon restart.
test("backfill survives a daemon restart (fresh buffer, same DB, returns persisted events)", async () => {
  const db = freshDb();

  // --- Daemon run #1: buffer some events (write-through to the shared DB). ---
  const before = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db));
  await before.append(evt({ text: "first" }));
  await before.append(evt({ text: "second" }));
  await before.append(evt({ text: "third" }));
  expect((await before.list("session-1")).map(textOf)).toEqual(["first", "second", "third"]);

  // --- Daemon restart: brand-new in-memory buffer, SAME underlying DB. The new
  // buffer starts with an EMPTY cache, mirroring a fresh daemon process. ---
  const afterRestart = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db));
  expect(afterRestart.size("session-1")).toBe(0);

  // The backfill returns the persisted events even though the cache was empty.
  expect((await afterRestart.list("session-1")).map(textOf)).toEqual(["first", "second", "third"]);
  // Snapshot reads do not invent incremental delta history in the cache.
  expect(afterRestart.size("session-1")).toBe(0);
});

// A post-restart WRITE that arrives before any read must fold in the persisted
// history, not reset the timeline to just the newest event.
test("a post-restart append preserves the persisted history", async () => {
  const db = freshDb();
  const before = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db));
  await before.append(evt({ text: "first" }));
  await before.append(evt({ text: "second" }));

  // Fresh daemon; first touch is a WRITE (no read happened yet).
  const afterRestart = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db));
  await afterRestart.append(evt({ text: "third" }));

  // History + the new event, in order — both in memory and in the DB.
  expect((await afterRestart.list("session-1")).map(textOf)).toEqual(["first", "second", "third"]);
  expect(listRuntimeEvents(db, "session-1").map(textOf)).toEqual(["first", "second", "third"]);
});

test("clear drops the persisted rows too, so a fresh buffer stays empty", async () => {
  const db = freshDb();
  const before = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db));
  await before.append(evt({ text: "a" }));
  await before.append(evt({ sessionId: "session-2", text: "keep" }));

  await before.clear("session-1");

  expect(await before.list("session-1")).toEqual([]);
  expect(listRuntimeEvents(db, "session-1")).toEqual([]);
  // A fresh buffer (restart) also sees nothing for the cleared session.
  const afterRestart = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db));
  expect(await afterRestart.list("session-1")).toEqual([]);
  // Sibling session survives.
  expect((await afterRestart.list("session-2")).map(textOf)).toEqual(["keep"]);
});

test("a sequence is durable before it is handed out, under two concurrent streams", async () => {
  // The invariant persist-then-emit exists for: the SSE delta carries the
  // sequence, so a client must never see one that is not yet in SQLite. Before
  // the write moved off-thread this was free — the insert and the emit were
  // adjacent synchronous statements. Now it is a property to hold onto.
  const db = freshDb();
  const buffer = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db));
  const emitted: Array<{ sessionId: string; sequence: number }> = [];

  // Interleaved, as two providers streaming at once actually arrive.
  const order = ["session-1", "session-2", "session-1", "session-1", "session-2"];
  for (const sessionId of order) {
    const sequence = await buffer.append(
      evt({ sessionId, text: `${sessionId}-${emitted.length}` }),
    );
    // Every sequence must already be readable from SQLite at the moment it
    // would be emitted — checked here, not after the loop.
    const persisted = listRuntimeEvents(db, sessionId, 1000).length;
    expect(persisted).toBeGreaterThanOrEqual(sequence);
    emitted.push({ sessionId, sequence });
  }

  // Per session, sequences are strictly increasing and start at 1: one stream's
  // numbering is never disturbed by the other's.
  for (const sessionId of ["session-1", "session-2"]) {
    const sequences = emitted.filter((item) => item.sessionId === sessionId).map((i) => i.sequence);
    expect(sequences).toEqual(sequences.map((_, index) => index + 1));
  }
});

test("clearing shares the write queue, so a delete cannot be overtaken by an append", async () => {
  // A session deleted mid-stream. Both the append and the clear go through the
  // same client, so the delete lands after the appends it was issued behind —
  // rather than an in-flight insert resurrecting rows for a deleted session.
  const db = freshDb();
  const buffer = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db));

  await buffer.append(evt({ text: "a" }));
  await buffer.append(evt({ text: "b" }));
  await buffer.clear("session-1");

  expect(listRuntimeEvents(db, "session-1", 1000)).toEqual([]);
  expect(buffer.size("session-1")).toBe(0);

  // The id is reusable afterwards: hydration was forgotten, so a later append
  // starts a fresh stream rather than folding in the cleared history.
  await buffer.append(evt({ text: "c" }));
  expect(listRuntimeEvents(db, "session-1", 1000).map(textOf)).toEqual(["c"]);
});
