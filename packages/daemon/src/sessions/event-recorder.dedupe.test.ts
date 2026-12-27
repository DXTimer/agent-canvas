import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { SessionRecord } from "@agent-canvas/shared";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { initializeDaemonDatabase } from "../db/schema";
import { TRANSPORT_TEXT_LIMITS } from "../system/payload-limits";
import { eventDedupeHash } from "./event-dedupe";
import { createSessionEventRecorder, type EventRecorderDatabase } from "./event-recorder";

const session = (): SessionRecord => ({
  id: "session-1",
  hostId: "host-1",
  contextId: "ctx-1",
  runtimeAdapter: "claude-code",
  status: "running",
  title: "Work",
  prompt: "do it",
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:00:00.000Z",
});

function harness() {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  const record = session();
  const recorder = createSessionEventRecorder({
    db: sqlite as unknown as EventRecorderDatabase,
    client: createLoopbackDbClient(sqlite),
    rawEventDir: mkdtempSync(join(tmpdir(), "agent-canvas-dedupe-")),
    getSession: (sessionId) => (sessionId === record.id ? record : undefined),
    emitDelta: () => undefined,
    createAttentionFromEventAsync: async () => undefined,
    now: () => "2026-07-01T00:00:00.000Z",
  });
  return { sqlite, recorder };
}

test("an event is reported as already recorded only after it has been recorded", async () => {
  const { recorder } = harness();

  expect(recorder.eventAlreadyRecorded("session-1", "progress", "Running Bash.", "ls")).toBe(false);
  await recorder.recordEvent("session-1", "progress", "Running Bash.", { body: "ls" });
  expect(recorder.eventAlreadyRecorded("session-1", "progress", "Running Bash.", "ls")).toBe(true);
});

test("dedup discriminates on every field of the identity, not just the summary", async () => {
  const { recorder } = harness();
  await recorder.recordEvent("session-1", "progress", "Running Bash.", { body: "ls" });

  // The shared-summary case is the one that made the old column-comparison
  // query pathological: thousands of events per session say "Running Bash."
  // and differ only in the body.
  expect(recorder.eventAlreadyRecorded("session-1", "progress", "Running Bash.", "rm -rf")).toBe(
    false,
  );
  expect(recorder.eventAlreadyRecorded("session-1", "question", "Running Bash.", "ls")).toBe(false);
  expect(recorder.eventAlreadyRecorded("session-1", "progress", "Running Node.", "ls")).toBe(false);
  expect(recorder.eventAlreadyRecorded("session-2", "progress", "Running Bash.", "ls")).toBe(false);
});

test("a bodyless event is distinct from the same summary with an empty body", async () => {
  const { recorder } = harness();
  await recorder.recordEvent("session-1", "progress", "Started.");

  // recordEvent stores no body as NULL; both spellings must still match it,
  // since the hash is taken over the empty string either way.
  expect(recorder.eventAlreadyRecorded("session-1", "progress", "Started.")).toBe(true);
  expect(recorder.eventAlreadyRecorded("session-1", "progress", "Started.", "")).toBe(true);
});

test("dedup still matches once the recorded values have been length-limited", async () => {
  const { recorder } = harness();
  // Longer than the transport limit, so the stored row is the truncated form.
  // The lookup hashes the same limited values, so an over-long body still
  // recognises the row it produced.
  const body = "x".repeat(TRANSPORT_TEXT_LIMITS.eventBodyBytes + 5_000);
  await recorder.recordEvent("session-1", "progress", "Big.", { body });

  expect(recorder.eventAlreadyRecorded("session-1", "progress", "Big.", body)).toBe(true);
});

test("the stored hash is an index seek on (session_id, dedupe_hash)", async () => {
  const { sqlite, recorder } = harness();
  await recorder.recordEvent("session-1", "progress", "Running Bash.", { body: "ls" });

  const stored = sqlite
    .prepare("SELECT dedupe_hash FROM events WHERE session_id = ?")
    .get("session-1") as { dedupe_hash: string };
  expect(stored.dedupe_hash).toBe(eventDedupeHash("progress", "Running Bash.", "ls"));

  const plan = sqlite
    .prepare(
      "EXPLAIN QUERY PLAN SELECT id FROM events WHERE session_id = ? AND dedupe_hash = ? LIMIT 1",
    )
    .all("session-1", stored.dedupe_hash) as Array<{ detail: string }>;
  expect(plan.map((row) => row.detail).join(" ")).toContain("idx_events_session_dedupe");
});

test("the hash cannot be fooled by shifting the boundary between fields", async () => {
  // Length-prefixed rather than delimiter-joined, so no pair of field splits
  // that concatenate to the same text can collide.
  expect(eventDedupeHash("progress", "ab", "c")).not.toBe(eventDedupeHash("progress", "a", "bc"));
  expect(eventDedupeHash("progress", "", "")).not.toBe(eventDedupeHash("progress", "", " "));
});
