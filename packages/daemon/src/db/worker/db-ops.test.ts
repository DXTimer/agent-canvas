import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type {
  AttentionItemRecord,
  NormalizedEventRecord,
  SessionStatus,
  SessionUsageRecord,
} from "@agent-canvas/shared";
import { listAttention, persistAttention } from "../../attention/store";
import { insertSession } from "../../sessions/store";
import { initializeDaemonDatabase } from "../schema";
import { runDbOp } from "./db-ops";

// `record_usage` fuses a check-then-insert that a single thread used to make
// atomic for free. These pin the decision the fusion exists to protect — that a
// duplicate id is reported as not-inserted rather than silently overwriting —
// and the rollup bookkeeping that rides along with the write.

function database() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  return db;
}

function usageRecord(overrides: Partial<SessionUsageRecord> = {}): SessionUsageRecord {
  return {
    id: "usage-1",
    sessionId: "session-1",
    hostId: "host-1",
    source: "manual",
    scope: "session",
    inputTokens: 10,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 5,
    reasoningOutputTokens: 0,
    totalTokens: 15,
    timestamp: "2026-08-20T10:00:00.000Z",
    ...overrides,
  };
}

/** The live path issues batches of one; unwrap so the assertions read the same. */
function first(result: unknown) {
  return (result as { inserted: boolean }[])[0];
}

function storedTokens(db: Database, id: string) {
  return (
    db.prepare("SELECT input_tokens FROM session_usage WHERE id = ?").get(id) as
      | { input_tokens: number }
      | undefined
  )?.input_tokens;
}

test("a new record is inserted and reported as inserted", () => {
  const db = database();
  expect(
    first(runDbOp(db, "record_usage_batch", { entries: [{ record: usageRecord() }] })),
  ).toEqual({
    inserted: true,
  });
  expect(storedTokens(db, "usage-1")).toBe(10);
  db.close();
});

test("a repeated id is refused rather than overwriting", () => {
  // The reason the pre-check had to travel with the insert: ingestors seed the
  // usage id from the provider's own event id, so the same id genuinely arrives
  // twice. The second report must not overwrite, and must say so, because the
  // caller emits an SSE delta only for a record it really wrote.
  const db = database();
  first(runDbOp(db, "record_usage_batch", { entries: [{ record: usageRecord() }] }));
  const result = first(
    runDbOp(db, "record_usage_batch", { entries: [{ record: usageRecord({ inputTokens: 999 }) }] }),
  );

  expect(result).toEqual({ inserted: false });
  expect(storedTokens(db, "usage-1")).toBe(10);
  db.close();
});

test("replaceExisting overwrites the stored record", () => {
  const db = database();
  first(runDbOp(db, "record_usage_batch", { entries: [{ record: usageRecord() }] }));
  const result = first(
    runDbOp(db, "record_usage_batch", {
      entries: [{ record: usageRecord({ inputTokens: 999 }), replaceExisting: true }],
    }),
  );

  expect(result).toEqual({ inserted: true });
  expect(storedTokens(db, "usage-1")).toBe(999);
  db.close();
});

test("the daily rollup is rebuilt with the write", () => {
  const db = database();
  first(runDbOp(db, "record_usage_batch", { entries: [{ record: usageRecord() }] }));
  runDbOp(db, "record_usage_batch", {
    entries: [{ record: usageRecord({ id: "usage-2", inputTokens: 7 }) }],
  });

  expect(
    db
      .prepare(
        "SELECT records, input_tokens FROM session_usage_daily_rollups WHERE bucket_day = ? AND session_id = ?",
      )
      .get("2026-08-20", "session-1"),
  ).toEqual({ records: 2, input_tokens: 17 });
  db.close();
});

test("moving a record to another day rebuilds the day it left as well as the one it joined", () => {
  // insertUsage reads the row's previous session/timestamp before overwriting
  // it precisely so the vacated bucket is recomputed too. Landing that read in
  // the same operation as the write is what keeps the two buckets consistent.
  const db = database();
  first(runDbOp(db, "record_usage_batch", { entries: [{ record: usageRecord() }] }));
  runDbOp(db, "record_usage_batch", {
    entries: [
      { record: usageRecord({ timestamp: "2026-08-21T10:00:00.000Z" }), replaceExisting: true },
    ],
  });

  const rows = db
    .prepare(
      "SELECT bucket_day, records FROM session_usage_daily_rollups WHERE session_id = ? ORDER BY bucket_day",
    )
    .all("session-1");
  expect(rows).toEqual([{ bucket_day: "2026-08-21", records: 1 }]);
  db.close();
});

test("insert_session_event appends the row with its dedupe hash", () => {
  // The hash travels to the worker with the insert; cross-source dedup matches
  // on it, so an event stored without one would be invisible to that check.
  const db = database();
  const event: NormalizedEventRecord = {
    id: "event-1",
    sessionId: "session-1",
    type: "progress",
    level: "info",
    summary: "step one",
    body: "details",
    timestamp: "2026-08-20T10:00:00.000Z",
  };
  runDbOp(db, "insert_session_event", { event });

  expect(
    db.prepare("SELECT id, summary, dedupe_hash FROM events WHERE id = ?").get("event-1"),
  ).toMatchObject({ id: "event-1", summary: "step one" });
  expect(
    (db.prepare("SELECT dedupe_hash AS h FROM events WHERE id = ?").get("event-1") as { h: string })
      .h,
  ).toMatch(/^[0-9a-f]{32}$/u);
  db.close();
});

test("skipIfRecorded refuses a row whose dedupe hash is already present", () => {
  // The authoritative boundary. The ingestor's pre-filter reads the main
  // connection and cannot see a row in flight to the worker, so this check —
  // inside the write transaction — is what makes a duplicate impossible rather
  // than unlikely.
  const db = database();
  const event: NormalizedEventRecord = {
    id: "event-1",
    sessionId: "session-1",
    type: "message",
    level: "info",
    summary: "Claude: hello",
    body: "hello there",
    timestamp: "2026-08-20T10:00:00.000Z",
  };
  expect(runDbOp(db, "insert_session_event", { event, skipIfRecorded: true })).toEqual({
    inserted: true,
  });
  // Same substance, different id: the hash matches, so it must not land.
  expect(
    runDbOp(db, "insert_session_event", {
      event: { ...event, id: "event-2" },
      skipIfRecorded: true,
    }),
  ).toEqual({ inserted: false });
  expect(
    (db.prepare("SELECT COUNT(*) AS total FROM events").get() as { total: number }).total,
  ).toBe(1);
  db.close();
});

test("without the flag an identical event still lands", () => {
  // Population parity is the whole constraint. Applied universally this would
  // silently swallow legitimate repeats — the same tool run twice with the same
  // arguments, a warning that recurs — which every other source relies on.
  const db = database();
  const event: NormalizedEventRecord = {
    id: "event-1",
    sessionId: "session-1",
    type: "tool_activity",
    level: "info",
    summary: "Ran ls",
    body: "same args",
    timestamp: "2026-08-20T10:00:00.000Z",
  };
  runDbOp(db, "insert_session_event", { event });
  runDbOp(db, "insert_session_event", { event: { ...event, id: "event-2" } });

  expect(
    (db.prepare("SELECT COUNT(*) AS total FROM events").get() as { total: number }).total,
  ).toBe(2);
  db.close();
});

test("skipIfRecorded scopes the check to one session", () => {
  const db = database();
  const event: NormalizedEventRecord = {
    id: "event-1",
    sessionId: "session-1",
    type: "message",
    level: "info",
    summary: "Claude: hello",
    timestamp: "2026-08-20T10:00:00.000Z",
  };
  runDbOp(db, "insert_session_event", { event, skipIfRecorded: true });
  // Identical substance in a DIFFERENT session is not a duplicate.
  expect(
    runDbOp(db, "insert_session_event", {
      event: { ...event, id: "event-2", sessionId: "session-2" },
      skipIfRecorded: true,
    }),
  ).toEqual({ inserted: true });
  db.close();
});

test("an unknown operation name is rejected", () => {
  const db = database();
  expect(() => runDbOp(db, "not_an_op", {})).toThrow("Unknown database operation: not_an_op");
  db.close();
});

// --- update_session_state / persist_attention -------------------------------
//
// The status transition and the resolution of the attention it invalidates are
// one operation because the pair is the behaviour: a session that finishes
// right after an approval must not keep a stale "NEEDS INPUT" badge.

function seededSession(db: Database, status: SessionStatus = "running") {
  insertSession(db, {
    id: "session-1",
    hostId: "host-1",
    contextId: "ctx-1",
    runtimeAdapter: "claude-code",
    status,
    title: "Work",
    prompt: "go",
    createdAt: "2026-08-20T09:00:00.000Z",
    updatedAt: "2026-08-20T09:00:00.000Z",
  });
  return db;
}

const openItem = (id: string): AttentionItemRecord => ({
  id,
  hostId: "host-1",
  sessionId: "session-1",
  type: "approval_needed",
  severity: "normal",
  title: "Approve the write",
  createdAt: "2026-08-20T09:30:00.000Z",
  state: "open",
});

test("a terminal status and the attention it invalidates are applied together", () => {
  const db = seededSession(database());
  persistAttention(db, openItem("attention-1"));

  const result = runDbOp(db, "update_session_state", {
    sessionId: "session-1",
    status: "finished",
    resolveAttention: true,
    updatedAt: "2026-08-20T10:00:00.000Z",
  }) as { updated: boolean; session?: { status: string }; resolvedAttention: unknown[] };

  expect(result.updated).toBe(true);
  // Returned from inside the transaction, which is what the caller emits from.
  expect(result.session?.status).toBe("finished");
  expect(result.resolvedAttention).toHaveLength(1);
  expect(listAttention(db, "session-1")[0]?.state).toBe("resolved");
  db.close();
});

test("a status that changes nothing reports not-updated and resolves nothing", () => {
  const db = seededSession(database(), "running");
  persistAttention(db, openItem("attention-1"));

  const result = runDbOp(db, "update_session_state", {
    sessionId: "session-1",
    status: "running",
    updatedAt: "2026-08-20T10:00:00.000Z",
  }) as { updated: boolean };

  expect(result.updated).toBe(false);
  // Untouched: no resolveAttention was asked for.
  expect(listAttention(db, "session-1")[0]?.state).toBe("open");
  db.close();
});

test("a matching status still counts as a transition when it reopens a disposition", () => {
  // The decide had to travel with the write precisely because of this case: it
  // depends on the stored disposition, so it cannot be made on the caller.
  const db = seededSession(database(), "running");
  db.prepare("UPDATE sessions SET disposition = 'done', disposition_at = ? WHERE id = ?").run(
    "2026-08-20T09:45:00.000Z",
    "session-1",
  );

  const result = runDbOp(db, "update_session_state", {
    sessionId: "session-1",
    status: "running",
    updatedAt: "2026-08-20T10:00:00.000Z",
  }) as { updated: boolean; session?: { disposition?: string } };

  expect(result.updated).toBe(true);
  expect(result.session?.disposition).toBe("open");
  db.close();
});

test("resolve-only leaves the status alone", () => {
  const db = seededSession(database(), "running");
  persistAttention(db, openItem("attention-1"));

  const result = runDbOp(db, "update_session_state", {
    sessionId: "session-1",
    resolveAttention: true,
    updatedAt: "2026-08-20T10:00:00.000Z",
  }) as { updated: boolean; resolvedAttention: unknown[] };

  expect(result.updated).toBe(false);
  expect(result.resolvedAttention).toHaveLength(1);
  expect(
    (db.prepare("SELECT status FROM sessions WHERE id = ?").get("session-1") as { status: string })
      .status,
  ).toBe("running");
  db.close();
});

test("already-resolved items are not resolved again", () => {
  const db = seededSession(database());
  persistAttention(db, {
    ...openItem("attention-1"),
    state: "resolved",
    resolvedAt: "2026-08-20T09:40:00.000Z",
  });

  const result = runDbOp(db, "update_session_state", {
    sessionId: "session-1",
    resolveAttention: true,
    updatedAt: "2026-08-20T10:00:00.000Z",
  }) as { resolvedAttention: unknown[] };

  // Only what this call actually changed comes back, so no duplicate delta.
  expect(result.resolvedAttention).toHaveLength(0);
  db.close();
});

test("persist_attention upserts on the stable id rather than duplicating", () => {
  const db = seededSession(database());
  runDbOp(db, "persist_attention", { item: openItem("attention-1") });
  runDbOp(db, "persist_attention", {
    item: { ...openItem("attention-1"), title: "Approve the second write" },
  });

  const items = listAttention(db, "session-1");
  expect(items).toHaveLength(1);
  expect(items[0]?.title).toBe("Approve the second write");
  db.close();
});

test("a batch inserts, skips and reports per record, in order", () => {
  const db = database();
  runDbOp(db, "record_usage_batch", { entries: [{ record: usageRecord({ id: "a" }) }] });

  const results = runDbOp(db, "record_usage_batch", {
    entries: [
      { record: usageRecord({ id: "a", inputTokens: 999 }) }, // already present -> skipped
      { record: usageRecord({ id: "b" }) },
      { record: usageRecord({ id: "c" }) },
    ],
  }) as { inserted: boolean }[];

  // Positional, so the caller can gate its raw appends and deltas per record.
  expect(results).toEqual([{ inserted: false }, { inserted: true }, { inserted: true }]);
  expect(storedTokens(db, "a")).toBe(10);
  expect(
    (db.prepare("SELECT COUNT(*) AS total FROM session_usage").get() as { total: number }).total,
  ).toBe(3);
  db.close();
});

test("a batch rebuilds a shared rollup bucket once, not once per record", () => {
  // The property that makes batching worth doing: rebuilding per record was
  // quadratic in batch size on a real database. Asserted by behaviour — the
  // bucket must reflect every record in the batch, from one rebuild.
  const db = database();
  runDbOp(db, "record_usage_batch", {
    entries: [
      { record: usageRecord({ id: "a", inputTokens: 1 }) },
      { record: usageRecord({ id: "b", inputTokens: 2 }) },
      { record: usageRecord({ id: "c", inputTokens: 4 }) },
    ],
  });

  expect(
    db
      .prepare(
        "SELECT records, input_tokens FROM session_usage_daily_rollups WHERE bucket_day = ? AND session_id = ?",
      )
      .get("2026-08-20", "session-1"),
  ).toEqual({ records: 3, input_tokens: 7 });
  db.close();
});

test("a batch spanning two days rebuilds both buckets", () => {
  const db = database();
  runDbOp(db, "record_usage_batch", {
    entries: [
      { record: usageRecord({ id: "a", timestamp: "2026-08-20T10:00:00.000Z" }) },
      { record: usageRecord({ id: "b", timestamp: "2026-08-21T10:00:00.000Z" }) },
    ],
  });

  expect(
    db
      .prepare(
        "SELECT bucket_day, records FROM session_usage_daily_rollups WHERE session_id = ? ORDER BY bucket_day",
      )
      .all("session-1"),
  ).toEqual([
    { bucket_day: "2026-08-20", records: 1 },
    { bucket_day: "2026-08-21", records: 1 },
  ]);
  db.close();
});

// A failed fleet fetch must not erase the last bootstrap that succeeded. The
// two statements differ only in their conflict clause, which is the whole
// reason they are two operations rather than one with a flag.

test("a failed bootstrap attempt keeps the last good one", () => {
  const db = database();
  runDbOp(db, "record_bootstrap_success", {
    hostId: "host-1",
    bootstrapJson: JSON.stringify({ version: 1, marker: "good" }),
    observedAt: "2026-08-31T00:00:00.000Z",
  });

  runDbOp(db, "record_bootstrap_failure", {
    hostId: "host-1",
    attemptedAt: "2026-08-31T00:01:00.000Z",
    error: "unreachable",
  });

  const row = db
    .prepare(
      "SELECT bootstrap_json, observed_at, last_attempt_at, error FROM fleet_bootstrap_cache WHERE host_id = ?",
    )
    .get("host-1") as Record<string, unknown>;
  expect(JSON.parse(String(row.bootstrap_json)).marker).toBe("good");
  expect(row.observed_at).toBe("2026-08-31T00:00:00.000Z");
  expect(row.last_attempt_at).toBe("2026-08-31T00:01:00.000Z");
  expect(row.error).toBe("unreachable");
  db.close();
});

test("a later success clears the recorded error", () => {
  const db = database();
  runDbOp(db, "record_bootstrap_failure", {
    hostId: "host-1",
    attemptedAt: "2026-08-31T00:00:00.000Z",
    error: "unreachable",
  });

  runDbOp(db, "record_bootstrap_success", {
    hostId: "host-1",
    bootstrapJson: JSON.stringify({ version: 1, marker: "recovered" }),
    observedAt: "2026-08-31T00:02:00.000Z",
  });

  const row = db
    .prepare("SELECT bootstrap_json, error FROM fleet_bootstrap_cache WHERE host_id = ?")
    .get("host-1") as Record<string, unknown>;
  expect(JSON.parse(String(row.bootstrap_json)).marker).toBe("recovered");
  expect(row.error).toBeNull();
  db.close();
});
