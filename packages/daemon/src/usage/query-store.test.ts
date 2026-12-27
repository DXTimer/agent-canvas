import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { SessionUsageRecord } from "@agent-canvas/shared";
import { DAEMON_SCHEMA_SQL } from "../db/schema-definition";
import { insertUsage } from "../sessions/store";
import { listUsagePage, summarizeUsage } from "./query-store";

function usage(overrides: Partial<SessionUsageRecord> = {}): SessionUsageRecord {
  return {
    id: "usage-1",
    sessionId: "session-1",
    hostId: "host-1",
    runtimeAdapter: "codex-cli",
    sessionTitle: "Scale test",
    sessionStatus: "finished",
    source: "codex-cli-json",
    scope: "turn",
    inputTokens: 100,
    cachedInputTokens: 25,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 25,
    cacheWriteInputTokens: 0,
    outputTokens: 20,
    reasoningOutputTokens: 5,
    totalTokens: 120,
    totalCostUsd: 0.01,
    model: "gpt-test",
    timestamp: "2026-07-31T10:00:00.000Z",
    ...overrides,
  };
}

function database() {
  const db = new Database(":memory:");
  db.exec(DAEMON_SCHEMA_SQL);
  return db;
}

test("usage pages use a stable descending keyset cursor", () => {
  const db = database();
  insertUsage(db, usage({ id: "usage-c", timestamp: "2026-07-31T12:00:00.000Z" }));
  insertUsage(db, usage({ id: "usage-b", timestamp: "2026-07-31T11:00:00.000Z" }));
  insertUsage(db, usage({ id: "usage-a", timestamp: "2026-07-31T11:00:00.000Z" }));

  const first = listUsagePage(db, { limit: 2 });
  expect(first.records.map((record) => record.id)).toEqual(["usage-c", "usage-b"]);
  expect(first.nextCursor).toBeTruthy();

  const second = listUsagePage(db, { limit: 2, cursor: first.nextCursor });
  expect(second.records.map((record) => record.id)).toEqual(["usage-a"]);
  expect(second.nextCursor).toBeUndefined();
});

test("usage summaries aggregate in SQLite and suppress superseded child aggregates", () => {
  const db = database();
  insertUsage(db, usage({ id: "direct", totalTokens: 100, totalCostUsd: undefined }));
  insertUsage(
    db,
    usage({
      id: "child-detail",
      totalTokens: 40,
      metadata: {
        usageRelation: "child",
        usageKind: "child_request",
        childSessionId: "child-1",
      },
    }),
  );
  insertUsage(
    db,
    usage({
      id: "child-aggregate",
      scope: "run",
      totalTokens: 60,
      metadata: {
        usageRelation: "child",
        usageKind: "child_aggregate",
        childSessionId: "child-1",
        totalToolUseCount: 1,
      },
    }),
  );
  insertUsage(
    db,
    usage({
      id: "claude",
      sessionId: "session-2",
      hostId: "host-2",
      runtimeAdapter: "claude-code",
      model: "claude-test",
      totalTokens: 30,
    }),
  );

  const summary = summarizeUsage(db);
  expect(summary.totals.records).toBe(3);
  expect(summary.totals.totalTokens).toBe(170);
  expect(summary.directTotals.totalTokens).toBe(130);
  expect(summary.childTotals.totalTokens).toBe(40);
  expect(summary.hosts.map((row) => [row.id, row.totalTokens])).toEqual([
    ["host-1", 140],
    ["host-2", 30],
  ]);

  const filtered = summarizeUsage(db, { adapter: "claude-code", model: "claude-test" });
  expect(filtered.totals.records).toBe(1);
  expect(filtered.totals.totalTokens).toBe(30);
});

test("usage summaries combine exact boundary facts with full-day rollups", () => {
  const db = database();
  insertUsage(db, usage({ id: "day-1", timestamp: "2026-07-29T18:00:00.000Z", totalTokens: 10 }));
  insertUsage(db, usage({ id: "day-2", timestamp: "2026-07-30T12:00:00.000Z", totalTokens: 20 }));
  insertUsage(db, usage({ id: "day-3", timestamp: "2026-07-31T06:00:00.000Z", totalTokens: 30 }));

  const summary = summarizeUsage(db, {
    from: "2026-07-29T20:00:00.000Z",
    to: "2026-07-31T05:00:00.000Z",
  });
  expect(summary.totals.records).toBe(1);
  expect(summary.totals.totalTokens).toBe(20);
});

test("usage rollups move an updated record between day buckets", () => {
  const db = database();
  insertUsage(db, usage({ id: "moving", timestamp: "2026-07-29T18:00:00.000Z", totalTokens: 10 }));
  insertUsage(db, usage({ id: "moving", timestamp: "2026-07-31T06:00:00.000Z", totalTokens: 30 }));

  expect(summarizeUsage(db, { to: "2026-07-30T23:59:59.999Z" }).totals.records).toBe(0);
  expect(summarizeUsage(db).totals.totalTokens).toBe(30);
});
