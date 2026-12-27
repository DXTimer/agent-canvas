import { describe, expect, test } from "bun:test";
import type { RuntimeEvent } from "@agent-canvas/shared";
import type { RuntimeEventEnvelope } from "../runtime-event-mappers";
import {
  buildApprovalResult,
  classifyCodexServerRequest,
  mapCodexAppServerNotification,
  mapThreadItem,
} from "./codex-notification-mappers";

// The canonical envelope for a codex-app-server session (providerKind stamped
// "codex-cli", instance id the app-server transport).
const envelope: RuntimeEventEnvelope = {
  sessionId: "s1",
  providerInstanceId: "codex-app-server",
  providerKind: "codex-cli",
  timestamp: "2026-07-05T00:00:00.000Z",
};

test("native assistant phases survive completed item mapping without guessing unknown phases", () => {
  for (const phase of ["commentary", "final_answer", null] as const) {
    const event = mapThreadItem(
      {
        type: "agentMessage",
        id: "m",
        text: "answer",
        phase,
      } as import("./protocol/v2/ThreadItem").ThreadItem,
      "completed",
      envelope,
    )[0]!;
    expect(event).toMatchObject({ type: "message_chunk", text: "answer" });
    expect(event.type === "message_chunk" ? event.messagePhase : undefined).toBe(
      phase ?? undefined,
    );
  }
});

function only(events: RuntimeEvent[]): RuntimeEvent {
  expect(events).toHaveLength(1);
  return events[0]!;
}

test("web search items preserve query, URL, and in-page pattern details", () => {
  const event = only(
    mapThreadItem(
      {
        type: "webSearch",
        id: "search-1",
        query: "Agent Canvas",
        action: { type: "findInPage", url: "https://example.test/docs", pattern: "runtime" },
        results: null,
      },
      "completed",
      envelope,
    ),
  );
  expect(event).toMatchObject({
    type: "tool_call",
    name: "web_search",
    input: {
      query: "Agent Canvas",
      action: "findInPage",
      url: "https://example.test/docs",
      pattern: "runtime",
    },
  });
});

describe("mapCodexAppServerNotification — turn + lifecycle", () => {
  test("turn/started -> turn_started (turnId from turn.id)", () => {
    const event = only(
      mapCodexAppServerNotification(
        "turn/started",
        { threadId: "t", turn: { id: "turn-1", status: "inProgress" } },
        envelope,
      ),
    );
    expect(event).toMatchObject({
      type: "turn_started",
      turnId: "turn-1",
      providerKind: "codex-cli",
    });
  });

  test("turn/completed -> turn_finished with stopReason from turn.status", () => {
    const event = only(
      mapCodexAppServerNotification(
        "turn/completed",
        { threadId: "t", turn: { id: "turn-1", status: "completed" } },
        envelope,
      ),
    );
    expect(event).toMatchObject({ type: "turn_finished", stopReason: "completed" });
  });

  test("turn/completed with a turn error emits an error before turn_finished", () => {
    const events = mapCodexAppServerNotification(
      "turn/completed",
      { threadId: "t", turn: { id: "turn-1", status: "failed", error: { message: "kaboom" } } },
      envelope,
    );
    expect(events.map((e) => e.type)).toEqual(["error", "turn_finished"]);
    expect(events[0]).toMatchObject({ type: "error", message: "kaboom", fatal: false });
  });

  test("error notification -> error (fatal unless willRetry)", () => {
    const retry = only(
      mapCodexAppServerNotification(
        "error",
        { error: { message: "rate limited" }, willRetry: true },
        envelope,
      ),
    );
    expect(retry).toMatchObject({ type: "error", message: "rate limited", fatal: false });
    const fatal = only(
      mapCodexAppServerNotification(
        "error",
        { error: { message: "dead" }, willRetry: false },
        envelope,
      ),
    );
    expect(fatal).toMatchObject({ type: "error", fatal: true });
  });

  test("thread/started -> notice", () => {
    const event = only(
      mapCodexAppServerNotification("thread/started", { thread: { id: "t-9" } }, envelope),
    );
    expect(event).toMatchObject({ type: "notice" });
    expect((event as { text: string }).text).toContain("t-9");
  });

  test("unknown / uninteresting notifications map to nothing", () => {
    expect(
      mapCodexAppServerNotification(
        "mcpServer/startupStatus/updated",
        { name: "codex_apps", status: "ready" },
        envelope,
      ),
    ).toEqual([]);
    expect(
      mapCodexAppServerNotification(
        "thread/status/changed",
        { status: { type: "idle" } },
        envelope,
      ),
    ).toEqual([]);
  });

  test("native status keeps execution separate from input and approval attention", () => {
    const events = mapCodexAppServerNotification(
      "thread/status/changed",
      {
        threadId: "native-thread",
        status: { type: "active", activeFlags: ["waitingOnApproval", "waitingOnUserInput"] },
      },
      envelope,
    );
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      type: "runtime_observation",
      source: "codex-app-server",
      threadId: "native-thread",
      activity: "running",
    });
    expect(
      events.slice(1).map((event) => event.type === "runtime_observation" && event.attention),
    ).toEqual([
      { id: "codex:native-thread:waitingOnApproval", kind: "approval", state: "waiting" },
      { id: "codex:native-thread:waitingOnUserInput", kind: "input", state: "waiting" },
    ]);
    expect(
      events.some(
        (event) => event.type === "approval_request" || event.type === "user_input_request",
      ),
    ).toBe(false);
  });

  test("idle and active snapshots explicitly clear absent flags using the same identities", () => {
    for (const status of [{ type: "idle" }, { type: "active", activeFlags: [] }]) {
      const events = mapCodexAppServerNotification(
        "thread/status/changed",
        { threadId: "native-thread", status },
        envelope,
      );
      expect(events[0]).toMatchObject({ activity: status.type === "idle" ? "idle" : "running" });
      expect(
        events.slice(1).map((event) => event.type === "runtime_observation" && event.attention),
      ).toEqual([
        { id: "codex:native-thread:waitingOnApproval", kind: "approval", state: "resolved" },
        { id: "codex:native-thread:waitingOnUserInput", kind: "input", state: "resolved" },
      ]);
    }
  });

  test("unloaded, errored, and malformed statuses never clear existing attention", () => {
    for (const type of ["notLoaded", "systemError"]) {
      expect(
        only(
          mapCodexAppServerNotification(
            "thread/status/changed",
            {
              threadId: "native-thread",
              status: { type },
            },
            envelope,
          ),
        ),
      ).toMatchObject({ activity: "unavailable" });
    }
    const malformed = only(
      mapCodexAppServerNotification(
        "thread/status/changed",
        {
          threadId: "native-thread",
          status: { type: "active" },
        },
        envelope,
      ),
    );
    expect(malformed).not.toHaveProperty("attention");
    expect(
      mapCodexAppServerNotification(
        "thread/status/changed",
        {
          threadId: "native-thread",
          status: { type: "futureStatus" },
        },
        envelope,
      ),
    ).toEqual([]);
  });
});

describe("mapCodexAppServerNotification — items", () => {
  test("agentMessage: completed -> assistant message_chunk, started -> nothing", () => {
    const completed = only(
      mapCodexAppServerNotification(
        "item/completed",
        {
          threadId: "t",
          turnId: "turn-1",
          item: { type: "agentMessage", id: "msg-1", text: "pong", phase: "final_answer" },
        },
        envelope,
      ),
    );
    expect(completed).toMatchObject({ type: "message_chunk", role: "assistant", text: "pong" });
    expect(
      mapCodexAppServerNotification(
        "item/started",
        { threadId: "t", turnId: "turn-1", item: { type: "agentMessage", id: "msg-1", text: "" } },
        envelope,
      ),
    ).toEqual([]);
  });

  test("userMessage completed -> user message_chunk (text joined from content)", () => {
    const event = only(
      mapCodexAppServerNotification(
        "item/completed",
        {
          threadId: "t",
          turnId: "turn-1",
          item: {
            type: "userMessage",
            id: "u-1",
            clientId: null,
            content: [
              { type: "text", text: "hello ", text_elements: [] },
              { type: "text", text: "world" },
            ],
          },
        },
        envelope,
      ),
    );
    expect(event).toMatchObject({ type: "message_chunk", role: "user", text: "hello world" });
  });

  test("reasoning completion snapshots retain separate summary and content stream identities", () => {
    const events = mapCodexAppServerNotification(
      "item/completed",
      {
        threadId: "t",
        turnId: "turn-1",
        item: { type: "reasoning", id: "r-1", summary: ["thinking"], content: ["deeply"] },
      },
      envelope,
    );
    expect(events).toMatchObject([
      {
        type: "message_chunk",
        role: "thought",
        text: "thinking",
        itemId: "r-1",
        streamId: "r-1:summary:0",
        contentMode: "snapshot",
      },
      {
        type: "message_chunk",
        role: "thought",
        text: "deeply",
        itemId: "r-1",
        streamId: "r-1:reasoning:0",
        contentMode: "snapshot",
      },
    ]);
  });

  test("commandExecution: started -> in_progress, completed(exitCode!=0) -> failed", () => {
    const started = only(
      mapCodexAppServerNotification(
        "item/started",
        {
          threadId: "t",
          turnId: "turn-1",
          item: {
            type: "commandExecution",
            id: "c-1",
            command: "ls",
            cwd: "/x",
            status: "inProgress",
          },
        },
        envelope,
      ),
    );
    expect(started).toMatchObject({
      type: "tool_call",
      toolCallId: "c-1",
      name: "ls",
      status: "in_progress",
    });

    const failed = only(
      mapCodexAppServerNotification(
        "item/completed",
        {
          threadId: "t",
          turnId: "turn-1",
          item: {
            type: "commandExecution",
            id: "c-1",
            command: "ls",
            cwd: "/x",
            status: "failed",
            exitCode: 1,
            aggregatedOutput: "no such file",
          },
        },
        envelope,
      ),
    );
    expect(failed).toMatchObject({ type: "tool_call", status: "failed", output: "no such file" });
  });

  test("fileChange completed -> one file_changed per change with mapped changeKind", () => {
    const events = mapCodexAppServerNotification(
      "item/completed",
      {
        threadId: "t",
        turnId: "turn-1",
        item: {
          type: "fileChange",
          id: "f-1",
          status: "completed",
          changes: [
            { path: "a.ts", kind: { type: "add" }, diff: "" },
            { path: "b.ts", kind: { type: "delete" }, diff: "" },
            { path: "c.ts", kind: { type: "update", move_path: null }, diff: "" },
          ],
        },
      },
      envelope,
    );
    expect(events.map((e) => (e as { changeKind: string }).changeKind)).toEqual([
      "created",
      "deleted",
      "modified",
    ]);
    expect(events.every((e) => e.type === "file_changed")).toBe(true);
    // started emits nothing (avoids double-recording the patch).
    expect(
      mapCodexAppServerNotification(
        "item/started",
        {
          threadId: "t",
          turnId: "turn-1",
          item: { type: "fileChange", id: "f-1", status: "inProgress", changes: [] },
        },
        envelope,
      ),
    ).toEqual([]);
  });
});

describe("mapCodexAppServerNotification — plan + usage", () => {
  test("turn/plan/updated -> Codex turn plan with native scope", () => {
    const event = only(
      mapCodexAppServerNotification(
        "turn/plan/updated",
        {
          threadId: "t",
          turnId: "turn-1",
          explanation: "Implement, then verify.",
          plan: [
            { step: "write code", status: "inProgress" },
            { step: "test", status: "pending" },
          ],
        },
        envelope,
      ),
    );
    expect(event).toMatchObject({
      type: "codex_turn_plan",
      threadId: "t",
      turnId: "turn-1",
      explanation: "Implement, then verify.",
      plan: [
        { step: "write code", status: "inProgress" },
        { step: "test", status: "pending" },
      ],
    });
  });

  test("thread/tokenUsage/updated -> usage record from the last-turn breakdown", () => {
    const event = only(
      mapCodexAppServerNotification(
        "thread/tokenUsage/updated",
        {
          threadId: "t",
          turnId: "turn-1",
          tokenUsage: {
            total: {
              totalTokens: 100,
              inputTokens: 80,
              cachedInputTokens: 10,
              outputTokens: 20,
              reasoningOutputTokens: 5,
            },
            last: {
              totalTokens: 40,
              inputTokens: 30,
              cachedInputTokens: 8,
              outputTokens: 10,
              reasoningOutputTokens: 3,
            },
            modelContextWindow: 200000,
          },
        },
        envelope,
        { model: "gpt-5.6-sol", modelProvider: "openai" },
      ),
    );
    expect(event.type).toBe("usage");
    const usage = (event as Extract<RuntimeEvent, { type: "usage" }>).usage;
    expect(usage).toMatchObject({
      sessionId: "s1",
      source: "codex-cli-json",
      scope: "turn",
      inputTokens: 30,
      cachedInputTokens: 8,
      cacheReadInputTokens: 8,
      outputTokens: 10,
      reasoningOutputTokens: 3,
      totalTokens: 40,
      model: "gpt-5.6-sol",
      metadata: {
        modelProvider: "openai",
      },
    });
    expect(usage.id).toBeTruthy();
  });
});

describe("classifyCodexServerRequest + buildApprovalResult", () => {
  test("exec command approval -> approval event with requestId = String(id)", () => {
    const classification = classifyCodexServerRequest(
      "item/commandExecution/requestApproval",
      42,
      { threadId: "t", turnId: "tu", itemId: "i", command: "rm -rf /tmp/x", startedAtMs: 1 },
      envelope,
    );
    expect(classification.kind).toBe("approval");
    if (classification.kind !== "approval") throw new Error("unreachable");
    expect(classification.approvalMethod).toBe("item/commandExecution/requestApproval");
    expect(classification.event).toMatchObject({
      type: "approval_request",
      requestId: "42",
      tool: "rm -rf /tmp/x",
    });
  });

  test("legacy execCommandApproval -> approval; result uses approved/denied", () => {
    const classification = classifyCodexServerRequest(
      "execCommandApproval",
      3,
      { conversationId: "t", callId: "c", command: ["git", "push"], cwd: "/x", parsedCmd: [] },
      envelope,
    );
    expect(classification.kind).toBe("approval");
    if (classification.kind !== "approval") throw new Error("unreachable");
    expect((classification.event as { tool: string }).tool).toBe("git push");
    expect(buildApprovalResult("execCommandApproval", "allow")).toEqual({ decision: "approved" });
    expect(buildApprovalResult("execCommandApproval", "deny")).toEqual({ decision: "denied" });
  });

  test("command/file approvals use accept/decline decisions", () => {
    expect(buildApprovalResult("item/commandExecution/requestApproval", "allow")).toEqual({
      decision: "accept",
    });
    expect(buildApprovalResult("item/fileChange/requestApproval", "deny")).toEqual({
      decision: "decline",
    });
  });

  test("MCP tool elicitation becomes a structured approval request", () => {
    const classification = classifyCodexServerRequest(
      "mcpServer/elicitation/request",
      9,
      {
        serverName: "agent-canvas",
        mode: "form",
        _meta: { codex_approval_kind: "mcp_tool_call" },
        message: "Allow list_context_work_runs?",
      },
      envelope,
    );
    expect(classification.kind).toBe("approval");
    if (classification.kind !== "approval") throw new Error("unreachable");
    expect(classification.approvalMethod).toBe("mcpServer/elicitation/request");
    expect(classification.event).toMatchObject({
      type: "approval_request",
      requestId: "9",
      tool: "agent-canvas: Allow list_context_work_runs?",
    });
    expect(buildApprovalResult("mcpServer/elicitation/request", "allow")).toEqual({
      action: "accept",
      content: null,
      _meta: null,
    });
    expect(buildApprovalResult("mcpServer/elicitation/request", "deny")).toEqual({
      action: "decline",
      content: null,
      _meta: null,
    });
  });

  test("other non-approval server requests remain unsupported", () => {
    const classification = classifyCodexServerRequest(
      "account/chatgptAuthTokens/refresh",
      10,
      { some: "payload" },
      envelope,
    );
    expect(classification.kind).toBe("unsupported");
  });

  test("does not misclassify arbitrary MCP forms or OAuth URLs as tool approval", () => {
    for (const params of [
      { mode: "form", _meta: null, message: "Enter an API key", requestedSchema: {} },
      { mode: "url", _meta: null, message: "Authorize", url: "https://example.test/oauth" },
    ]) {
      const classification = classifyCodexServerRequest(
        "mcpServer/elicitation/request",
        11,
        params,
        envelope,
      );
      expect(classification.kind).toBe("unsupported");
    }
  });
});

test("streamed native deltas and completed snapshots share stable identity", () => {
  const scope = { threadId: "root", turnId: "turn", itemId: "answer" };
  const delta = only(
    mapCodexAppServerNotification(
      "item/agentMessage/delta",
      { ...scope, delta: "hello" },
      envelope,
    ),
  );
  const snapshot = only(
    mapCodexAppServerNotification(
      "item/completed",
      { ...scope, item: { type: "agentMessage", id: "answer", text: "hello world" } },
      envelope,
    ),
  );
  expect(delta).toMatchObject({
    ...scope,
    type: "message_chunk",
    text: "hello",
    contentMode: "delta",
    streamId: "answer:message",
  });
  expect(snapshot).toMatchObject({
    ...scope,
    type: "message_chunk",
    text: "hello world",
    contentMode: "snapshot",
    streamId: "answer:message",
  });
  expect(
    only(
      mapCodexAppServerNotification(
        "item/reasoning/textDelta",
        { ...scope, delta: "reason", contentIndex: 2 },
        envelope,
      ),
    ),
  ).toMatchObject({ streamId: "answer:reasoning:2", role: "thought" });
  expect(
    only(
      mapCodexAppServerNotification(
        "item/commandExecution/outputDelta",
        { ...scope, delta: "log" },
        envelope,
      ),
    ),
  ).toMatchObject({ ...scope, type: "tool_call", output: "log", outputMode: "delta" });
  expect(
    only(mapCodexAppServerNotification("turn/diff/updated", { ...scope, diff: "patch" }, envelope)),
  ).toMatchObject({ type: "turn_diff", diff: "patch" });
});

test("native available approval decisions retain exact policy payload and exclude absent scopes", () => {
  const amendment = {
    acceptWithExecpolicyAmendment: { execpolicy_amendment: ["cat", "greet.ts"] },
  };
  const params = { availableDecisions: ["accept", amendment, "cancel"] };
  const classification = classifyCodexServerRequest(
    "item/commandExecution/requestApproval",
    99,
    params,
    envelope,
  );
  if (classification.event.type !== "approval_request") throw new Error("Missing approval");
  expect(classification.event.choices?.map((choice) => choice.scope)).toEqual([
    "once",
    "always",
    "once",
  ]);
  expect(
    buildApprovalResult("item/commandExecution/requestApproval", "allow", params, "native:1"),
  ).toEqual({ decision: amendment });
  expect(() =>
    buildApprovalResult("item/commandExecution/requestApproval", "allow", params, "session"),
  ).toThrow("not available");
});
