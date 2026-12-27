import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type {
  AttentionItemRecord,
  NormalizedEventRecord,
  RuntimeEvent,
} from "@agent-canvas/shared";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { listAttention, persistAttention } from "../attention/store";
import { initializeDaemonDatabase } from "../db/schema";
import { createSessionEventRecorder, type EventRecorderDatabase } from "../sessions/event-recorder";
import { listEvents, listRecentEvents } from "../sessions/store";
import {
  limitRuntimeEvent,
  limitUtf8Text,
  runtimeEventBytes,
  RUNTIME_EVENT_MAX_BYTES,
  TRANSPORT_TEXT_LIMITS,
} from "./payload-limits";

const encoder = new TextEncoder();
const hugeText = "terminal output 🧪\n".repeat(2_000);

test("admission transport preserves native message phase within its bounded shape", () => {
  for (const messagePhase of ["commentary", "final_answer"] as const) {
    const event = limitRuntimeEvent({
      sessionId: "s",
      providerInstanceId: "codex",
      providerKind: "codex-cli",
      timestamp: "now",
      type: "message_chunk",
      role: "assistant",
      text: hugeText,
      contentMode: "snapshot",
      messagePhase,
    });
    expect(event).toMatchObject({ type: "message_chunk", messagePhase });
    expect(runtimeEventBytes(event)).toBeLessThan(RUNTIME_EVENT_MAX_BYTES);
  }
});

test("provider observations retain their correlation and bound diagnostic text", () => {
  const bounded = limitRuntimeEvent({
    sessionId: "s",
    providerInstanceId: "claude",
    providerKind: "claude-code",
    timestamp: "2026-09-30T00:00:00Z",
    type: "runtime_observation",
    source: "claude-hooks",
    attention: { id: "question-1", kind: "input", state: "waiting" },
    reason: hugeText,
  });
  expect(bounded).toMatchObject({
    type: "runtime_observation",
    source: "claude-hooks",
    attention: { id: "question-1", kind: "input", state: "waiting" },
  });
  expect(runtimeEventBytes(bounded)).toBeLessThan(RUNTIME_EVENT_MAX_BYTES);
});

test("bounded provider input preserves structured question identities for native answers", () => {
  const bounded = limitRuntimeEvent({
    sessionId: "worker",
    providerInstanceId: "codex",
    providerKind: "codex-cli",
    timestamp: "now",
    type: "user_input_request",
    requestId: "native-input",
    prompt: "Choose release settings",
    questions: [
      {
        id: "channel",
        header: "Channel",
        question: "Which channel?",
        options: [{ label: "Stable", description: "Release" }],
      },
      { id: "region", header: "Region", question: "Which region?" },
    ],
  });
  expect(bounded).toMatchObject({
    questions: [
      {
        id: "channel",
        header: "Channel",
        question: "Which channel?",
        options: [{ label: "Stable", description: "Release" }],
      },
      { id: "region", header: "Region", question: "Which region?" },
    ],
  });
});

test("hook lifecycle transport retains bounded metadata without native command or output", () => {
  const native = {
    sessionId: "s",
    providerInstanceId: "claude",
    providerKind: "claude-code" as const,
    timestamp: "2026-09-20T00:00:00Z",
    type: "hook_activity" as const,
    hookId: "native-hook",
    eventName: "Stop".repeat(1000),
    status: "failed" as const,
    exitCode: 1,
    command: "PRIVATE COMMAND",
    stdout: "PRIVATE OUTPUT",
    stderr: "PRIVATE ERROR",
  };
  const event = limitRuntimeEvent(native);
  expect(event).toMatchObject({
    type: "hook_activity",
    hookId: "native-hook",
    status: "failed",
    exitCode: 1,
  });
  expect(JSON.stringify(event)).not.toContain("PRIVATE");
  expect(event.type === "hook_activity" && Buffer.byteLength(event.eventName)).toBeLessThanOrEqual(
    128,
  );
});

test("transport preserves async question lifecycle and exact structured submission provenance", () => {
  const event: RuntimeEvent = {
    sessionId: "s",
    providerInstanceId: "codex",
    providerKind: "codex-cli",
    timestamp: "2026-09-20T00:00:00Z",
    eventId: "event",
    threadId: "child",
    turnId: "turn",
    itemId: "item",
    parentThreadId: "root",
    parentTurnId: "parent-turn",
    submissionId: "submission",
    type: "user_input_request",
    requestId: "codex-async:thread:item",
    responseMode: "message",
    prompt: "Choose a path",
    questions: [{ id: "choice", header: "Path", question: "Which path?" }],
  };
  expect(limitRuntimeEvent(event)).toEqual(event);
});

test("terminal snapshots preserve exact text or explicit empty authority, never a truncated result", () => {
  const base = {
    sessionId: "s1",
    providerInstanceId: "claude-sdk",
    providerKind: "claude-code" as const,
    timestamp: "2026-09-12T10:23:34.002Z",
    type: "turn_finished" as const,
    stopReason: "end_turn",
  };
  const report =
    '<workflow-result>{"version":1,"status":"succeeded","summary":"done","outputs":{}}</workflow-result>';
  expect(limitRuntimeEvent({ ...base, assistantTextSnapshot: report })).toEqual({
    ...base,
    assistantTextSnapshot: report,
  });
  expect(limitRuntimeEvent(base)).not.toHaveProperty("assistantTextSnapshot");
  for (const text of [
    report + "x".repeat(RUNTIME_EVENT_MAX_BYTES),
    report + "\u0000".repeat(12_000),
    report + "🧪".repeat(20_000),
  ]) {
    const bounded = limitRuntimeEvent({ ...base, assistantTextSnapshot: text });
    expect(bounded).toMatchObject({
      type: "turn_finished",
      stopReason: "end_turn",
      assistantTextSnapshot: "",
      level: "warning",
    });
    expect(runtimeEventBytes(bounded)).toBeLessThanOrEqual(RUNTIME_EVENT_MAX_BYTES);
    expect(limitRuntimeEvent(bounded)).toEqual(bounded);
  }
});

test("transport limiting preserves child-message provenance, including bounded long IDs", () => {
  for (const parentToolUseId of ["child-task", "子".repeat(1000)]) {
    const bounded = limitRuntimeEvent({
      sessionId: "s1",
      providerInstanceId: "claude-sdk",
      providerKind: "claude-code",
      timestamp: "2026-09-12T10:23:34.002Z",
      type: "message_chunk",
      role: "assistant",
      parentToolUseId,
      text: "child report",
    });
    expect(bounded).toHaveProperty("parentToolUseId", limitUtf8Text(parentToolUseId, 512));
    expect(runtimeEventBytes(bounded)).toBeLessThanOrEqual(RUNTIME_EVENT_MAX_BYTES);
  }
});

test("UTF-8 text limits do not split multi-byte characters", async () => {
  const bounded = limitUtf8Text("🧪".repeat(100), 31);
  expect(encoder.encode(bounded).byteLength).toBeLessThanOrEqual(31);
  expect(bounded).not.toContain("�");
});

test("runtime tool payloads are schema-aware and hard byte bounded", async () => {
  const event: RuntimeEvent = {
    sessionId: "session-1",
    providerInstanceId: "codex-cli",
    providerKind: "codex-cli",
    timestamp: "2026-08-06T00:00:00.000Z",
    type: "tool_call",
    toolCallId: "tool-1",
    name: "exec_command",
    status: "completed",
    input: { cmd: "bun test", context: hugeText },
    output: { stdout: hugeText, exitCode: 0 },
  };

  const bounded = limitRuntimeEvent(event);
  expect(bounded.type).toBe("tool_call");
  expect(runtimeEventBytes(bounded)).toBeLessThanOrEqual(RUNTIME_EVENT_MAX_BYTES);
  if (bounded.type !== "tool_call") throw new Error("tool event kind was not preserved");
  expect(bounded.name).toBe("exec_command");
  expect(bounded.status).toBe("completed");
  expect(bounded.input).toMatchObject({ truncated: true });
  expect(bounded.output).toMatchObject({ truncated: true });
});

test("runtime approval details retain multiline evidence within the transport cap", async () => {
  const event: RuntimeEvent = {
    sessionId: "session-1",
    providerInstanceId: "claude-code",
    providerKind: "claude-code",
    timestamp: "2026-08-06T00:00:00.000Z",
    type: "approval_request",
    requestId: "approval-1",
    tool: "Bash",
    detail: { command: hugeText, description: "Run the focused tests" },
  };

  const bounded = limitRuntimeEvent(event);
  expect(runtimeEventBytes(bounded)).toBeLessThanOrEqual(RUNTIME_EVENT_MAX_BYTES);
  expect(bounded.type).toBe("approval_request");
  if (bounded.type !== "approval_request") throw new Error("approval kind was not preserved");
  expect(bounded.detail).toMatchObject({ truncated: true });
});

test("event recording bounds normalized payloads while retaining full raw evidence", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  const rawEventDir = mkdtempSync(join(tmpdir(), "agent-canvas-event-limits-"));
  const emitted: NormalizedEventRecord[] = [];
  const attentionInputs: NormalizedEventRecord[] = [];
  const recorder = createSessionEventRecorder({
    db: sqlite as unknown as EventRecorderDatabase,
    client: createLoopbackDbClient(sqlite),
    rawEventDir,
    getSession: () => undefined,
    emitDelta: (delta) => {
      if (delta.kind === "event") emitted.push(delta.event);
    },
    createAttentionFromEventAsync: async (event: NormalizedEventRecord) => {
      attentionInputs.push(event);
    },
    now: () => "2026-07-13T00:00:00.000Z",
  });

  const event = await recorder.recordEvent("session-1", "question", hugeText, {
    body: hugeText,
    raw: { fullTerminalOutput: hugeText },
  });
  const persisted = listEvents(sqlite)[0];

  // `recordEvent` returns undefined only when a dedupe check rejects the row;
  // none of these call sites asks for one.
  for (const candidate of [event!, persisted, emitted[0], attentionInputs[0]]) {
    expect(encoder.encode(candidate.summary).byteLength).toBeLessThanOrEqual(
      TRANSPORT_TEXT_LIMITS.eventSummaryBytes,
    );
    expect(encoder.encode(candidate.body ?? "").byteLength).toBeLessThanOrEqual(
      TRANSPORT_TEXT_LIMITS.eventBodyBytes,
    );
    expect(candidate.rawRef).toBe(event!.rawRef);
  }
  const rawRecord = JSON.parse(readFileSync(event!.rawRef!, "utf8").trim()) as {
    value: { fullTerminalOutput: string };
  };
  expect(rawRecord.value.fullTerminalOutput).toBe(hugeText);
});

test("attention writes and historical reads are transport bounded", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  const base: AttentionItemRecord = {
    id: "bounded-write",
    hostId: "host-1",
    sessionId: "session-1",
    type: "question",
    severity: "normal",
    title: hugeText,
    body: hugeText,
    createdAt: "2026-07-13T00:00:00.000Z",
    state: "open",
  };
  persistAttention(sqlite, base);
  sqlite
    .prepare(
      `INSERT INTO attention_items
       (id, host_id, session_id, type, severity, title, body, created_at, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "historical-oversize",
      base.hostId,
      base.sessionId ?? null,
      base.type,
      base.severity,
      hugeText,
      hugeText,
      base.createdAt,
      base.state,
    );

  const rawWritten = sqlite
    .prepare("SELECT title, body FROM attention_items WHERE id = ?")
    .get(base.id) as { title: string; body: string };
  expect(encoder.encode(rawWritten.title).byteLength).toBeLessThanOrEqual(
    TRANSPORT_TEXT_LIMITS.attentionTitleBytes,
  );
  expect(encoder.encode(rawWritten.body).byteLength).toBeLessThanOrEqual(
    TRANSPORT_TEXT_LIMITS.attentionBodyBytes,
  );

  const historical = listAttention(sqlite).find((item) => item.id === "historical-oversize")!;
  expect(encoder.encode(historical.title).byteLength).toBeLessThanOrEqual(
    TRANSPORT_TEXT_LIMITS.attentionTitleBytes,
  );
  expect(encoder.encode(historical.body ?? "").byteLength).toBeLessThanOrEqual(
    TRANSPORT_TEXT_LIMITS.attentionBodyBytes,
  );
});

test("snapshot event selection caps each live session and excludes orphan history", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  const insert = sqlite.prepare(
    `INSERT INTO events (id, session_id, type, level, summary, timestamp)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const [id, sessionId, timestamp] of [
    ["a-1", "session-a", "2026-07-13T00:00:01.000Z"],
    ["a-2", "session-a", "2026-07-13T00:00:02.000Z"],
    ["a-3", "session-a", "2026-07-13T00:00:03.000Z"],
    ["b-1", "session-b", "2026-07-13T00:00:01.000Z"],
    ["orphan", "deleted-session", "2026-07-13T00:00:04.000Z"],
  ]) {
    insert.run(id, sessionId, "progress", "info", id, timestamp);
  }

  expect(listRecentEvents(sqlite, ["session-a", "session-b"], 2).map((event) => event.id)).toEqual([
    "b-1",
    "a-2",
    "a-3",
  ]);
});
