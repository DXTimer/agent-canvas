import { expect, test } from "bun:test";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import {
  GLOBAL_EVENT_LIST_CAP,
  insertEvent,
  listEvents,
  listRecentEvents,
  type SessionStoreDatabase,
} from "./store";

function seed(count: number, sessionId = "session-1") {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  const db = sqlite as unknown as SessionStoreDatabase;
  for (let index = 0; index < count; index++) {
    insertEvent(db, {
      id: `${sessionId}-event-${index}`,
      sessionId,
      type: "progress",
      level: "info",
      summary: `step ${index}`,
      // Real successive instants, so lexicographic ordering of the ISO strings
      // matches insertion order however many events the test seeds.
      timestamp: new Date(Date.parse("2026-07-01T00:00:00.000Z") + index * 1_000).toISOString(),
    });
  }
  return db;
}

test("the session-less listing is capped at the newest events", () => {
  const db = seed(GLOBAL_EVENT_LIST_CAP + 250);

  const events = listEvents(db);
  expect(events.length).toBe(GLOBAL_EVENT_LIST_CAP);
  // The cap keeps the newest slice, and hands it back oldest-first.
  expect(events[events.length - 1]?.summary).toBe(`step ${GLOBAL_EVENT_LIST_CAP + 249}`);
  expect(events[0]?.summary).toBe("step 250");
});

test("a listing under the cap is returned whole, oldest first", () => {
  const db = seed(5);

  const events = listEvents(db);
  expect(events.map((event) => event.summary)).toEqual([
    "step 0",
    "step 1",
    "step 2",
    "step 3",
    "step 4",
  ]);
});

test("a per-session listing is not capped", () => {
  const db = seed(GLOBAL_EVENT_LIST_CAP + 250);

  // Scoped reads back a session's whole timeline: callers use it to find a
  // resume id and to reconstruct turns, which the newest slice alone cannot do.
  expect(listEvents(db, "session-1").length).toBe(GLOBAL_EVENT_LIST_CAP + 250);
  expect(listEvents(db, "session-missing")).toEqual([]);
});

test("listRecentEvents returns the newest per session, oldest-first overall", () => {
  const db = seed(4, "session-a");
  // Offset by half a second so the two sessions' newest events interleave
  // rather than one session's block sorting entirely after the other's.
  for (let index = 0; index < 4; index++) {
    insertEvent(db, {
      id: `session-b-event-${index}`,
      sessionId: "session-b",
      type: "progress",
      level: "info",
      summary: `b ${index}`,
      timestamp: new Date(Date.parse("2026-07-01T00:00:00.500Z") + index * 1_000).toISOString(),
    });
  }

  const recent = listRecentEvents(db, ["session-a", "session-b"], 2);

  // Two newest from each session...
  expect(recent.map((event) => event.summary)).toEqual(["step 2", "b 2", "step 3", "b 3"]);
  // ...interleaved into one oldest-first sequence, not grouped by session.
  const timestamps = recent.map((event) => event.timestamp);
  expect([...timestamps].sort()).toEqual(timestamps);
});

test("listRecentEvents is bounded by the per-session limit, not the session's history", () => {
  const db = seed(500);
  expect(listRecentEvents(db, ["session-1"], 5).length).toBe(5);
  expect(listRecentEvents(db, ["session-1"], 5).map((e) => e.summary)).toEqual([
    "step 495",
    "step 496",
    "step 497",
    "step 498",
    "step 499",
  ]);
});

test("listRecentEvents handles empty inputs and unknown sessions", () => {
  const db = seed(3);
  expect(listRecentEvents(db, [], 5)).toEqual([]);
  expect(listRecentEvents(db, ["session-1"], 0)).toEqual([]);
  expect(listRecentEvents(db, ["nope"], 5)).toEqual([]);
});

test("listRecentEvents reads each session through the session/timestamp index", () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  const plan = sqlite
    .prepare(
      "EXPLAIN QUERY PLAN SELECT * FROM events WHERE session_id = ? ORDER BY timestamp DESC, id DESC LIMIT ?",
    )
    .all("s", 5) as Array<{ detail: string }>;
  const detail = plan.map((row) => row.detail).join(" ");
  expect(detail).toContain("idx_events_session_timestamp");
  // The index already stores this order, so there must be no sort step: that
  // is what keeps the read proportional to the limit instead of the history.
  expect(detail).not.toContain("USE TEMP B-TREE");
});

test("the global event window seeks the newest rows before sorting its bounded result", () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  const plans: string[] = [];
  const db: SessionStoreDatabase = {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      return {
        all(...params) {
          const plan = sqlite
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all(...(params as SQLQueryBindings[])) as Array<{
            detail: string;
          }>;
          plans.push(...plan.map((row) => row.detail));
          return statement.all(...(params as SQLQueryBindings[]));
        },
        get: (...params) => statement.get(...(params as SQLQueryBindings[])),
        run: (...params) => statement.run(...(params as SQLQueryBindings[])),
      };
    },
  };
  listEvents(db);
  expect(plans.some((detail) => detail.includes("USING INDEX idx_events_timestamp"))).toBe(true);
  // Only the capped outer window needs an oldest-first sort. A second sort
  // means SQLite is scanning and sorting the entire durable event history.
  expect(plans.filter((detail) => detail.includes("USE TEMP B-TREE"))).toHaveLength(1);
  sqlite.close();
});
