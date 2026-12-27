import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { SessionUsageRecord } from "@agent-canvas/shared";
import { DAEMON_SCHEMA_SQL } from "../db/schema-definition";
import { insertUsage } from "../sessions/store";

// The daily bucket is matched as a half-open range rather than by
// `substr(timestamp, 1, 10)`, so the existing (session_id, timestamp) index can
// seek the day instead of the session's whole history being scanned on every
// usage insert. The two forms select the same rows, and these pin the edges
// where a range and a string prefix could diverge.

function usage(overrides: Partial<SessionUsageRecord> = {}): SessionUsageRecord {
  return {
    id: "usage-1",
    sessionId: "session-1",
    hostId: "host-1",
    runtimeAdapter: "codex-cli",
    sessionTitle: "Rollups",
    sessionStatus: "finished",
    source: "codex-cli-json",
    scope: "turn",
    inputTokens: 10,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 5,
    reasoningOutputTokens: 0,
    totalTokens: 15,
    totalCostUsd: 0.01,
    model: "gpt-test",
    timestamp: "2026-08-24T10:00:00.000Z",
    ...overrides,
  };
}

function database() {
  const db = new Database(":memory:");
  db.exec(DAEMON_SCHEMA_SQL);
  return db;
}

function bucketsFor(db: Database) {
  return db
    .prepare(
      "SELECT bucket_day, records, total_tokens FROM session_usage_daily_rollups ORDER BY bucket_day",
    )
    .all() as Array<{ bucket_day: string; records: number; total_tokens: number }>;
}

test("both ends of a day land in that day's bucket", () => {
  const db = database();
  insertUsage(db, usage({ id: "a", timestamp: "2026-08-24T00:00:00.000Z" }));
  insertUsage(db, usage({ id: "b", timestamp: "2026-08-24T23:59:59.999Z" }));

  expect(bucketsFor(db)).toEqual([{ bucket_day: "2026-08-24", records: 2, total_tokens: 30 }]);
});

test("midnight belongs to the day it starts, not the one it ends", () => {
  const db = database();
  insertUsage(db, usage({ id: "a", timestamp: "2026-08-24T23:59:59.999Z" }));
  insertUsage(db, usage({ id: "b", timestamp: "2026-08-25T00:00:00.000Z" }));

  expect(bucketsFor(db)).toEqual([
    { bucket_day: "2026-08-24", records: 1, total_tokens: 15 },
    { bucket_day: "2026-08-25", records: 1, total_tokens: 15 },
  ]);
});

test("a month boundary rolls over correctly", () => {
  // The reason the day arithmetic stays in SQL: `date(?, '+1 day')` knows that
  // 2026-08-31 is followed by 2026-09-01. Naive string math does not.
  const db = database();
  insertUsage(db, usage({ id: "a", timestamp: "2026-08-31T12:00:00.000Z" }));
  insertUsage(db, usage({ id: "b", timestamp: "2026-09-01T12:00:00.000Z" }));

  expect(bucketsFor(db)).toEqual([
    { bucket_day: "2026-08-31", records: 1, total_tokens: 15 },
    { bucket_day: "2026-09-01", records: 1, total_tokens: 15 },
  ]);
});

test("a leap day rolls over correctly", () => {
  const db = database();
  insertUsage(db, usage({ id: "a", timestamp: "2028-02-29T12:00:00.000Z" }));
  insertUsage(db, usage({ id: "b", timestamp: "2028-03-01T12:00:00.000Z" }));

  expect(bucketsFor(db)).toEqual([
    { bucket_day: "2028-02-29", records: 1, total_tokens: 15 },
    { bucket_day: "2028-03-01", records: 1, total_tokens: 15 },
  ]);
});

test("rebuilding one day leaves the session's other days alone", () => {
  // The rebuild deletes and recomputes a single (session, day) bucket. A range
  // that leaked past midnight would take neighbouring days down with it.
  const db = database();
  insertUsage(db, usage({ id: "a", timestamp: "2026-08-24T10:00:00.000Z" }));
  insertUsage(db, usage({ id: "b", timestamp: "2026-08-25T10:00:00.000Z" }));

  insertUsage(db, usage({ id: "c", timestamp: "2026-08-25T11:00:00.000Z" }));

  expect(bucketsFor(db)).toEqual([
    { bucket_day: "2026-08-24", records: 1, total_tokens: 15 },
    { bucket_day: "2026-08-25", records: 2, total_tokens: 30 },
  ]);
});

test("another session's rows never enter this session's bucket", () => {
  const db = database();
  insertUsage(db, usage({ id: "a", sessionId: "session-1" }));
  insertUsage(db, usage({ id: "b", sessionId: "session-2" }));

  const rows = db
    .prepare("SELECT session_id, records FROM session_usage_daily_rollups ORDER BY session_id")
    .all() as Array<{ session_id: string; records: number }>;
  expect(rows).toEqual([
    { session_id: "session-1", records: 1 },
    { session_id: "session-2", records: 1 },
  ]);
});
