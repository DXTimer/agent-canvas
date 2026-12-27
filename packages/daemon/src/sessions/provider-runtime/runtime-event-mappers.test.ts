import { describe, expect, test } from "bun:test";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { codexUsageRecordId } from "../../runtime/usage-accounting";
import {
  mapClaudeHookRecord,
  createClaudeHookRecordMapper,
  mapClaudeTranscriptEntry,
  mapCodexJsonEvent,
  mapPtyText,
  type RuntimeEventEnvelope,
} from "./runtime-event-mappers";

const envelope: RuntimeEventEnvelope = {
  sessionId: "s1",
  providerInstanceId: "p1",
  providerKind: "claude-code",
  timestamp: "2026-07-04T00:00:00.000Z",
};

function only(events: RuntimeEvent[]): RuntimeEvent {
  expect(events).toHaveLength(1);
  return events[0]!;
}

test("native transcript finals repair root waits but synthetic errors and child finals cannot clear root waits", () => {
  const entry = {
    type: "assistant",
    sessionId: "native",
    message: {
      id: "msg-native",
      model: "claude",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Finished" }],
    },
  };
  expect(
    mapClaudeTranscriptEntry(entry, { ...envelope, rootWaitsMayResolve: true }),
  ).toContainEqual(
    expect.objectContaining({
      type: "runtime_observation",
      rootWaitsResolved: true,
    }),
  );
  expect(mapClaudeTranscriptEntry(entry, envelope)).toContainEqual(
    expect.objectContaining({ type: "runtime_observation", activity: "idle" }),
  );
  for (const bad of [
    { ...entry, isApiErrorMessage: true },
    { ...entry, message: { ...entry.message, model: "<synthetic>" } },
    { ...entry, message: { ...entry.message, stop_reason: "tool_use" } },
  ])
    expect(
      mapClaudeTranscriptEntry(bad, envelope).some(
        (event) => event.type === "runtime_observation" && event.rootWaitsResolved,
      ),
    ).toBe(false);
  const child = mapClaudeTranscriptEntry(
    { ...entry, isSidechain: true, agentId: "child" },
    { ...envelope, nativeTurnOrigin: "user" },
  );
  expect(
    child.some((event) => event.type === "runtime_observation" && event.rootWaitsResolved),
  ).toBe(false);
  expect(child).toContainEqual(
    expect.objectContaining({
      type: "child_work_status",
      workId: "child",
      threadId: "native",
      status: "completed",
    }),
  );
});

test("a tool-result-only native transcript line resolves exactly its native tool and observed question/permission", () => {
  const events = mapClaudeTranscriptEntry(
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "native-tool", content: "OK" }] },
    },
    envelope,
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "tool_call",
      toolCallId: "native-tool",
      status: "completed",
      name: "",
    }),
  );
  const ids = events.flatMap((event) =>
    event.type === "runtime_observation" ? [event.attention?.id] : [],
  );
  expect(ids).toEqual(["claude-permission:root:native-tool", "claude-question:root:native-tool"]);
});

test("native background results and system-origin completion notifications own command lifecycle", () => {
  const start = mapClaudeTranscriptEntry(
    {
      type: "user",
      toolUseResult: { backgroundTaskId: "command" },
      message: { content: [{ type: "tool_result", tool_use_id: "tool", content: "" }] },
    },
    envelope,
  );
  expect(start).toContainEqual(
    expect.objectContaining({
      type: "child_work_status",
      workId: "command",
      workKind: "background",
      status: "in_progress",
    }),
  );
  const notification = {
    type: "user",
    promptSource: "system",
    origin: { kind: "task-notification" },
    message: {
      content:
        "<task-notification><task-id>command</task-id><status>completed</status></task-notification>",
    },
  };
  expect(mapClaudeTranscriptEntry(notification, envelope)).toContainEqual(
    expect.objectContaining({ type: "child_work_status", workId: "command", status: "completed" }),
  );
  // Identical human-entered text is not provider lifecycle authority.
  expect(
    mapClaudeTranscriptEntry(
      { ...notification, promptSource: "user", origin: undefined },
      envelope,
    ).some((event) => event.type === "child_work_status"),
  ).toBe(false);
});

describe("mapClaudeHookRecord", () => {
  test("Stop preserves authoritative native final text, including an empty answer", () => {
    for (const text of ["Final answer", ""])
      expect(
        only(
          mapClaudeHookRecord(
            {
              input: {
                hook_event_name: "Stop",
                last_assistant_message: text,
              },
            },
            envelope,
          ),
        ),
      ).toMatchObject({
        type: "turn_finished",
        assistantTextSnapshot: text,
      });
  });
  test("UserPromptSubmit establishes the turn; native transcript owns its user message", () => {
    const events = mapClaudeHookRecord(
      { input: { hook_event_name: "UserPromptSubmit", prompt: "do the thing" } },
      envelope,
    );
    expect(events).toHaveLength(1);
    const [started] = events;
    expect(started!.type).toBe("turn_started");
    if (started!.type !== "turn_started") throw new Error("narrow");
    expect(started!.turnId.length).toBeGreaterThan(0);
    expect(started!.sessionId).toBe("s1");
    expect(started!.providerInstanceId).toBe("p1");
  });

  test("Stop -> turn_finished (leaves exact interactions to their response lifecycle)", () => {
    const event = only(
      mapClaudeHookRecord(
        { input: { hook_event_name: "Stop", stop_hook_active: false } },
        envelope,
      ),
    );
    expect(event.type).toBe("turn_finished");
    if (event.type !== "turn_finished") throw new Error("narrow");
    expect(event.stopReason.length).toBeGreaterThan(0);
  });

  test("Notification -> notice (prefers the message text)", () => {
    const event = only(
      mapClaudeHookRecord(
        {
          input: {
            hook_event_name: "Notification",
            notification_type: "permission_prompt",
            message: "Claude needs your input",
          },
        },
        envelope,
      ),
    );
    expect(event.type).toBe("notice");
    if (event.type !== "notice") throw new Error("narrow");
    expect(event.text).toBe("[permission_prompt] Claude needs your input");
  });

  test("SubagentStart and SubagentStop preserve one native child lifecycle", () => {
    const started = only(
      mapClaudeHookRecord(
        {
          input: {
            hook_event_name: "SubagentStart",
            agent_id: "agent-1",
            agent_type: "code-review",
          },
        },
        envelope,
      ),
    );
    const finished = only(
      mapClaudeHookRecord(
        {
          input: {
            hook_event_name: "SubagentStop",
            agent_id: "agent-1",
            agent_type: "code-review",
            agent_transcript_path: "/tmp/subagents/workflows/run-1/agent-agent-1.jsonl",
          },
        },
        envelope,
      ),
    );

    expect(started).toMatchObject({
      type: "child_work_status",
      workId: "agent-1",
      workKind: "subagent",
      status: "in_progress",
      label: "code-review",
    });
    expect(finished).toMatchObject({
      type: "child_work_status",
      workId: "agent-1",
      workKind: "workflow",
      status: "completed",
      label: "code-review",
    });
  });

  test("PreToolUse(TodoWrite) -> Claude todo list (not a tool_call)", () => {
    const event = only(
      mapClaudeHookRecord(
        {
          input: {
            hook_event_name: "PreToolUse",
            tool_name: "TodoWrite",
            tool_use_id: "tu_todo",
            tool_input: {
              todos: [
                { content: "Read the code", status: "completed", activeForm: "Reading" },
                { content: "Write the fix", status: "in_progress", activeForm: "Writing" },
                { content: "Verify", status: "pending", activeForm: "Verifying" },
              ],
            },
          },
        },
        envelope,
      ),
    );
    expect(event.type).toBe("claude_todo_list");
    if (event.type !== "claude_todo_list") throw new Error("narrow");
    expect(event.todos).toEqual([
      { content: "Read the code", status: "completed", activeForm: "Reading" },
      { content: "Write the fix", status: "in_progress", activeForm: "Writing" },
      { content: "Verify", status: "pending", activeForm: "Verifying" },
    ]);
  });

  test("PostToolUse(TodoWrite) -> Claude todo list (no orphan completed tool_call)", () => {
    const events = mapClaudeHookRecord(
      {
        input: {
          hook_event_name: "PostToolUse",
          tool_name: "TodoWrite",
          tool_use_id: "tu_todo",
          tool_input: { todos: [{ content: "Ship it", status: "completed" }] },
        },
      },
      envelope,
    );
    // Exactly one harness-specific event — importantly NOT a tool_call, so the
    // timeline never shows a completed TodoWrite row with no matching start.
    const event = events[0]!;
    expect(event.type).toBe("claude_todo_list");
    expect(events.some((e) => e.type === "tool_call")).toBe(false);
  });

  test("empty TodoWrite yields no event (nothing to show, no orphan tool_call)", () => {
    expect(
      mapClaudeHookRecord(
        {
          input: {
            hook_event_name: "PreToolUse",
            tool_name: "TodoWrite",
            tool_input: { todos: [] },
          },
        },
        envelope,
      ),
    ).toEqual([]);
  });

  test("PreToolUse -> tool_call in_progress with tool_use_id preserved", () => {
    const event = only(
      mapClaudeHookRecord(
        {
          input: {
            hook_event_name: "PreToolUse",
            tool_name: "Bash",
            tool_use_id: "tu_1",
            tool_input: { command: "ls -la" },
          },
        },
        envelope,
      ),
    );
    expect(event.type).toBe("tool_call");
    if (event.type !== "tool_call") throw new Error("narrow");
    expect(event.status).toBe("in_progress");
    expect(event.name).toBe("Bash");
    expect(event.toolCallId).toBe("tu_1");
    expect(event.input).toEqual({ command: "ls -la" });
  });

  test("PostToolUse -> tool_call completed, carrying tool_response as output", () => {
    const event = mapClaudeHookRecord(
      {
        input: {
          hook_event_name: "PostToolUse",
          tool_name: "Bash",
          tool_use_id: "tu_1",
          tool_response: { stdout: "hello\n", exit_code: 0 },
        },
      },
      envelope,
    )[0]!;
    expect(event.type).toBe("tool_call");
    if (event.type !== "tool_call") throw new Error("narrow");
    expect(event.status).toBe("completed");
    expect(event.name).toBe("Bash");
    expect(event.toolCallId).toBe("tu_1");
    expect(event.output).toEqual({ stdout: "hello\n", exit_code: 0 });
  });

  test("Artifact hooks emit the dedicated publication lifecycle beside tool activity", () => {
    const pre = mapClaudeHookRecord(
      {
        input: {
          hook_event_name: "PreToolUse",
          tool_name: "Artifact",
          tool_use_id: "artifact-1",
          tool_input: {
            file_path: "/tmp/showcase.html",
            favicon: "🎨",
            description: "Canvas showcase",
          },
        },
      },
      envelope,
    );
    expect(pre.map((event) => event.type)).toEqual(["claude_artifact", "tool_call"]);
    expect(pre[0]).toMatchObject({
      type: "claude_artifact",
      toolUseId: "artifact-1",
      phase: "requested",
      input: {
        filePath: "/tmp/showcase.html",
        favicon: "🎨",
        description: "Canvas showcase",
      },
    });

    const post = mapClaudeHookRecord(
      {
        input: {
          hook_event_name: "PostToolUse",
          tool_name: "Artifact",
          tool_use_id: "artifact-1",
          tool_input: {
            file_path: "/tmp/showcase.html",
            favicon: "🎨",
            description: "Canvas showcase",
          },
          tool_response: {
            url: "https://claude.ai/code/artifact/published-1",
            title: "Canvas showcase",
            version: "v1",
          },
        },
      },
      envelope,
    );
    expect(post.map((event) => event.type)).toEqual([
      "claude_artifact",
      "tool_call",
      "runtime_observation",
      "runtime_observation",
    ]);
    expect(post[0]).toMatchObject({
      type: "claude_artifact",
      toolUseId: "artifact-1",
      phase: "completed",
      output: {
        url: "https://claude.ai/code/artifact/published-1",
        title: "Canvas showcase",
        version: "v1",
      },
    });
  });

  test("PreToolUse without tool_use_id derives a deterministic toolCallId", () => {
    const hook = { input: { hook_event_name: "PreToolUse", tool_name: "Read" } };
    const a = only(mapClaudeHookRecord(hook, envelope));
    const b = only(mapClaudeHookRecord(hook, envelope));
    if (a.type !== "tool_call" || b.type !== "tool_call") throw new Error("narrow");
    expect(a.toolCallId).toBe(b.toolCallId);
    expect(a.toolCallId.length).toBeGreaterThan(0);
  });

  test("PermissionRequest observes an approval without inventing a PTY RPC responder", () => {
    const event = only(
      mapClaudeHookRecord(
        {
          input: { hook_event_name: "PermissionRequest", tool_name: "Bash", file_path: "/repo/x" },
        },
        envelope,
      ),
    );
    expect(event).toMatchObject({
      type: "runtime_observation",
      source: "claude-hooks",
      attention: { kind: "approval", state: "waiting" },
    });
    if (event.type !== "runtime_observation") throw new Error("narrow");
    expect(event.attention!.id.length).toBeGreaterThan(0);
  });

  test("AskUserQuestion waits and resolves by native tool identity, including failures", () => {
    const input = {
      tool_name: "AskUserQuestion",
      tool_use_id: "question-1",
      tool_input: { questions: [{ question: "Which file?" }] },
    };
    const before = mapClaudeHookRecord(
      { input: { ...input, hook_event_name: "PreToolUse" } },
      envelope,
    );
    expect(before.some((event) => event.type === "user_input_request")).toBe(false);
    const wait = before.find((event) => event.type === "runtime_observation");
    expect(wait).toMatchObject({
      attention: { id: "claude-question:root:question-1", kind: "input", state: "waiting" },
    });
    for (const hookName of ["PostToolUse", "PostToolUseFailure"]) {
      const result = mapClaudeHookRecord(
        { input: { ...input, hook_event_name: hookName, error: "cancelled" } },
        envelope,
      );
      expect(
        result.find(
          (event) => event.type === "runtime_observation" && event.attention?.kind === "input",
        ),
      ).toMatchObject({ attention: { id: "claude-question:root:question-1", state: "resolved" } });
      expect(result.find((event) => event.type === "tool_call")).toMatchObject({
        toolCallId: "question-1",
        status: hookName === "PostToolUse" ? "completed" : "failed",
      });
    }
  });

  test("permission observations correlate tool input across timestamps and preserve agent scope", () => {
    const request = only(
      mapClaudeHookRecord(
        {
          input: {
            hook_event_name: "PermissionRequest",
            tool_name: "Bash",
            tool_input: { command: "pwd", description: "Check directory" },
          },
        },
        envelope,
      ),
    );
    if (request.type !== "runtime_observation") throw new Error("narrow");
    const result = (agentId?: string, command = "pwd") =>
      mapClaudeHookRecord(
        {
          timestamp: "2026-07-04T00:01:00Z",
          input: {
            hook_event_name: "PostToolUse",
            tool_name: "Bash",
            tool_use_id: "bash-1",
            tool_input: { description: "Check directory", command },
            agent_id: agentId,
          },
        },
        envelope,
      ).find(
        (event): event is Extract<RuntimeEvent, { type: "runtime_observation" }> =>
          event.type === "runtime_observation" &&
          !event.attention?.id.startsWith("claude-permission:"),
      );
    expect(result()).toMatchObject({ attention: { id: request.attention!.id, state: "resolved" } });
    expect(result("child-1")?.attention?.id).not.toBe(request.attention!.id);
    expect(result("child-1")).toMatchObject({ threadId: "child-1", parentThreadId: "s1" });
    expect(result(undefined, "ls")?.attention?.id).not.toBe(request.attention!.id);
  });

  test("unrelated work never emits question resolution", () => {
    const events = mapClaudeHookRecord(
      {
        input: {
          hook_event_name: "PostToolUse",
          tool_name: "Read",
          tool_use_id: "read-1",
          tool_input: { file_path: "/x" },
        },
      },
      envelope,
    );
    expect(
      events.some(
        (event) => event.type === "runtime_observation" && event.attention?.kind === "input",
      ),
    ).toBe(false);
  });

  test("correlator attaches the native ID before permissions modify tool input", () => {
    const map = createClaudeHookRecordMapper();
    map(
      {
        input: {
          hook_event_name: "PreToolUse",
          tool_name: "Write",
          tool_use_id: "write-1",
          tool_input: { file_path: "/tmp/proof", content: "original" },
        },
      },
      envelope,
    );
    const wait = only(
      map(
        {
          input: {
            hook_event_name: "PermissionRequest",
            tool_name: "Write",
            tool_input: { content: "original", file_path: "/tmp/proof" },
          },
        },
        envelope,
      ),
    );
    expect(wait).toMatchObject({
      attention: { id: "claude-permission:root:write-1", state: "waiting" },
    });
    const result = map(
      {
        input: {
          hook_event_name: "PostToolUse",
          tool_name: "Write",
          tool_use_id: "write-1",
          tool_input: { file_path: "/tmp/proof", content: "edited" },
        },
      },
      envelope,
    );
    expect(result).toContainEqual(
      expect.objectContaining({
        attention: { id: "claude-permission:root:write-1", kind: "approval", state: "resolved" },
      }),
    );
  });

  test("correlator does not guess between identical concurrent tool calls or retain exited sessions", () => {
    const map = createClaudeHookRecordMapper();
    const input = { tool_name: "Bash", tool_input: { command: "pwd" } };
    for (const id of ["bash-1", "bash-2"])
      map({ input: { ...input, hook_event_name: "PreToolUse", tool_use_id: id } }, envelope);
    const waiting = only(
      map({ input: { ...input, hook_event_name: "PermissionRequest" } }, envelope),
    );
    if (waiting.type !== "runtime_observation") throw new Error("narrow");
    expect(waiting.attention?.id.startsWith("claude-permission:")).toBe(false);
    map.forget(envelope.sessionId);
    expect(
      only(map({ input: { ...input, hook_event_name: "PermissionRequest" } }, envelope)),
    ).toEqual(waiting);
  });

  test("idle_prompt reports idle without inventing an unanswered input request", () => {
    const events = mapClaudeHookRecord(
      { input: { hook_event_name: "Notification", notification_type: "idle_prompt" } },
      envelope,
    );
    expect(events.find((event) => event.type === "runtime_observation")).toMatchObject({
      activity: "idle",
    });
    expect(events.some((event) => event.type === "runtime_observation" && event.attention)).toBe(
      false,
    );
    expect(
      mapClaudeHookRecord(
        {
          input: {
            hook_event_name: "Notification",
            notification_type: "idle_prompt",
            agent_id: "child-1",
          },
        },
        envelope,
      ),
    ).toHaveLength(1);
  });

  test("uncorrelated permission notifications remain notices", () => {
    for (const notificationType of [
      "permission_prompt",
      "elicitation_dialog",
      "agent_needs_input",
    ]) {
      const event = only(
        mapClaudeHookRecord(
          { input: { hook_event_name: "Notification", notification_type: notificationType } },
          envelope,
        ),
      );
      expect(event).toMatchObject({ type: "notice" });
      if (event.type !== "notice") throw new Error("narrow");
      expect(event.text).toContain(notificationType);
    }
  });

  test("elicitation request/result use native identity and server scope", () => {
    const input = { elicitation_id: "e1", mcp_server_name: "test-server", mode: "form" };
    const before = only(
      mapClaudeHookRecord({ input: { ...input, hook_event_name: "Elicitation" } }, envelope),
    );
    const after = only(
      mapClaudeHookRecord(
        { input: { ...input, hook_event_name: "ElicitationResult", action: "decline" } },
        envelope,
      ),
    );
    expect(before).toMatchObject({
      attention: { id: "claude-elicitation:root:test-server:e1", state: "waiting" },
    });
    expect(after).toMatchObject({
      attention: { id: "claude-elicitation:root:test-server:e1", state: "resolved" },
    });
    expect(
      only(
        mapClaudeHookRecord(
          { input: { hook_event_name: "Elicitation", mcp_server_name: "test-server" } },
          envelope,
        ),
      ).type,
    ).toBe("notice");
  });

  test("StopFailure closes a failed root turn but does not close the parent for a child", () => {
    const events = mapClaudeHookRecord(
      {
        input: {
          hook_event_name: "StopFailure",
          error: "rate_limit",
          error_details: "429 Too Many Requests",
        },
      },
      envelope,
    );
    expect(events).toEqual([
      expect.objectContaining({ type: "turn_finished", stopReason: "error" }),
      expect.objectContaining({ type: "error", fatal: false, message: "429 Too Many Requests" }),
    ]);
    expect(
      only(
        mapClaudeHookRecord(
          { input: { hook_event_name: "StopFailure", error: "rate_limit", agent_id: "child-1" } },
          envelope,
        ),
      ),
    ).toMatchObject({ type: "child_work_status", workId: "child-1", status: "failed" });
  });

  test("FileChanged -> file_changed", () => {
    const event = only(
      mapClaudeHookRecord(
        { input: { hook_event_name: "FileChanged", file_path: "/repo/a.ts" } },
        envelope,
      ),
    );
    expect(event.type).toBe("file_changed");
    if (event.type !== "file_changed") throw new Error("narrow");
    expect(event.path).toBe("/repo/a.ts");
    expect(event.changeKind).toBe("modified");
  });

  test("lifecycle hooks (SessionStart) map to a notice (projects to progress)", () => {
    const event = only(
      mapClaudeHookRecord({ input: { hook_event_name: "SessionStart" } }, envelope),
    );
    expect(event.type).toBe("notice");
    if (event.type !== "notice") throw new Error("narrow");
    expect(event.text.length).toBeGreaterThan(0);
    expect(event.providerKind).toBe("claude-code");
  });

  test("unknown hooks map to a notice carrying the hook name", () => {
    const event = only(mapClaudeHookRecord({ input: { hook_event_name: "PreCompact" } }, envelope));
    expect(event.type).toBe("notice");
    if (event.type !== "notice") throw new Error("narrow");
    expect(event.text).toContain("PreCompact");
  });

  test("prefers the hook record's own timestamp", () => {
    const events = mapClaudeHookRecord(
      {
        timestamp: "2026-07-04T12:00:00.000Z",
        input: { hook_event_name: "UserPromptSubmit", prompt: "hi" },
      },
      envelope,
    );
    // Both emitted events (turn_started + message_chunk) carry the record's own
    // timestamp, not the envelope's.
    expect(events[0]!.timestamp).toBe("2026-07-04T12:00:00.000Z");
  });
});

describe("mapCodexJsonEvent", () => {
  test("command_execution completed -> tool_call completed with exit code output", () => {
    const event = only(
      mapCodexJsonEvent(
        {
          type: "item.completed",
          item: { type: "command_execution", id: "c1", command: "ls -la", exit_code: 0 },
        },
        envelope,
      ),
    );
    expect(event.type).toBe("tool_call");
    if (event.type !== "tool_call") throw new Error("narrow");
    expect(event.status).toBe("completed");
    expect(event.name).toBe("ls -la");
    expect(event.toolCallId).toBe("c1");
    expect(event.output).toBe(0);
  });

  test("command_execution nonzero exit -> tool_call failed", () => {
    const event = only(
      mapCodexJsonEvent(
        {
          type: "item.completed",
          item: { type: "command_execution", command: "false", exit_code: 1 },
        },
        envelope,
      ),
    );
    if (event.type !== "tool_call") throw new Error("narrow");
    expect(event.status).toBe("failed");
  });

  test("command_execution completed preserves command output", () => {
    const [event] = mapCodexJsonEvent(
      {
        type: "item.completed",
        item: {
          type: "command_execution",
          id: "c2",
          command: "gh pr create --fill",
          exit_code: 0,
          aggregated_output: "https://github.com/owner/repo/pull/12\n",
        },
      },
      envelope,
    );
    expect(event).toMatchObject({
      type: "tool_call",
      output: {
        output: "https://github.com/owner/repo/pull/12\n",
        exitCode: 0,
      },
    });
  });

  test("command_execution started -> tool_call in_progress", () => {
    const event = only(
      mapCodexJsonEvent(
        { type: "item.started", item: { type: "command_execution", command: "ls" } },
        envelope,
      ),
    );
    if (event.type !== "tool_call") throw new Error("narrow");
    expect(event.status).toBe("in_progress");
    expect(event.name).toBe("ls");
  });

  test("file_change -> file_changed", () => {
    const event = only(
      mapCodexJsonEvent(
        { type: "item.completed", item: { type: "file_change", path: "a.ts", change: "added" } },
        envelope,
      ),
    );
    expect(event.type).toBe("file_changed");
    if (event.type !== "file_changed") throw new Error("narrow");
    expect(event.path).toBe("a.ts");
    expect(event.changeKind).toBe("created");
  });

  test("message -> message_chunk (role assistant)", () => {
    const event = only(
      mapCodexJsonEvent(
        { type: "item.completed", item: { type: "message", text: "all done" } },
        envelope,
      ),
    );
    expect(event.type).toBe("message_chunk");
    if (event.type !== "message_chunk") throw new Error("narrow");
    expect(event.role).toBe("assistant");
    expect(event.text).toBe("all done");
  });

  test("turn.started -> turn_started with turnId", () => {
    const event = only(mapCodexJsonEvent({ type: "turn.started", turn_id: "t1" }, envelope));
    expect(event.type).toBe("turn_started");
    if (event.type !== "turn_started") throw new Error("narrow");
    expect(event.turnId).toBe("t1");
  });

  test("turn.completed -> turn_finished plus usage when tokens present", () => {
    const events = mapCodexJsonEvent(
      {
        type: "turn.completed",
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        model: "gpt-5-codex",
      },
      envelope,
    );
    expect(events.map((e) => e.type)).toEqual(["turn_finished", "usage"]);
    const usage = events.find((e) => e.type === "usage");
    if (!usage || usage.type !== "usage") throw new Error("expected usage event");
    expect(usage.usage.sessionId).toBe("s1");
    expect(usage.usage.totalTokens).toBe(15);
    expect(usage.usage.inputTokens).toBe(10);
    expect(usage.usage.outputTokens).toBe(5);
  });

  test("error -> error (fatal)", () => {
    const event = only(mapCodexJsonEvent({ type: "error", message: "boom" }, envelope));
    expect(event.type).toBe("error");
    if (event.type !== "error") throw new Error("narrow");
    expect(event.message).toBe("boom");
    expect(event.fatal).toBe(true);
  });

  test("status failed -> error", () => {
    const event = only(mapCodexJsonEvent({ type: "turn.failed", status: "failed" }, envelope));
    expect(event.type).toBe("error");
  });

  test("thread.started carrying text maps to a notice, not a message_chunk", () => {
    // The legacy normalizer classifies thread.started as progress before its
    // text catch-all; the mapper must short-circuit so a stray `text` field does
    // not leak through as a message_chunk. It projects to progress via `notice`.
    const event = only(
      mapCodexJsonEvent({ type: "thread.started", text: "session boot log" }, envelope),
    );
    expect(event.type).toBe("notice");
    if (event.type !== "notice") throw new Error("narrow");
    expect(event.text).toBe("session boot log");
  });

  test("unknown event types map to a notice (projects to progress)", () => {
    const event = only(mapCodexJsonEvent({ type: "some.future.event" }, envelope));
    expect(event.type).toBe("notice");
  });

  test("generic item.completed (no command/file/message) maps to a tool_call", () => {
    const event = only(
      mapCodexJsonEvent({ type: "item.completed", item: { type: "reasoning" } }, envelope),
    );
    expect(event.type).toBe("tool_call");
    if (event.type !== "tool_call") throw new Error("narrow");
    expect(event.status).toBe("completed");
    expect(event.name).toBe("reasoning");
  });

  test("usage record id matches the live path's raw-line hash when rawLine is threaded", () => {
    const rawLine =
      '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}';
    const events = mapCodexJsonEvent(JSON.parse(rawLine) as Record<string, unknown>, {
      ...envelope,
      rawLine,
    });
    const usage = events.find((e) => e.type === "usage");
    if (!usage || usage.type !== "usage") throw new Error("expected usage event");
    // Same seed the live ingestor uses: codexUsageRecordId(sessionId, trimmedLine).
    expect(usage.usage.id).toBe(codexUsageRecordId(envelope.sessionId, rawLine));
  });
});

describe("mapPtyText", () => {
  test("folder-trust prompt -> approval_request (the one PTY approval kept)", () => {
    const events = mapPtyText(
      "Do you trust the files in this folder?\n 1. Yes, I trust this folder  2. No, cancel",
      envelope,
    );
    const event = only(events);
    expect(event.type).toBe("approval_request");
    if (event.type !== "approval_request") throw new Error("narrow");
    expect(event.detail).toBeDefined();
    expect(event.requestId.length).toBeGreaterThan(0);
  });

  test("external CLAUDE.md import prompt -> approval_request", () => {
    const event = only(
      mapPtyText(
        "Allow external CLAUDE.md file imports? External imports: /Users/example/.claude/RTK.md Enter to confirm",
        envelope,
      ),
    );
    expect(event.type).toBe("approval_request");
    if (event.type !== "approval_request") throw new Error("narrow");
    expect(event.detail).toContain("Allow external CLAUDE.md file imports?");
  });

  test("generic permission prompt is demoted to a notice (no phantom approval)", () => {
    // Under --dangerously-skip-permissions this text is the TUI footer / model
    // chatter, not a real approval, so it must NOT mint an approval_request.
    const event = only(
      mapPtyText("Claude needs your permission to run a command. Approve? (y/n)", envelope),
    );
    expect(event.type).toBe("notice");
  });

  test("question prompt is demoted to a notice (no phantom user_input_request)", () => {
    const event = only(mapPtyText("Which option should I use for the migration?", envelope));
    expect(event.type).toBe("notice");
  });

  test("non attention-worthy output yields nothing", () => {
    expect(mapPtyText("compiling module foo bar baz output", envelope)).toEqual([]);
  });

  test("attention-worthy non-prompt chunk maps to a notice, carrying the text-derived level", () => {
    const event = only(mapPtyText("A fatal error occurred during the build step", envelope));
    expect(event.type).toBe("notice");
    if (event.type !== "notice") throw new Error("narrow");
    // Level is text-derived: "error" in the chunk -> warning (else info).
    expect(event.level).toBe("warning");
  });

  test("attention-worthy non-error chunk maps to an info notice", () => {
    const event = only(mapPtyText("Resume this session to continue where you left off", envelope));
    expect(event.type).toBe("notice");
    if (event.type !== "notice") throw new Error("narrow");
    expect(event.level).toBe("info");
  });
});
