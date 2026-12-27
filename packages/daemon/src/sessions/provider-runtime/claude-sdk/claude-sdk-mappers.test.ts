import { describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { RuntimeEvent } from "@agent-canvas/shared";
import type { RuntimeEventEnvelope } from "../runtime-event-mappers";
import { projectRuntimeEvent } from "../normalized-event-projection";
import { createClaudeSdkMapperState, mapClaudeSdkMessage } from "./claude-sdk-mappers";
import { exhaustionFinalText, exhaustionSdkMessages } from "./claude-sdk-exhaustion.test-fixture";

const envelope: RuntimeEventEnvelope = {
  sessionId: "s1",
  providerInstanceId: "claude-sdk",
  providerKind: "claude-code",
  timestamp: "2026-07-07T00:00:00.000Z",
};

// The mapper accesses fields defensively, so tests build recorded-shape SDK
// messages and cast to the SDK union (avoiding the full Beta typings).
function map(message: unknown) {
  return mapClaudeSdkMessage(message as SDKMessage, envelope);
}

describe("mapClaudeSdkMessage", () => {
  test("recorded reordered exhaustion text stays provisional while the terminal retains exact root authority", () => {
    const state = createClaudeSdkMapperState();
    const events = exhaustionSdkMessages().flatMap(({ timestamp, message }) =>
      mapClaudeSdkMessage(message as SDKMessage, { ...envelope, timestamp }, state),
    );
    expect(
      events
        .filter((event) => event.type === "message_chunk" && event.contentMode === "snapshot")
        .map((event) => (event.type === "message_chunk" ? event.text : "")),
    ).toEqual([exhaustionFinalText]);
    expect(events.at(-1)).toMatchObject({
      type: "turn_finished",
      assistantTextSnapshot: exhaustionFinalText,
    });
    // Results end the snapshot's lifetime; no previous turn may supply the next one.
    expect(
      mapClaudeSdkMessage({ type: "result", subtype: "success" } as SDKMessage, envelope, state).at(
        -1,
      ),
    ).not.toHaveProperty("assistantTextSnapshot");
  });

  test("only the latest root assistant snapshot supplies final authority, never later child text", () => {
    const state = createClaudeSdkMapperState();
    const send = (message: unknown) => mapClaudeSdkMessage(message as SDKMessage, envelope, state);
    send({
      type: "assistant",
      message: { id: "root-1", content: [{ type: "text", text: "earlier" }] },
    });
    send({
      type: "assistant",
      message: {
        id: "root-2",
        content: [
          { type: "text", text: "final " },
          { type: "text", text: "root" },
        ],
      },
    });
    send({
      type: "assistant",
      parent_tool_use_id: "child",
      message: { id: "child", content: [{ type: "text", text: "child override" }] },
    });
    expect(send({ type: "result", subtype: "success" }).at(-1)).toMatchObject({
      assistantTextSnapshot: "final root",
    });
    send({
      type: "assistant",
      message: {
        id: "empty-root",
        content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }],
      },
    });
    expect(send({ type: "result", subtype: "success" }).at(-1)).toMatchObject({
      assistantTextSnapshot: "",
    });
  });

  test.each(["assistant_error", "is_error", "error_during_execution"])(
    "%s takes precedence over a valid-looking root snapshot",
    (failure) => {
      const state = createClaudeSdkMapperState();
      const events = mapClaudeSdkMessage(
        {
          type: "assistant",
          ...(failure === "assistant_error" ? { error: "unknown" } : {}),
          message: { id: "root", content: [{ type: "text", text: exhaustionFinalText }] },
        } as SDKMessage,
        envelope,
        state,
      );
      events.push(
        ...mapClaudeSdkMessage(
          {
            type: "result",
            subtype: failure === "error_during_execution" ? failure : "success",
            is_error: failure === "is_error",
          } as SDKMessage,
          envelope,
          state,
        ),
      );
      expect(events.find((event) => event.type === "turn_finished")).not.toHaveProperty(
        "assistantTextSnapshot",
      );
      expect(events.some((event) => event.type === "error")).toBe(true);
    },
  );
  test("review: one native assistant failure produces one error across its result", () => {
    const state = createClaudeSdkMapperState();
    const events = [
      {
        type: "assistant",
        error: "unknown",
        parent_tool_use_id: null,
        message: { id: "error-message", content: [{ type: "text", text: "API rejected request" }] },
      },
      { type: "result", subtype: "success", is_error: false, stop_reason: "stop_sequence" },
    ].flatMap((message) => mapClaudeSdkMessage(message as SDKMessage, envelope, state));
    expect(events.filter((event) => event.type === "error")).toHaveLength(1);
    expect(
      events.map(projectRuntimeEvent).filter((event) => event?.type === "session_failed"),
    ).toHaveLength(0);
    expect(events.find((event) => event.type === "error")).toMatchObject({ fatal: false });
    expect(events.at(-1)).toMatchObject({ type: "turn_finished", stopReason: "error_provider" });
  });

  test("a child API error retains its provenance without projecting a parent session failure", () => {
    const state = createClaudeSdkMapperState();
    const events = [
      {
        type: "assistant",
        parent_tool_use_id: "child-task",
        error: "unknown",
        message: {
          id: "child-error",
          content: [{ type: "text", text: "API rejected child request" }],
        },
      },
      { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn" },
    ].flatMap((message) => mapClaudeSdkMessage(message as SDKMessage, envelope, state));
    expect(events).toEqual([
      expect.objectContaining({
        type: "message_chunk",
        parentToolUseId: "child-task",
        text: "API rejected child request",
      }),
      expect.objectContaining({
        type: "notice",
        level: "error",
        text: "Subagent child-task: API rejected child request",
      }),
      expect.objectContaining({ type: "turn_finished", stopReason: "end_turn" }),
    ]);
    expect(
      events.map(projectRuntimeEvent).filter((event) => event?.type === "session_failed"),
    ).toHaveLength(0);
    expect(projectRuntimeEvent(events[0]!)).toMatchObject({
      type: "message",
      summary: "Subagent child-task message.",
      body: "API rejected child request",
    });
  });

  test("system init -> notice (carries the model)", () => {
    const events = map({
      type: "system",
      subtype: "init",
      session_id: "sdk-1",
      model: "claude-opus-4-8",
    });
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("notice");
    if (events[0]!.type !== "notice") throw new Error("narrow");
    expect(events[0]!.text).toContain("claude-opus-4-8");
    expect(events[0]!.sessionId).toBe("s1");
    expect(events[0]!.providerInstanceId).toBe("claude-sdk");
  });

  test("system lifecycle messages surface retry, session state, and task status", () => {
    expect(
      map({
        type: "system",
        subtype: "api_retry",
        attempt: 2,
        max_retries: 4,
        retry_delay_ms: 1500,
        error: "overloaded",
      })[0],
    ).toMatchObject({ type: "notice", level: "warning" });
    expect(
      map({ type: "system", subtype: "session_state_changed", state: "requires_action" }),
    ).toEqual([expect.objectContaining({ type: "session_status", status: "needs_attention" })]);
    expect(
      map({
        type: "system",
        subtype: "task_updated",
        task_id: "task-1",
        patch: { status: "failed", error: "tests failed" },
      })[0],
    ).toMatchObject({ type: "notice", level: "warning" });
  });

  test("actionable notifications and prompt suggestions are classified without warnings", () => {
    expect(
      map({
        type: "system",
        subtype: "notification",
        text: "Approval is required",
        priority: "high",
      })[0],
    ).toMatchObject({ type: "notice", text: "Approval is required", level: "warning" });
    expect(
      map({ type: "prompt_suggestion", suggestion: "Run the integration tests" })[0],
    ).toMatchObject({ type: "notice", level: "debug" });
    expect(map({ type: "system", subtype: "commands_changed", commands: [] })).toEqual([]);
  });

  test("non-streamed assistant text is retained without declaring a turn result", () => {
    const events = map({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "hello world" }] },
      parent_tool_use_id: null,
      session_id: "sdk-1",
    });
    expect(events).toEqual([
      expect.objectContaining({ type: "message_chunk", role: "assistant", text: "hello world" }),
    ]);
  });

  test("final snapshots replace streamed blocks by stable identity", () => {
    const state = createClaudeSdkMapperState();
    const events: RuntimeEvent[] = [];
    const send = (message: unknown) =>
      events.push(...mapClaudeSdkMessage(message as SDKMessage, envelope, state));
    send({ type: "stream_event", event: { type: "message_start", message: { id: "m1" } } });
    send({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "think" },
      },
    });
    send({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "hello " },
      },
    });
    const final = {
      type: "assistant",
      message: {
        id: "m1",
        content: [
          { type: "thinking", thinking: "thinking" },
          { type: "text", text: "hello world" },
          { type: "text", text: "!" },
        ],
      },
    };
    send(final);
    send(final);
    expect(
      events.filter((event) => event.type === "message_chunk").map((event) => event.text),
    ).toEqual(["think", "hello ", "thinking", "hello world", "!", "thinking", "hello world", "!"]);
    // A new message with the same block index/text is not a duplicate.
    send({
      type: "assistant",
      message: { id: "m2", content: [{ type: "text", text: "hello world" }] },
    });
    expect(events.at(-1)).toMatchObject({ type: "message_chunk", text: "hello world" });
  });

  test("interleaved parent tool scopes retain independent final text", () => {
    const state = createClaudeSdkMapperState();
    const send = (message: unknown) => mapClaudeSdkMessage(message as SDKMessage, envelope, state);
    for (const parent of [null, "tool-child"]) {
      send({
        type: "stream_event",
        parent_tool_use_id: parent,
        event: { type: "message_start", message: { id: "same-id" } },
      });
      send({
        type: "stream_event",
        parent_tool_use_id: parent,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: parent ? "child" : "root" },
        },
      });
    }
    expect(
      send({
        type: "assistant",
        parent_tool_use_id: "tool-child",
        message: { id: "same-id", content: [{ type: "text", text: "child final" }] },
      }),
    ).toEqual([
      expect.objectContaining({
        type: "message_chunk",
        text: "child final",
        contentMode: "snapshot",
        parentToolUseId: "tool-child",
        summary: "Subagent tool-child message.",
      }),
    ]);
    expect(
      send({
        type: "assistant",
        parent_tool_use_id: null,
        message: { id: "same-id", content: [{ type: "text", text: "root final" }] },
      }),
    ).toEqual([
      expect.objectContaining({
        type: "message_chunk",
        text: "root final",
        contentMode: "snapshot",
      }),
    ]);
  });

  test("conflicting final text replaces provisional deltas with a snapshot", () => {
    const state = createClaudeSdkMapperState();
    const send = (message: unknown) => mapClaudeSdkMessage(message as SDKMessage, envelope, state);
    send({ type: "stream_event", event: { type: "message_start", message: { id: "conflict" } } });
    send({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "already streamed" },
      },
    });
    expect(
      send({
        type: "assistant",
        message: { id: "conflict", content: [{ type: "text", text: "different final" }] },
      }),
    ).toEqual([
      expect.objectContaining({
        type: "message_chunk",
        contentMode: "snapshot",
        text: "different final",
      }),
    ]);
  });

  test("an explicit SDK assistant error remains a provider failure with an error-shaped result", () => {
    const state = createClaudeSdkMapperState();
    mapClaudeSdkMessage(
      {
        type: "assistant",
        error: "invalid_request",
        message: { content: [] },
      } as unknown as SDKMessage,
      envelope,
      state,
    );
    expect(
      mapClaudeSdkMessage(
        {
          type: "result",
          subtype: "error_during_execution",
          errors: ["Request failed"],
        } as SDKMessage,
        envelope,
        state,
      ),
    ).toEqual([expect.objectContaining({ type: "turn_finished", stopReason: "error_provider" })]);
  });

  test("synthetic API error survives a success-shaped SDK result and resets for the next turn", () => {
    const state = createClaudeSdkMapperState();
    const send = (message: unknown) => mapClaudeSdkMessage(message as SDKMessage, envelope, state);
    const text =
      "API Error: 400 tools.34.custom.input_schema: JSON schema is invalid. It must match JSON Schema draft 2020-12";
    // Recorded native assistant shape from the failed 3fbfd27e provider run.
    // The later SDK result was not retained; its success-shaped variant below
    // is an explicit regression input, not a claimed live recording.
    expect(
      send({
        type: "assistant",
        error: "unknown",
        isApiErrorMessage: true,
        apiErrorStatus: 400,
        parent_tool_use_id: null,
        message: {
          id: "synthetic",
          model: "<synthetic>",
          stop_reason: "stop_sequence",
          content: [{ type: "text", text }],
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }),
    ).toEqual([
      expect.objectContaining({ type: "message_chunk", role: "assistant", text }),
      expect.objectContaining({ type: "error", message: text, fatal: false }),
    ]);
    const result = {
      type: "result",
      subtype: "success",
      stop_reason: "stop_sequence",
      is_error: false,
      usage: { input_tokens: 0, output_tokens: 0 },
    };
    expect(send(result)).toEqual([
      expect.objectContaining({ type: "turn_finished", stopReason: "error_provider" }),
      expect.objectContaining({
        type: "usage",
        usage: expect.objectContaining({ totalTokens: 0 }),
      }),
    ]);
    expect(state.deliveredBlocks.size).toBe(0);
    expect(state.activeMessages.size).toBe(0);
    expect(send(result).map((event) => event.type)).toEqual(["turn_finished", "usage"]);
  });

  for (const flags of [{ is_error: true }, { api_error_status: 400 }]) {
    test(`success-shaped result with explicit ${JSON.stringify(flags)} is a provider failure`, () => {
      expect(
        map({ type: "result", subtype: "success", result: "API rejected request", ...flags }),
      ).toEqual([
        expect.objectContaining({ type: "error", message: "API rejected request", fatal: false }),
        expect.objectContaining({ type: "turn_finished", stopReason: "error_provider" }),
      ]);
    });
  }

  test("ordinary error-like prose, recovered errors, and subagent errors do not poison a successful turn", () => {
    const state = createClaudeSdkMapperState();
    const send = (message: unknown) => mapClaudeSdkMessage(message as SDKMessage, envelope, state);
    send({
      type: "assistant",
      error: "overloaded",
      message: { id: "retry", content: [{ type: "text", text: "Retry" }] },
    });
    send({
      type: "assistant",
      message: {
        id: "recovered",
        content: [{ type: "text", text: "API Error: 400 is quoted documentation." }],
      },
    });
    send({
      type: "assistant",
      parent_tool_use_id: "subagent",
      error: "unknown",
      message: { id: "child-error", content: [{ type: "text", text: "Child failed" }] },
    });
    expect(
      send({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn" }),
    ).toEqual([expect.objectContaining({ type: "turn_finished", stopReason: "end_turn" })]);
  });

  test("assistant tool_use -> tool_call in_progress (id + input preserved)", () => {
    const events = map({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }],
      },
      parent_tool_use_id: null,
    });
    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.type).toBe("tool_call");
    if (event.type !== "tool_call") throw new Error("narrow");
    expect(event.toolCallId).toBe("toolu_1");
    expect(event.name).toBe("Bash");
    expect(event.status).toBe("in_progress");
    expect(event.input).toEqual({ command: "ls" });
  });

  test("assistant TodoWrite tool_use -> Claude todo list with native fields", () => {
    const events = map({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_todo",
            name: "TodoWrite",
            input: {
              todos: [
                { content: "Explore", status: "completed", activeForm: "Exploring" },
                { content: "Implement", status: "in_progress", activeForm: "Implementing" },
              ],
            },
          },
        ],
      },
      parent_tool_use_id: null,
    });
    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.type).toBe("claude_todo_list");
    if (event.type !== "claude_todo_list") throw new Error("narrow");
    expect(event.toolUseId).toBe("toolu_todo");
    expect(event.todos).toEqual([
      { content: "Explore", status: "completed", activeForm: "Exploring" },
      { content: "Implement", status: "in_progress", activeForm: "Implementing" },
    ]);
  });

  test("TodoWrite completion does not create an orphan tool-call row", () => {
    const state = createClaudeSdkMapperState();
    mapClaudeSdkMessage(
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_todo",
              name: "TodoWrite",
              input: { todos: [{ content: "Inspect", status: "pending" }] },
            },
          ],
        },
        parent_tool_use_id: null,
      } as SDKMessage,
      envelope,
      state,
    );
    expect(
      mapClaudeSdkMessage(
        {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_todo",
                content: "Todos have been modified successfully.",
              },
            ],
          },
          parent_tool_use_id: null,
        } as SDKMessage,
        envelope,
        state,
      ),
    ).toEqual([]);
  });

  test("assistant ExitPlanMode tool_use -> distinct Claude plan document", () => {
    const events = map({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_plan",
            name: "ExitPlanMode",
            input: { plan: "Do X then Y" },
          },
        ],
      },
      parent_tool_use_id: null,
    });
    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.type).toBe("claude_plan_document");
    if (event.type !== "claude_plan_document") throw new Error("narrow");
    expect(event.toolUseId).toBe("toolu_plan");
    expect(event.plan).toBe("Do X then Y");
  });

  test("Claude plan-mode Write -> path-backed plan document plus native Write lifecycle", () => {
    const state = createClaudeSdkMapperState({
      planDirectory: "/Users/test/.claude/plans",
    });
    const events = mapClaudeSdkMessage(
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_plan_write",
              name: "Write",
              input: {
                file_path: "/Users/test/.claude/plans/prancy-swimming-llama.md",
                content: "# Native Claude plan\n\nUse the harness contract.",
              },
            },
          ],
        },
        parent_tool_use_id: null,
      } as SDKMessage,
      envelope,
      state,
    );

    expect(events).toMatchObject([
      {
        type: "claude_plan_document",
        toolUseId: "toolu_plan_write",
        planPath: "/Users/test/.claude/plans/prancy-swimming-llama.md",
        plan: "# Native Claude plan\n\nUse the harness contract.",
      },
      {
        type: "tool_call",
        toolCallId: "toolu_plan_write",
        name: "Write",
        status: "in_progress",
      },
    ]);
  });

  test("ordinary Markdown Write outside Claude's native plans directory stays a tool call", () => {
    const state = createClaudeSdkMapperState({
      planDirectory: "/Users/test/.claude/plans",
    });
    const events = mapClaudeSdkMessage(
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_readme",
              name: "Write",
              input: {
                file_path: "/Users/test/repo/PLAN.md",
                content: "# Project document",
              },
            },
          ],
        },
        parent_tool_use_id: null,
      } as SDKMessage,
      envelope,
      state,
    );

    expect(events.map((event) => event.type)).toEqual(["tool_call"]);
  });

  test("Artifact tool lifecycle is correlated by native tool_use_id", () => {
    const state = createClaudeSdkMapperState();
    const requested = mapClaudeSdkMessage(
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_artifact",
              name: "Artifact",
              input: {
                file_path: "/repo/demo.html",
                favicon: "📊",
                description: "Interactive report",
                label: "first-version",
              },
            },
          ],
        },
        parent_tool_use_id: null,
      } as SDKMessage,
      envelope,
      state,
    );
    expect(requested.map((event) => event.type)).toEqual(["claude_artifact", "tool_call"]);
    expect(requested[0]).toMatchObject({
      type: "claude_artifact",
      toolUseId: "toolu_artifact",
      phase: "requested",
      input: {
        filePath: "/repo/demo.html",
        favicon: "📊",
        description: "Interactive report",
        label: "first-version",
      },
    });

    const completed = mapClaudeSdkMessage(
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_artifact",
              content: JSON.stringify({
                url: "https://claude.ai/artifacts/demo",
                path: "/repo/demo.html",
                title: "Demo",
                version: "v1",
              }),
            },
          ],
        },
        parent_tool_use_id: null,
      } as SDKMessage,
      envelope,
      state,
    );
    expect(completed.map((event) => event.type)).toEqual(["tool_call", "claude_artifact"]);
    expect(completed[1]).toMatchObject({
      type: "claude_artifact",
      toolUseId: "toolu_artifact",
      phase: "completed",
      output: {
        url: "https://claude.ai/artifacts/demo",
        path: "/repo/demo.html",
        title: "Demo",
        version: "v1",
      },
    });
  });

  test("TaskCreate uses the SDK's structured native output and preserves Claude task fields", () => {
    const state = createClaudeSdkMapperState();
    mapClaudeSdkMessage(
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_task",
              name: "TaskCreate",
              input: {
                subject: "Inspect harness semantics",
                description: "Read the Claude task boundary.",
                activeForm: "Inspecting harness semantics",
                metadata: { source: "acceptance" },
              },
            },
          ],
        },
        parent_tool_use_id: null,
      } as SDKMessage,
      envelope,
      state,
    );

    const completed = mapClaudeSdkMessage(
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_task",
              content: "Task #7 created successfully",
            },
          ],
        },
        tool_use_result: {
          task: { id: "7", subject: "Inspect harness semantics" },
        },
        parent_tool_use_id: null,
      } as SDKMessage,
      envelope,
      state,
    );

    expect(completed.map((event) => event.type)).toEqual(["tool_call", "claude_task"]);
    expect(completed[0]).toMatchObject({
      type: "tool_call",
      output: { task: { id: "7", subject: "Inspect harness semantics" } },
    });
    expect(completed[1]).toMatchObject({
      type: "claude_task",
      operation: "create",
      toolUseId: "toolu_task",
      task: {
        taskId: "7",
        subject: "Inspect harness semantics",
        description: "Read the Claude task boundary.",
        activeForm: "Inspecting harness semantics",
        status: "pending",
        metadata: { source: "acceptance" },
      },
    });
  });

  test("user tool_result -> tool_call completed with empty name (preserves prior name)", () => {
    const events = map({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "done\n" }],
      },
      parent_tool_use_id: null,
    });
    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.type).toBe("tool_call");
    if (event.type !== "tool_call") throw new Error("narrow");
    expect(event.toolCallId).toBe("toolu_1");
    expect(event.status).toBe("completed");
    expect(event.name).toBe("");
    expect(event.output).toBe("done\n");
  });

  test("correlated tool_result preserves its native tool name and input", () => {
    const state = createClaudeSdkMapperState();
    mapClaudeSdkMessage(
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_pr",
              name: "Bash",
              input: { command: "gh pr create --fill" },
            },
          ],
        },
        parent_tool_use_id: null,
      } as SDKMessage,
      envelope,
      state,
    );
    const [completed] = mapClaudeSdkMessage(
      {
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_pr", content: "created" }],
        },
        tool_use_result: { stdout: "https://github.com/owner/repo/pull/1" },
        parent_tool_use_id: null,
      } as SDKMessage,
      envelope,
      state,
    );
    expect(completed).toMatchObject({
      type: "tool_call",
      name: "Bash",
      input: { command: "gh pr create --fill" },
      status: "completed",
    });
  });

  test("user tool_result with is_error -> tool_call failed", () => {
    const events = map({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "boom", is_error: true }],
      },
      parent_tool_use_id: null,
    });
    expect(events[0]!.type).toBe("tool_call");
    if (events[0]!.type !== "tool_call") throw new Error("narrow");
    expect(events[0]!.status).toBe("failed");
  });

  test("stream_event text_delta -> incremental assistant message_chunk", () => {
    const events = map({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
      session_id: "sdk-1",
    });
    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.type).toBe("message_chunk");
    if (event.type !== "message_chunk") throw new Error("narrow");
    expect(event.role).toBe("assistant");
    expect(event.text).toBe("Hel");
  });

  test("stream_event thinking_delta -> thought message_chunk", () => {
    const events = map({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hmm" } },
      session_id: "sdk-1",
    });
    expect(events[0]!.type).toBe("message_chunk");
    if (events[0]!.type !== "message_chunk") throw new Error("narrow");
    expect(events[0]!.role).toBe("thought");
  });

  test("result success -> turn_finished + usage", () => {
    const events = map({
      type: "result",
      subtype: "success",
      result: "all done",
      stop_reason: "end_turn",
      num_turns: 2,
      total_cost_usd: 0.01,
      usage: {
        input_tokens: 100,
        output_tokens: 40,
        cache_read_input_tokens: 10,
        cache_creation_input_tokens: 5,
      },
      session_id: "sdk-1",
    });
    const types = events.map((e) => e.type);
    expect(types).toEqual(["turn_finished", "usage"]);
    const finished = events[0]!;
    if (finished.type !== "turn_finished") throw new Error("narrow");
    expect(finished.stopReason).toBe("end_turn");
    const usage = events[1]!;
    if (usage.type !== "usage") throw new Error("narrow");
    expect(usage.usage.inputTokens).toBe(100);
    expect(usage.usage.outputTokens).toBe(40);
    expect(usage.usage.totalTokens).toBe(155);
    expect(usage.usage.totalCostUsd).toBe(0.01);
    expect(usage.usage.source).toBe("claude-code-result");
  });

  test("result modelUsage emits cost and tokens attributed by model", () => {
    const events = map({
      type: "result",
      subtype: "success",
      stop_reason: "end_turn",
      duration_ms: 1_500,
      num_turns: 2,
      total_cost_usd: 0.07,
      usage: { input_tokens: 1, output_tokens: 2 },
      modelUsage: {
        "claude-opus-4-8": {
          inputTokens: 10,
          outputTokens: 5,
          cacheReadInputTokens: 20,
          cacheCreationInputTokens: 3,
          webSearchRequests: 0,
          costUSD: 0.06,
          contextWindow: 200_000,
          maxOutputTokens: 32_000,
        },
        "claude-haiku-4-5": {
          inputTokens: 4,
          outputTokens: 2,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 1,
          webSearchRequests: 0,
          costUSD: 0.01,
          contextWindow: 200_000,
          maxOutputTokens: 8_000,
        },
      },
    });

    const usage = events.filter(
      (event): event is Extract<RuntimeEvent, { type: "usage" }> => event.type === "usage",
    );
    expect(usage).toHaveLength(2);
    expect(usage.map((event) => event.usage.model)).toEqual([
      "claude-opus-4-8",
      "claude-haiku-4-5",
    ]);
    expect(usage.map((event) => event.usage.totalTokens)).toEqual([38, 7]);
    expect(usage.reduce((sum, event) => sum + (event.usage.totalCostUsd ?? 0), 0)).toBeCloseTo(
      0.07,
    );
  });

  test("result error -> error + turn_finished", () => {
    const events = map({
      type: "result",
      subtype: "error_during_execution",
      errors: ["network blip"],
      num_turns: 1,
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
      session_id: "sdk-1",
    });
    const types = events.map((e) => e.type);
    expect(types).toEqual(["error", "turn_finished", "usage"]);
    const error = events[0]!;
    if (error.type !== "error") throw new Error("narrow");
    expect(error.message).toBe("network blip");
    const finished = events[1]!;
    if (finished.type !== "turn_finished") throw new Error("narrow");
    expect(finished.stopReason).toBe("error_during_execution");
  });

  test("unknown message type is dropped", () => {
    expect(map({ type: "auth_status" })).toEqual([]);
  });
});

test("native hook lifecycle retains execution identity and omits private hook output", () => {
  const source = {
    type: "system",
    hook_id: "native-hook-1",
    hook_event: "Stop",
    hook_name: "command SECRET",
    stdout: "SECRET",
    stderr: "SECRET",
    output: "SECRET",
    session_id: "thread-1",
  };
  for (const [subtype, outcome, status] of [
    ["hook_started", undefined, "running"],
    ["hook_progress", undefined, "running"],
    ["hook_response", "success", "completed"],
    ["hook_response", "error", "failed"],
    ["hook_response", "cancelled", "cancelled"],
  ]) {
    const events = map({
      ...source,
      subtype,
      outcome,
      uuid: `event-${subtype}-${outcome}`,
      exit_code: outcome === "error" ? 1 : undefined,
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "hook_activity",
      hookId: "native-hook-1",
      itemId: "native-hook-1",
      eventName: "Stop",
      status,
    });
    expect(JSON.stringify(events)).not.toContain("SECRET");
    expect(events.some((event) => event.type === "turn_finished")).toBe(false);
  }
  expect(map({ ...source, subtype: "hook_started", hook_id: "" })).toEqual([]);
});
