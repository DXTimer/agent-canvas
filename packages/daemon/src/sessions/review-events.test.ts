import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { NormalizedEventRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { insertEvent, listEvents, listSessionReviewEvents } from "./store";
import { sessionReviewResponse } from "./review";
import type { SessionRecord } from "@agent-canvas/shared";

// The review reads a handful of things out of a session's history. It used to
// be handed the whole thing — 78,938 rows for a long session, of which 1,659
// were consulted. These pin that the narrowed read produces an identical review,
// which is the only property that matters: the predicate must stay exactly the
// union of what sessionReviewResponse derives.

const session: SessionRecord = {
  id: "session-1",
  hostId: "host-1",
  contextId: "ctx-1",
  runtimeAdapter: "claude-code",
  status: "finished",
  title: "Work",
  prompt: "go",
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

function event(overrides: Partial<NormalizedEventRecord>): NormalizedEventRecord {
  return {
    id: "e",
    sessionId: "session-1",
    type: "progress",
    level: "info",
    summary: "s",
    timestamp: "2026-08-01T00:00:00.000Z",
    ...overrides,
  };
}

function seeded() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const at = (n: number) =>
    new Date(Date.parse("2026-08-01T00:00:00.000Z") + n * 1000).toISOString();
  const rows: NormalizedEventRecord[] = [
    event({ id: "m1", type: "message", summary: "first", timestamp: at(1) }),
    // Noise the review never reads — the bulk of a real session.
    ...Array.from({ length: 200 }, (_, i) =>
      event({
        id: `noise-${i}`,
        type: "tool_activity",
        summary: `Running ${i}.`,
        timestamp: at(2 + i),
      }),
    ),
    event({ id: "warn", level: "warning", summary: "careful", timestamp: at(300) }),
    event({ id: "fc", type: "file_changed", summary: "File changed: a.ts", timestamp: at(310) }),
    event({ id: "art", type: "artifact_produced", summary: "artifact", timestamp: at(320) }),
    event({ id: "err", level: "error", summary: "broke", timestamp: at(330) }),
    event({ id: "m2", type: "message", summary: "last message", timestamp: at(340) }),
    event({ id: "tf", type: "turn_finished", summary: "Turn finished", timestamp: at(350) }),
  ];
  for (const row of rows) insertEvent(db, row);
  return db;
}

test("the narrowed read produces a byte-identical review", () => {
  const db = seeded();

  const fromAll = sessionReviewResponse(session, listEvents(db, "session-1"));
  const fromNarrowed = sessionReviewResponse(
    session,
    listSessionReviewEvents(db, "session-1").events,
  );

  expect(fromNarrowed).toEqual(fromAll);
});

test("it reads a fraction of the history", () => {
  const db = seeded();

  const all = listEvents(db, "session-1");
  const narrowed = listSessionReviewEvents(db, "session-1").events;

  expect(all.length).toBe(207);
  expect(narrowed.length).toBe(7);
  // Nothing the review ignores is fetched.
  expect(narrowed.some((e) => e.type === "tool_activity")).toBe(false);
});

test("it keeps every kind the review derives from", () => {
  const db = seeded();
  const narrowed = listSessionReviewEvents(db, "session-1").events;

  const review = sessionReviewResponse(session, narrowed);
  expect(review.lastMessage).toBe("last message");
  expect(review.summary).toBe("Turn finished");
  expect(review.changedPaths).toEqual(["a.ts"]);
  expect(review.artifacts).toEqual(["artifact"]);
  expect(review.errors.map((e) => e.id)).toEqual(["err"]);
  expect(review.warnings.map((e) => e.id)).toEqual(["warn"]);
});

test("an error or warning is kept whatever its type", () => {
  // The predicate is a union: level matters independently of type, so a
  // tool_activity that errored must still reach the review.
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  insertEvent(
    db,
    event({ id: "x", type: "tool_activity", level: "error", summary: "tool blew up" }),
  );

  const narrowed = listSessionReviewEvents(db, "session-1").events;
  expect(narrowed.map((e) => e.id)).toEqual(["x"]);
});

test("another session's events are never included", () => {
  const db = seeded();
  insertEvent(db, event({ id: "other", sessionId: "session-2", type: "message" }));

  expect(listSessionReviewEvents(db, "session-1").events.some((e) => e.id === "other")).toBe(false);
});

test("it reads only the newest matching events, and says when it stopped early", () => {
  // The audit log is never pruned, so an unbounded per-session read costs the
  // whole of a session's history and grows. A review derives its summary from
  // the newest end, so it stops there — and reports that it did rather than
  // presenting a partial list as complete.
  const db = seeded();

  const bounded = listSessionReviewEvents(db, "session-1", 3);
  expect(bounded.events).toHaveLength(3);
  expect(bounded.truncated).toBe(true);
  // Still oldest-to-newest, as every caller has always received.
  const timestamps = bounded.events.map((event) => event.timestamp);
  expect([...timestamps].sort()).toEqual(timestamps);
  // And they are the NEWEST three, not the oldest.
  const all = listSessionReviewEvents(db, "session-1").events;
  expect(bounded.events).toEqual(all.slice(-3));

  // Under the limit, nothing is withheld and nothing is claimed.
  const whole = listSessionReviewEvents(db, "session-1", 100);
  expect(whole.truncated).toBe(false);
});
