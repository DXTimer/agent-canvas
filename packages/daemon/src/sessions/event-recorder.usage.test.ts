import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { SessionRecord } from "@agent-canvas/shared";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { initializeDaemonDatabase } from "../db/schema";
import { createCodexJsonLineIngestor } from "../runtime/codex-json-line-ingestion";
import { listEvents, listUsage } from "./store";
import { createSessionEventRecorder, type EventRecorderDatabase } from "./event-recorder";

const session = (): SessionRecord => ({
  id: "session-1",
  hostId: "host-1",
  contextId: "ctx-1",
  runtimeAdapter: "codex-cli",
  status: "finished",
  title: "Historical work",
  prompt: "do it",
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:05:00.000Z",
});

test("Codex usage ingestion deduplicates repeated raw events and emits usage delta", () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  const db = sqlite as unknown as EventRecorderDatabase;
  const deltas: unknown[] = [];
  const record = session();
  const recorder = createSessionEventRecorder({
    db,
    client: createLoopbackDbClient(db),
    rawEventDir: mkdtempSync(join(tmpdir(), "agent-canvas-usage-")),
    getSession: (sessionId) => (sessionId === record.id ? record : undefined),
    emitDelta: (delta) => deltas.push(delta),
    createAttentionFromEventAsync: async () => undefined,
    now: () => "2026-07-01T00:00:00.000Z",
  });
  const ingestor = createCodexJsonLineIngestor({
    recordEvent: recorder.recordEvent,
    recordUsage: recorder.recordUsage,
  });
  const line = JSON.stringify({
    type: "turn.completed",
    usage: {
      input_tokens: 100,
      cached_input_tokens: 40,
      output_tokens: 20,
      reasoning_output_tokens: 5,
    },
  });

  ingestor.ingestCodexJsonLine("session-1", line);
  ingestor.ingestCodexJsonLine("session-1", line);

  const rows = listUsage(db, "session-1");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    hostId: "host-1",
    runtimeAdapter: "codex-cli",
    sessionTitle: "Historical work",
    sessionStatus: "finished",
  });
  expect(deltas.filter((delta) => isUsageDelta(delta))).toHaveLength(1);
});

test("usage ingestion can replace a live cumulative provider message", () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  const db = sqlite as unknown as EventRecorderDatabase;
  const deltas: unknown[] = [];
  const record = session();
  const recorder = createSessionEventRecorder({
    db,
    client: createLoopbackDbClient(db),
    rawEventDir: mkdtempSync(join(tmpdir(), "agent-canvas-usage-")),
    getSession: (sessionId) => (sessionId === record.id ? record : undefined),
    emitDelta: (delta) => deltas.push(delta),
    createAttentionFromEventAsync: async () => undefined,
    now: () => "2026-07-01T00:00:00.000Z",
  });
  const base = {
    source: "claude-code-transcript" as const,
    scope: "turn" as const,
    inputTokens: 2,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 100,
    cacheReadInputTokens: 200,
    cacheWriteInputTokens: 100,
    outputTokens: 5,
    reasoningOutputTokens: 0,
    totalTokens: 307,
    model: "claude-opus-4-8",
    metadata: { usageRelation: "child", childSessionId: "child-1" },
  };

  recorder.recordUsage("session-1", base, {
    idSeed: "claude-usage:session-1:assistant:msg-live",
    replaceExisting: true,
  });
  recorder.recordUsage(
    "session-1",
    { ...base, outputTokens: 80, totalTokens: 382 },
    {
      idSeed: "claude-usage:session-1:assistant:msg-live",
      replaceExisting: true,
    },
  );

  const rows = listUsage(db, "session-1");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ outputTokens: 80, totalTokens: 382 });
  expect(deltas.filter((delta) => isUsageDelta(delta))).toHaveLength(2);
});

function isUsageDelta(value: unknown) {
  return Boolean(
    value && typeof value === "object" && (value as { kind?: unknown }).kind === "usage",
  );
}

// `recordUsageAsync` is the variant the runtime-event ingest path uses. It
// differs from the synchronous one in exactly three observable ways, and these
// pin all three: the write goes through the worker op, the SSE delta is emitted
// only after that write resolves, and the raw line is appended after the row
// rather than before it.

function asyncRecorder(rawEventDir: string) {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  const db = sqlite as unknown as EventRecorderDatabase;
  const deltas: unknown[] = [];
  const record = session();
  const recorder = createSessionEventRecorder({
    db,
    client: createLoopbackDbClient(db),
    rawEventDir,
    getSession: (sessionId) => (sessionId === record.id ? record : undefined),
    emitDelta: (delta) => deltas.push(delta),
    createAttentionFromEventAsync: async () => undefined,
    now: () => "2026-07-01T00:00:00.000Z",
  });
  return { recorder, deltas, sqlite };
}

const usagePayload = {
  source: "codex-cli-json",
  scope: "session",
  inputTokens: 12,
  cachedInputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 3,
  reasoningOutputTokens: 0,
  totalTokens: 15,
} as const;

test("recordUsageAsync writes the row and emits exactly one usage delta", async () => {
  const { recorder, deltas, sqlite } = asyncRecorder(
    mkdtempSync(join(tmpdir(), "agent-canvas-usage-async-")),
  );

  const written = await recorder.recordUsageAsync("session-1", usagePayload, { idSeed: "usage-1" });

  expect(written?.id).toBe("usage-1");
  expect(listUsage(sqlite, "session-1")).toHaveLength(1);
  expect(deltas).toHaveLength(1);
  sqlite.close();
});

test("recordUsageAsync emits no delta for an id already recorded", async () => {
  // The duplicate must stay invisible downstream: a client that already folded
  // in this usage must not be told about it a second time.
  const { recorder, deltas, sqlite } = asyncRecorder(
    mkdtempSync(join(tmpdir(), "agent-canvas-usage-async-")),
  );

  await recorder.recordUsageAsync("session-1", usagePayload, { idSeed: "usage-1" });
  const second = await recorder.recordUsageAsync(
    "session-1",
    { ...usagePayload, inputTokens: 999 },
    { idSeed: "usage-1" },
  );

  expect(second).toBeUndefined();
  expect(deltas).toHaveLength(1);
  expect(listUsage(sqlite, "session-1")[0]?.inputTokens).toBe(12);
  sqlite.close();
});

test("recordUsageAsync appends a raw line only for a record it actually wrote", async () => {
  const rawEventDir = mkdtempSync(join(tmpdir(), "agent-canvas-usage-async-"));
  const { recorder, sqlite } = asyncRecorder(rawEventDir);

  await recorder.recordUsageAsync("session-1", usagePayload, {
    idSeed: "usage-1",
    raw: { line: 1 },
  });
  // Same id: rejected by the fused pre-check, so it must leave no raw trace.
  await recorder.recordUsageAsync("session-1", usagePayload, {
    idSeed: "usage-1",
    raw: { line: 2 },
  });

  const written = readFileSync(join(rawEventDir, "session-1.usage.jsonl"), "utf8")
    .trim()
    .split("\n");
  expect(written).toHaveLength(1);
  expect(written[0]).toContain('"line":1');
  sqlite.close();
});

test("recordEventAsync runs its side effects after the row is durable, in order", async () => {
  // The tail deliberately stays on the main thread. What must hold is that none
  // of it runs before the insert resolves, and that the delta still precedes
  // attention creation — the order a client's timeline depends on.
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  const db = sqlite as unknown as EventRecorderDatabase;
  const order: string[] = [];
  const record = session();
  const recorder = createSessionEventRecorder({
    db,
    client: createLoopbackDbClient(db),
    rawEventDir: mkdtempSync(join(tmpdir(), "agent-canvas-event-async-")),
    getSession: (sessionId) => (sessionId === record.id ? record : undefined),
    emitDelta: () => {
      order.push(`delta:rows=${listEvents(sqlite, "session-1").length}`);
    },
    // The async tail uses this one; it is awaited, so its position in `order`
    // is the assertion that the tail runs in sequence rather than racing.
    createAttentionFromEventAsync: async () => {
      order.push("attention");
    },
    now: () => "2026-07-01T00:00:00.000Z",
  });

  await recorder.recordEvent("session-1", "progress", "step one");
  // Coarse historical lifecycle records are audit data, with no runtime actions.
  await recorder.recordEvent("session-1", "session_finished", "done");

  expect(order).toEqual([
    // The row is already visible when the delta is emitted — persist, then emit.
    "delta:rows=1",
    "attention",
    "delta:rows=2",
    "attention",
  ]);
  sqlite.close();
});
