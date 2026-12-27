import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { initializeDaemonDatabase } from "../db/schema";
import { insertRuntimeEvent, listSessionUsageEventsAfter } from "../sessions/store";
import {
  clearUsageReconciliationCursors,
  readUsageReconciliationCursors,
  writeUsageReconciliationCursor,
} from "./reconciliation-cursor";

// The mark is what turns a scan of all retained history into a scan of what
// arrived since the last run. These pin the two properties that makes it safe:
// it advances past everything EXAMINED (not just what matched), and re-reading
// from it yields exactly the events recorded after it.

function database() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  return db;
}

const usageEvent = (sessionId: string, index: number): RuntimeEvent =>
  ({
    type: "usage",
    sessionId,
    providerInstanceId: "claude-code",
    providerKind: "claude-code",
    timestamp: new Date(Date.UTC(2026, 7, 28, 0, 0, index)).toISOString(),
    usage: {
      id: `${sessionId}-usage-${index}`,
      sessionId,
      source: "claude-code-result",
      scope: "session",
      inputTokens: 1,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 1,
      reasoningOutputTokens: 0,
      totalTokens: 2,
      timestamp: new Date(Date.UTC(2026, 7, 28, 0, 0, index)).toISOString(),
    },
  }) as RuntimeEvent;

const chunkEvent = (sessionId: string, index: number): RuntimeEvent =>
  ({
    type: "message_chunk",
    sessionId,
    providerInstanceId: "claude-code",
    providerKind: "claude-code",
    timestamp: new Date(Date.UTC(2026, 7, 28, 0, 0, index)).toISOString(),
    role: "assistant",
    text: "noise",
  }) as RuntimeEvent;

test("a fresh session reads its usage events and reports a mark past all of them", async () => {
  const db = database();
  insertRuntimeEvent(db, chunkEvent("s1", 1));
  insertRuntimeEvent(db, usageEvent("s1", 2));
  insertRuntimeEvent(db, chunkEvent("s1", 3));

  const { events, nextSequence } = listSessionUsageEventsAfter(db, "s1", 0);
  expect(events).toHaveLength(1);
  // Past the trailing non-usage event too, or it would be re-examined forever.
  expect(nextSequence).toBe(3);
  db.close();
});

test("reading from the mark returns only what arrived after it", async () => {
  const db = database();
  insertRuntimeEvent(db, usageEvent("s1", 1));
  const first = listSessionUsageEventsAfter(db, "s1", 0);
  expect(first.events).toHaveLength(1);

  // Nothing new: no work, and the mark does not move backwards.
  const second = listSessionUsageEventsAfter(db, "s1", first.nextSequence);
  expect(second.events).toHaveLength(0);
  expect(second.nextSequence).toBe(first.nextSequence);

  insertRuntimeEvent(db, usageEvent("s1", 2));
  const third = listSessionUsageEventsAfter(db, "s1", first.nextSequence);
  expect(third.events.map((event) => event.type)).toEqual(["usage"]);
  expect(third.nextSequence).toBe(2);
  db.close();
});

test("non-usage traffic advances the mark without being returned", async () => {
  // The cost this removes: a session emitting thousands of chunks between two
  // usage events must not have those chunks re-examined on every run.
  const db = database();
  for (let index = 1; index <= 50; index += 1) insertRuntimeEvent(db, chunkEvent("s1", index));

  const { events, nextSequence } = listSessionUsageEventsAfter(db, "s1", 0);
  expect(events).toHaveLength(0);
  expect(nextSequence).toBe(50);
  db.close();
});

test("marks are per session and survive a round trip", async () => {
  const db = database();
  await writeUsageReconciliationCursor(
    createLoopbackDbClient(db),
    "s1",
    12,
    "2026-08-28T00:00:00.000Z",
  );
  await writeUsageReconciliationCursor(
    createLoopbackDbClient(db),
    "s2",
    34,
    "2026-08-28T00:00:00.000Z",
  );

  expect(readUsageReconciliationCursors(db)).toEqual(
    new Map([
      ["s1", 12],
      ["s2", 34],
    ]),
  );

  // Upsert, not duplicate.
  await writeUsageReconciliationCursor(
    createLoopbackDbClient(db),
    "s1",
    20,
    "2026-08-28T00:01:00.000Z",
  );
  expect(readUsageReconciliationCursors(db).get("s1")).toBe(20);
  db.close();
});

test("clearing the marks makes the next run re-examine everything", async () => {
  const db = database();
  await writeUsageReconciliationCursor(
    createLoopbackDbClient(db),
    "s1",
    12,
    "2026-08-28T00:00:00.000Z",
  );
  await clearUsageReconciliationCursors(createLoopbackDbClient(db));
  expect(readUsageReconciliationCursors(db).size).toBe(0);
  db.close();
});

test("a malformed cursor row is ignored rather than wedging reconciliation", async () => {
  const db = database();
  db.prepare(
    `INSERT INTO runtime_file_cursors (source, state_key, session_id, cursor_json, updated_at)
     VALUES ('usage-reconciliation', 's1', 's1', 'not json', '2026-08-28T00:00:00.000Z')`,
  ).run();
  expect(readUsageReconciliationCursors(db).has("s1")).toBe(false);
  db.close();
});
