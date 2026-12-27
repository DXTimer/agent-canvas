import { describe, expect, test } from "bun:test";
import type {
  EventLevel,
  NormalizedEventType,
  RuntimeEvent,
  RuntimeEventBase,
  SessionStatus,
} from "@agent-canvas/shared";
import { inferPtyEventType, prepareTerminalText } from "../../terminal/text";
import type { ClaudeHookRecord } from "../../terminal/claude-hook-events";
import {
  mapClaudeHookRecord,
  mapCodexJsonEvent,
  mapPtyText,
  type RuntimeEventEnvelope,
} from "./runtime-event-mappers";
import { projectRuntimeEvent } from "./normalized-event-projection";

const base: RuntimeEventBase = {
  sessionId: "s1",
  providerInstanceId: "p1",
  providerKind: "claude-code",
  timestamp: "2026-07-04T00:00:00.000Z",
};

const envelope: RuntimeEventEnvelope = base;

test("a failed Stop hook remains progress rather than ending the native turn or session", () => {
  expect(
    projectRuntimeEvent({
      ...base,
      type: "hook_activity",
      hookId: "h",
      eventName: "Stop",
      status: "failed",
      exitCode: 1,
    }),
  ).toMatchObject({
    type: "progress",
    level: "warning",
    summary: "Stop hook failed.",
    body: "Exit code: 1",
  });
});

test("child completion and output remain activity instead of root session lifecycle", () => {
  for (const event of [
    {
      ...base,
      type: "turn_finished" as const,
      parentThreadId: "root",
      threadId: "child",
      stopReason: "session_finished",
    },
    {
      ...base,
      type: "session_status" as const,
      parentThreadId: "root",
      threadId: "child",
      status: "failed" as const,
    },
    {
      ...base,
      type: "error" as const,
      parentThreadId: "root",
      threadId: "child",
      message: "Child failed",
      fatal: true,
    },
  ])
    expect(projectRuntimeEvent(event)?.type).toBe("progress");
  expect(
    projectRuntimeEvent({
      ...base,
      type: "message_chunk",
      role: "assistant",
      parentThreadId: "root",
      threadId: "child",
      text: "child result",
    }),
  ).toMatchObject({ type: "tool_activity", body: "child result" });
});

function projectPrimary(events: RuntimeEvent[]) {
  for (const event of events) {
    const projected = projectRuntimeEvent(event);
    if (projected) return projected;
  }
  return null;
}

describe("projectRuntimeEvent — per-variant projection", () => {
  test("turn_started -> progress", () => {
    expect(projectRuntimeEvent({ ...base, type: "turn_started", turnId: "t1" })).toMatchObject({
      type: "progress",
      level: "info",
    });
  });

  test("message_chunk -> message", () => {
    expect(
      projectRuntimeEvent({ ...base, type: "message_chunk", role: "assistant", text: "hi" }),
    ).toMatchObject({ type: "message", level: "info", body: "hi" });
  });

  test("tool_call -> tool_activity", () => {
    expect(
      projectRuntimeEvent({
        ...base,
        type: "tool_call",
        toolCallId: "c1",
        name: "Bash",
        status: "completed",
      }),
    ).toMatchObject({ type: "tool_activity", level: "info" });
  });

  test("approval_request -> approval_needed (warning)", () => {
    expect(
      projectRuntimeEvent({
        ...base,
        type: "approval_request",
        requestId: "r1",
        tool: "Bash",
      }),
    ).toMatchObject({ type: "approval_needed", level: "warning" });
  });

  test("user_input_request -> question", () => {
    expect(
      projectRuntimeEvent({
        ...base,
        type: "user_input_request",
        requestId: "r1",
        prompt: "Which branch?",
      }),
    ).toMatchObject({ type: "question", level: "info", summary: "Which branch?" });
  });

  test("file_changed -> file_changed", () => {
    expect(
      projectRuntimeEvent({
        ...base,
        type: "file_changed",
        path: "a.ts",
        changeKind: "modified",
      }),
    ).toMatchObject({ type: "file_changed", level: "info", body: "a.ts" });
  });

  test("child_work_status -> provider work progress", () => {
    expect(
      projectRuntimeEvent({
        ...base,
        type: "child_work_status",
        workId: "agent-1",
        workKind: "subagent",
        status: "in_progress",
        label: "code-review",
      }),
    ).toMatchObject({
      type: "progress",
      level: "info",
      summary: "code-review started.",
      body: "agent-1",
    });
  });

  test("turn_finished -> turn_finished (non-terminal reason)", () => {
    expect(
      projectRuntimeEvent({ ...base, type: "turn_finished", stopReason: "completed" }),
    ).toMatchObject({ type: "turn_finished", level: "info" });
  });

  test("turn_finished -> session_finished (terminal reason)", () => {
    expect(
      projectRuntimeEvent({ ...base, type: "turn_finished", stopReason: "session_finished" }),
    ).toMatchObject({ type: "session_finished", level: "info" });
  });

  test("error -> session_failed (error level)", () => {
    expect(
      projectRuntimeEvent({ ...base, type: "error", message: "boom", fatal: true }),
    ).toMatchObject({ type: "session_failed", level: "error", summary: "boom" });
  });

  test("notice -> progress (info)", () => {
    expect(projectRuntimeEvent({ ...base, type: "notice", text: "boot log" })).toMatchObject({
      type: "progress",
      level: "info",
      summary: "boot log",
      body: "boot log",
    });
  });

  test("envelope level hint overrides the variant default level", () => {
    // A PTY-sourced notice/approval carries a text-derived level; the projection
    // must honour it rather than the variant default (progress -> info here).
    expect(
      projectRuntimeEvent({ ...base, level: "warning", type: "notice", text: "error line" }),
    ).toMatchObject({ type: "progress", level: "warning" });
  });

  test("usage, legacy plans, and exact harness outputs project to null", () => {
    expect(
      projectRuntimeEvent({
        ...base,
        type: "usage",
        usage: {
          id: "u1",
          sessionId: "s1",
          source: "codex-cli-json",
          scope: "turn",
          inputTokens: 1,
          cachedInputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 1,
          reasoningOutputTokens: 0,
          totalTokens: 2,
          timestamp: base.timestamp,
        },
      }),
    ).toBeNull();
    expect(projectRuntimeEvent({ ...base, type: "plan", entries: [] })).toBeNull();
    expect(
      projectRuntimeEvent({
        ...base,
        type: "claude_task",
        toolUseId: "task-create-1",
        operation: "create",
        task: { taskId: "1", subject: "Inspect", status: "pending" },
      }),
    ).toBeNull();
    expect(
      projectRuntimeEvent({
        ...base,
        type: "codex_turn_plan",
        threadId: "thread-1",
        turnId: "turn-1",
        plan: [{ step: "Inspect", status: "inProgress" }],
      }),
    ).toBeNull();
  });

  test("propagates rawRef when present", () => {
    expect(
      projectRuntimeEvent({
        ...base,
        rawRef: "/raw/s1.jsonl",
        type: "turn_started",
        turnId: "t1",
      }),
    ).toMatchObject({ rawRef: "/raw/s1.jsonl" });
  });
});

describe("projectRuntimeEvent — session_status lifecycle mapping", () => {
  const cases: [SessionStatus, string | null, string | null][] = [
    ["finished", "session_finished", "info"],
    ["failed", "session_failed", "error"],
    ["stopped", "session_stopped", "info"],
    ["stopping", null, null],
    ["running", null, null],
    ["created", null, null],
    ["needs_attention", null, null],
    ["archived", null, null],
  ];

  for (const [status, expectedType, expectedLevel] of cases) {
    test(`${status} -> ${expectedType ?? "null"}`, () => {
      const projected = projectRuntimeEvent({ ...base, type: "session_status", status });
      if (expectedType === null) {
        expect(projected).toBeNull();
      } else {
        expect(projected?.type).toBe(expectedType as never);
        expect(projected?.level).toBe(expectedLevel as never);
      }
    });
  }
});

// Coarse-type contract: a provider-native source event, run through
// (mapper -> projection), must yield these exact NormalizedEventType + level
// values — the fields the live UI and attention pipeline key off. These are
// pinned to explicit expectations (the mapper + projection ARE the spec now that
// the old direct normalizers are deleted).

describe("projectRuntimeEvent — Codex JSON coarse-type projection", () => {
  const codexCases: [Record<string, unknown>, NormalizedEventType, EventLevel][] = [
    [
      { type: "item.completed", item: { type: "command_execution", command: "ls", exit_code: 0 } },
      "tool_activity",
      "info",
    ],
    [
      { type: "item.completed", item: { type: "file_change", path: "a.ts", change: "modified" } },
      "file_changed",
      "info",
    ],
    [{ type: "item.completed", item: { type: "message", text: "done" } }, "message", "info"],
    [{ type: "turn.started", turn_id: "t1" }, "progress", "info"],
    [
      { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
      "turn_finished",
      "info",
    ],
    [{ type: "error", message: "boom" }, "session_failed", "error"],
  ];

  for (const [source, expectedType, expectedLevel] of codexCases) {
    test(`${expectedType} for ${JSON.stringify(source).slice(0, 60)}`, () => {
      const projected = projectPrimary(mapCodexJsonEvent(source, envelope));
      expect(projected).not.toBeNull();
      expect(projected!.type).toBe(expectedType);
      expect(projected!.level).toBe(expectedLevel);
    });
  }
});

describe("projectRuntimeEvent — Claude hook coarse-type projection", () => {
  const claudeCases: [ClaudeHookRecord, NormalizedEventType, EventLevel][] = [
    // UserPromptSubmit now opens a turn (turn_started, projecting to progress)
    // BEFORE the user message_chunk, so `progress` is the primary projection —
    // consistent with the ACP/Codex turn.started projection. The message record
    // is still produced (asserted separately below).
    [{ input: { hook_event_name: "UserPromptSubmit", prompt: "hi" } }, "progress", "info"],
    [
      { input: { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu_1" } },
      "tool_activity",
      "info",
    ],
    [
      { input: { hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "tu_1" } },
      "tool_activity",
      "info",
    ],
    [{ input: { hook_event_name: "FileChanged", file_path: "/x/a.ts" } }, "file_changed", "info"],
    // Lifecycle/unknown hooks project to progress/info (via `notice`) so nothing
    // is dropped now that the projection is the sole record producer.
    [
      { input: { hook_event_name: "SessionStart", transcript_path: "/t.jsonl" } },
      "progress",
      "info",
    ],
    [{ input: { hook_event_name: "SessionEnd", reason: "clear" } }, "progress", "info"],
    [{ input: { hook_event_name: "PreCompact" } }, "progress", "info"],
  ];

  for (const [source, expectedType, expectedLevel] of claudeCases) {
    test(`${expectedType} for ${String(source.input?.hook_event_name)}`, () => {
      const projected = projectPrimary(mapClaudeHookRecord(source, envelope));
      expect(projected).not.toBeNull();
      expect(projected!.type).toBe(expectedType);
      expect(projected!.level).toBe(expectedLevel);
    });
  }

  test("UserPromptSubmit records its boundary while the native transcript owns prompt text", () => {
    const projected = mapClaudeHookRecord(
      { input: { hook_event_name: "UserPromptSubmit", prompt: "hi" } },
      envelope,
    )
      .map(projectRuntimeEvent)
      .filter((record): record is NonNullable<typeof record> => record !== null);
    const message = projected.find((record) => record.type === "message");
    expect(message).toBeUndefined();
    expect(projected.map((record) => record.type)).toEqual(["progress"]);
  });

  test("PTY permission observations do not project an actionable RPC approval", () => {
    const events = mapClaudeHookRecord(
      { input: { hook_event_name: "PermissionRequest", tool_name: "Bash", file_path: "/x" } },
      envelope,
    );
    expect(events.map(projectRuntimeEvent)).toEqual([null]);
  });

  test("Stop projects to a review-ready session-continuing turn boundary", () => {
    const projected = projectPrimary(
      mapClaudeHookRecord({ input: { hook_event_name: "Stop" } }, envelope),
    );
    expect(projected).not.toBeNull();
    expect(projected!.type).toBe("turn_finished");
  });
});

// The legacy PTY terminal recorder used `type = inferPtyEventType(chunk)` and
// `level = "error" in chunk ? "warning" : "info"`. The projected record (mapper
// -> projection, with the envelope level hint) must match both.
describe("projectRuntimeEvent — PTY parity with the legacy terminal recorder", () => {
  const ptyChunks = [
    "Claude needs your permission to run Bash. Approve? (y/n)",
    "Which option should I use for the migration?",
    "A fatal error occurred during the build step",
    "Resume this session to continue where you left off",
  ];

  for (const chunk of ptyChunks) {
    test(`parity for ${JSON.stringify(chunk).slice(0, 40)}`, () => {
      const legacyType = inferPtyEventType(prepareTerminalText(chunk));
      const legacyLevel = chunk.toLowerCase().includes("error") ? "warning" : "info";
      const projected = projectPrimary(mapPtyText(chunk, envelope));
      expect(projected).not.toBeNull();
      expect(projected!.type).toBe(legacyType);
      expect(projected!.level).toBe(legacyLevel);
    });
  }
});

// The legacy PTY registration recorded session_finished/info on a clean terminal
// exit and session_failed/error otherwise. The exit tap now emits a
// session_status event; its projection must preserve that coarse type + level.
describe("projectRuntimeEvent — PTY terminal-exit parity", () => {
  test("clean exit (session_status finished) -> session_finished/info", () => {
    expect(
      projectRuntimeEvent({ ...base, type: "session_status", status: "finished" }),
    ).toMatchObject({ type: "session_finished", level: "info" });
  });

  test("failure exit (session_status failed) -> session_failed/error", () => {
    expect(
      projectRuntimeEvent({ ...base, type: "session_status", status: "failed" }),
    ).toMatchObject({ type: "session_failed", level: "error" });
  });
});

test("background activity distinguishes paused, cancelled and inactive from completed", () => {
  for (const [status, summary] of [
    ["paused", "Background task paused."],
    ["cancelled", "Background task cancelled."],
    ["inactive", "Background task is no longer reported active."],
  ] as const) {
    expect(
      projectRuntimeEvent({
        ...base,
        type: "child_work_status",
        workId: "task",
        workKind: "background",
        status,
      }),
    ).toMatchObject({ summary, level: "info" });
  }
});
