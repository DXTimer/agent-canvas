import { strict as assert } from "node:assert";
import test from "node:test";
import type {
  ApprovalLifecycleRecord,
  RuntimeEvent,
  SessionUsageRecord,
} from "@agent-canvas/shared";
import { deriveSessionTimeline } from "./session-timeline-model";

const base = {
  sessionId: "session-1",
  providerInstanceId: "claude-code",
  providerKind: "claude-code" as const,
  timestamp: "2026-07-05T00:00:00.000Z",
};

// Distributive Omit so the variant-specific discriminated keys survive (a plain
// Omit over a union collapses to only the shared RuntimeEventBase keys).
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type RuntimeEventVariant = DistributiveOmit<RuntimeEvent, keyof typeof base>;

const evt = (event: RuntimeEventVariant): RuntimeEvent => ({ ...base, ...event }) as RuntimeEvent;
const approval = (requestId: string): ApprovalLifecycleRecord => ({
  ...base,
  approvalId: `occurrence-${requestId}`,
  bindingId: "connection-1",
  requestId,
  tool: "write",
  requestedAt: base.timestamp,
  sequence: 1,
  state: "pending",
});

const usage = (overrides: Partial<SessionUsageRecord> = {}): SessionUsageRecord => ({
  id: "usage-1",
  sessionId: "session-1",
  source: "claude-code-result",
  scope: "turn",
  inputTokens: 100,
  cachedInputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 20,
  reasoningOutputTokens: 0,
  totalTokens: 120,
  timestamp: "2026-07-05T00:00:00.000Z",
  ...overrides,
});

test("accumulates consecutive same-role message chunks into one entry", () => {
  const model = deriveSessionTimeline([
    evt({ type: "message_chunk", role: "assistant", text: "Hello " }),
    evt({ type: "message_chunk", role: "assistant", text: "world" }),
  ]);

  assert.equal(model.entries.length, 1);
  assert.deepEqual(model.entries[0], { kind: "message", role: "assistant", text: "Hello world" });
});

test("de-duplicates a user prompt emitted twice into a single bubble", () => {
  // Some source paths (e.g. the Claude PTY path's UserPromptSubmit hook AND the
  // transcript entry) emit the same prompt as a message_chunk more than once,
  // which used to concatenate into "say hellosay hello".
  const model = deriveSessionTimeline([
    evt({ type: "message_chunk", role: "user", text: "say hello" }),
    evt({ type: "message_chunk", role: "user", text: "say hello" }),
  ]);

  assert.equal(model.entries.length, 1);
  assert.deepEqual(model.entries[0], { kind: "message", role: "user", text: "say hello" });
});

test("drops a duplicated consecutive chunk but still concatenates distinct streaming chunks", () => {
  const model = deriveSessionTimeline([
    evt({ type: "message_chunk", role: "assistant", text: "Hello " }),
    evt({ type: "message_chunk", role: "assistant", text: "Hello " }),
    evt({ type: "message_chunk", role: "assistant", text: "world" }),
  ]);

  // The identical consecutive "Hello " is dropped; the distinct "world" appends.
  assert.equal(model.entries.length, 1);
  assert.deepEqual(model.entries[0], { kind: "message", role: "assistant", text: "Hello world" });
});

test("starts a new message entry when the role changes", () => {
  const model = deriveSessionTimeline([
    evt({ type: "message_chunk", role: "user", text: "hi" }),
    evt({ type: "message_chunk", role: "assistant", text: "hey" }),
    evt({ type: "message_chunk", role: "assistant", text: "!" }),
  ]);

  assert.equal(model.entries.length, 2);
  assert.deepEqual(model.entries[0], { kind: "message", role: "user", text: "hi" });
  assert.deepEqual(model.entries[1], { kind: "message", role: "assistant", text: "hey!" });
});

test("a tool_call boundary splits otherwise-consecutive same-role chunks", () => {
  const model = deriveSessionTimeline([
    evt({ type: "message_chunk", role: "assistant", text: "before" }),
    evt({ type: "tool_call", toolCallId: "tc-1", name: "bash", status: "pending" }),
    evt({ type: "message_chunk", role: "assistant", text: "after" }),
  ]);

  assert.deepEqual(
    model.entries.map((entry) => entry.kind),
    ["message", "tool_call", "message"],
  );
  assert.equal((model.entries[0] as { text: string }).text, "before");
  assert.equal((model.entries[2] as { text: string }).text, "after");
});

test("ACP assistant text resumes after a tool on the shared turn stream", () => {
  const shared = { threadId: "thread", turnId: "turn", streamId: "turn:assistant" };
  const model = deriveSessionTimeline([
    evt({ type: "message_chunk", role: "assistant", text: "before", contentMode: "delta", ...shared }),
    evt({ type: "tool_call", toolCallId: "tool", name: "read", status: "in_progress", threadId: "thread", turnId: "turn" }),
    evt({ type: "tool_call", toolCallId: "tool", name: "read", status: "completed", threadId: "thread", turnId: "turn" }),
    evt({ type: "message_chunk", role: "assistant", text: "after", contentMode: "delta", ...shared }),
  ]);
  assert.deepEqual(model.entries.map((entry) => entry.kind), ["message", "tool_call", "message"]);
  assert.equal((model.entries[0] as { text: string }).text, "before");
  assert.equal((model.entries[2] as { text: string }).text, "after");
});

test("upserts tool calls by id and applies status/output transitions", () => {
  const model = deriveSessionTimeline([
    evt({
      type: "tool_call",
      toolCallId: "tc-1",
      name: "bash",
      status: "pending",
      input: { cmd: "ls" },
    }),
    evt({ type: "tool_call", toolCallId: "tc-1", name: "bash", status: "in_progress" }),
    evt({
      type: "tool_call",
      toolCallId: "tc-1",
      name: "bash",
      status: "completed",
      output: { stdout: "ok" },
    }),
  ]);

  assert.equal(model.entries.length, 1);
  const entry = model.entries[0];
  assert.equal(entry.kind, "tool_call");
  if (entry.kind !== "tool_call") throw new Error("expected tool_call");
  assert.equal(entry.status, "completed");
  // input from the first event is preserved when later events omit it.
  assert.deepEqual(entry.input, { cmd: "ls" });
  assert.deepEqual(entry.output, { stdout: "ok" });
});

test("plan and usage take the latest value", () => {
  const model = deriveSessionTimeline([
    evt({ type: "plan", entries: [{ text: "step 1", status: "pending" }] }),
    evt({ type: "usage", usage: usage({ totalTokens: 120 }) }),
    evt({
      type: "plan",
      entries: [
        { text: "step 1", status: "completed" },
        { text: "step 2", status: "in_progress" },
      ],
    }),
    evt({ type: "usage", usage: usage({ id: "usage-2", totalTokens: 300 }) }),
  ]);

  assert.deepEqual(model.plan, {
    schema: "legacy.plan",
    title: "Plan",
    entries: [
      { text: "step 1", status: "completed" },
      { text: "step 2", status: "in_progress" },
    ],
  });
  assert.equal(model.usage?.totalTokens, 300);
  assert.equal(model.usage?.id, "usage-2");
});

test("projects exact harness plans into the operational plan surface without conflating events", () => {
  const claude = deriveSessionTimeline([
    evt({
      type: "claude_todo_list",
      toolUseId: "todo-1",
      todos: [
        { content: "Inspect", status: "completed", activeForm: "Inspecting" },
        { content: "Implement", status: "in_progress", activeForm: "Implementing" },
      ],
    }),
  ]);
  assert.deepEqual(claude.plan, {
    schema: "claude.todo-list",
    title: "Claude task list",
    entries: [
      { text: "Inspect", status: "completed" },
      { text: "Implement", status: "in_progress" },
    ],
  });

  const codex = deriveSessionTimeline([
    evt({
      type: "codex_turn_plan",
      threadId: "thread-1",
      turnId: "turn-1",
      explanation: "Use the typed boundary.",
      plan: [{ step: "Implement", status: "inProgress" }],
    }),
  ]);
  assert.deepEqual(codex.plan, {
    schema: "codex.turn-plan",
    title: "Codex turn plan",
    explanation: "Use the typed boundary.",
    entries: [{ text: "Implement", status: "inProgress" }],
  });
});

test("durable approvals survive turn_finished; legacy requests never become actionable", () => {
  const running = deriveSessionTimeline(
    [
      evt({ type: "turn_started", turnId: "t1" }),
      evt({
        type: "approval_request",
        requestId: "ar-1",
        tool: "write",
        detail: { path: "a.txt" },
      }),
      evt({ type: "user_input_request", requestId: "ui-1", prompt: "Pick one" }),
    ],
    undefined,
    [approval("ar-1")],
  );
  assert.equal(running.pendingApprovals.length, 1);
  assert.deepEqual(running.pendingApprovals[0], approval("ar-1"));
  assert.equal(running.pendingUserInputs.length, 1);
  assert.equal(running.activeTurn, true);

  const finished = deriveSessionTimeline(
    [
      evt({ type: "turn_started", turnId: "t1" }),
      evt({ type: "approval_request", requestId: "ar-1", tool: "write" }),
      evt({ type: "user_input_request", requestId: "ui-1", prompt: "Pick one" }),
      evt({ type: "turn_finished", turnId: "t1", stopReason: "end_turn" }),
    ],
    undefined,
    [approval("ar-1")],
  );
  assert.deepEqual(finished.pendingApprovals, [approval("ar-1")]);
  assert.deepEqual(finished.pendingUserInputs, []);
  assert.equal(finished.activeTurn, false);
});

test("optimistic overlay only hides user input; approvals require authoritative resolution", () => {
  const events: RuntimeEvent[] = [
    evt({ type: "approval_request", requestId: "ar-1", tool: "write" }),
    evt({ type: "approval_request", requestId: "ar-2", tool: "bash" }),
    evt({ type: "user_input_request", requestId: "ui-1", prompt: "Pick one" }),
  ];

  // No overlay: everything pending.
  const records = [approval("ar-1"), approval("ar-2")];
  const none = deriveSessionTimeline(events, undefined, records);
  assert.equal(none.pendingApprovals.length, 2);
  assert.equal(none.pendingUserInputs.length, 1);

  // Overlay hides exactly the resolved ids, leaving the rest pending.
  const resolved = deriveSessionTimeline(events, new Set(["ar-1", "ui-1"]), records);
  assert.deepEqual(
    resolved.pendingApprovals.map((approval) => approval.requestId),
    ["ar-1", "ar-2"],
  );
  assert.deepEqual(resolved.pendingUserInputs, []);

  // An empty overlay is a no-op (same as omitting it).
  const empty = deriveSessionTimeline(events, new Set(), records);
  assert.equal(empty.pendingApprovals.length, 2);
  assert.equal(empty.pendingUserInputs.length, 1);
});

test("repeated legacy approval requests are read-only, not reconstructed as pending", () => {
  const model = deriveSessionTimeline([
    evt({ type: "approval_request", requestId: "ar-1", tool: "write", detail: { v: 1 } }),
    evt({ type: "approval_request", requestId: "ar-1", tool: "write", detail: { v: 2 } }),
  ]);
  assert.equal(model.pendingApprovals.length, 0);
  assert.equal(model.unverifiedApprovals?.length, 1);
});

test("toggles activeTurn across turn boundaries (latest wins)", () => {
  assert.equal(deriveSessionTimeline([]).activeTurn, false);
  assert.equal(
    deriveSessionTimeline([evt({ type: "turn_started", turnId: "t1" })]).activeTurn,
    true,
  );
  assert.equal(
    deriveSessionTimeline([
      evt({ type: "turn_started", turnId: "t1" }),
      evt({ type: "turn_finished", stopReason: "end_turn" }),
      evt({ type: "turn_started", turnId: "t2" }),
    ]).activeTurn,
    true,
  );
});

test("unidentified, thread-only and stale completions cannot end an identified root or its RPC question", () => {
  const running = [
    evt({ type: "turn_started", threadId: "root", turnId: "current" }),
    evt({ type: "user_input_request", threadId: "root", turnId: "current", requestId: "question", prompt: "Choose", responseMode: "rpc" }),
  ];
  for (const completion of [
    evt({ type: "turn_finished", stopReason: "end_turn" }),
    evt({ type: "turn_finished", threadId: "root", stopReason: "end_turn" }),
    evt({ type: "turn_finished", threadId: "root", turnId: "older", stopReason: "end_turn" }),
    evt({ type: "turn_finished", threadId: "other", turnId: "current", stopReason: "end_turn" }),
  ]) {
    const pending = deriveSessionTimeline([...running, completion]);
    assert.equal(pending.activeTurn, true);
    assert.equal(pending.activeTurnId, "current");
    assert.deepEqual(pending.pendingUserInputs.map(input => input.requestId), ["question"]);
    const finished = deriveSessionTimeline([...running, completion,
      evt({ type: "turn_finished", threadId: "root", turnId: "current", stopReason: "end_turn" })]);
    assert.equal(finished.activeTurn, false);
    assert.equal(finished.activeTurnId, undefined);
    assert.deepEqual(finished.pendingUserInputs, []);
  }
});

test("legacy boundaries own only their unidentified key and cannot overwrite the root interrupt target", () => {
  // Legacy wire input predates the required turnId contract.
  const legacy = [evt({ type: "turn_started" } as RuntimeEventVariant), evt({ type: "user_input_request", requestId: "legacy", prompt: "Continue?" })];
  const finish = evt({ type: "turn_finished", stopReason: "end_turn" });
  assert.equal(deriveSessionTimeline(legacy).activeTurn, true);
  assert.equal(deriveSessionTimeline([...legacy, finish]).activeTurn, false);
  assert.deepEqual(deriveSessionTimeline([...legacy, finish]).pendingUserInputs, []);
  const root = evt({ type: "turn_started", threadId: "root", turnId: "known" });
  const mixed = deriveSessionTimeline([root, ...legacy, finish]);
  assert.equal(mixed.activeTurn, true);
  assert.equal(mixed.activeTurnId, "known");
  assert.deepEqual(mixed.pendingUserInputs.map(input => input.requestId), ["legacy"]);
});

test("completion scopes questions even when their turn start is outside the history page", () => {
  const question = evt({ type: "user_input_request", threadId: "root", turnId: "current", requestId: "paged", prompt: "Choose" });
  assert.equal(deriveSessionTimeline([question, evt({ type: "turn_finished", stopReason: "end_turn" })]).pendingUserInputs.length, 1);
  assert.equal(deriveSessionTimeline([question, evt({ type: "turn_finished", threadId: "root", turnId: "current", stopReason: "end_turn" })]).pendingUserInputs.length, 0);
});

test("Claude's native completion closes the same provisional root turn", () => {
  for (const threadId of [undefined, base.sessionId]) {
    const model = deriveSessionTimeline([
      evt({ type: "turn_started", threadId, turnId: "authored-turn" }),
      evt({ type: "user_input_request", threadId: "claude-native", turnId: "authored-turn", requestId: "business-question", prompt: "Release where?" }),
      evt({ type: "turn_finished", threadId: "claude-native", turnId: "authored-turn", stopReason: "end_turn" }),
    ]);
    assert.equal(model.activeTurn, false);
    assert.equal(model.activeTurnId, undefined);
    assert.deepEqual(model.pendingUserInputs, []);
  }
});

test("child completion clears only its own question and leaves the root active", () => {
  const model = deriveSessionTimeline([
    evt({ type: "turn_started", threadId: "root", turnId: "root-turn" }),
    evt({ type: "user_input_request", threadId: "root", turnId: "root-turn", requestId: "root-question", prompt: "Root?" }),
    evt({ type: "turn_started", threadId: "child", parentThreadId: "root", turnId: "child-turn" }),
    evt({ type: "user_input_request", threadId: "child", parentThreadId: "root", turnId: "child-turn", requestId: "child-question", prompt: "Child?" }),
    evt({ type: "turn_finished", threadId: "child", parentThreadId: "root", turnId: "child-turn", stopReason: "end_turn" }),
  ]);
  assert.equal(model.activeTurn, true);
  assert.equal(model.activeTurnId, "root-turn");
  assert.deepEqual(model.pendingUserInputs.map(input => input.requestId), ["root-question"]);
});

test("appends file_changed and error entries", () => {
  const model = deriveSessionTimeline([
    evt({ type: "file_changed", path: "src/a.ts", changeKind: "modified" }),
    evt({ type: "error", message: "boom", fatal: false }),
  ]);
  assert.deepEqual(model.entries, [
    { kind: "file_changed", path: "src/a.ts", changeKind: "modified" },
    { kind: "error", message: "boom" },
  ]);
});

test("is pure and deterministic for the same input", () => {
  const events: RuntimeEvent[] = [
    evt({ type: "turn_started", turnId: "t1" }),
    evt({ type: "message_chunk", role: "assistant", text: "a" }),
    evt({ type: "tool_call", toolCallId: "tc-1", name: "bash", status: "pending" }),
    evt({ type: "tool_call", toolCallId: "tc-1", name: "bash", status: "completed" }),
  ];
  assert.deepEqual(deriveSessionTimeline(events), deriveSessionTimeline(events));
});

test("identified streams retain equal deltas, replace snapshots and deduplicate event replays", () => {
  const chunk = (eventId: string, text: string, contentMode: "delta" | "snapshot" = "delta") => evt({
    type: "message_chunk", role: "assistant", threadId: "thread", turnId: "turn", itemId: "answer", streamId: "text", eventId, text, contentMode,
  });
  const model = deriveSessionTimeline([
    chunk("1", "ha"), chunk("2", "ha"), chunk("2", "ha"),
    evt({ type: "tool_call", toolCallId: "tool", name: "read", status: "completed" }),
    chunk("3", "hahaha", "snapshot"), chunk("4", "!"),
  ]);
  assert.equal(model.entries.length, 2);
  assert.equal((model.entries[0] as { text: string }).text, "hahaha!");
});

test("same item and tool IDs are isolated across threads and turns", () => {
  const model = deriveSessionTimeline(["main", "child"].flatMap((threadId) => [
    evt({ type: "turn_started", threadId, turnId: "turn" }),
    evt({ type: "message_chunk", role: "assistant", text: threadId, threadId, turnId: "turn", itemId: "same" }),
    evt({ type: "tool_call", toolCallId: "same", name: "read", status: "in_progress", threadId, turnId: "turn", output: "x", outputMode: "delta" }),
    evt({ type: "tool_call", toolCallId: "same", name: "read", status: "completed", threadId, turnId: "turn", output: "x", outputMode: "delta" }),
  ]).concat(evt({ type: "turn_finished", threadId: "main", turnId: "turn", stopReason: "completed" })));
  assert.equal(model.entries.length, 4);
  assert.equal(model.activeTurn, true);
  assert.equal((model.entries[1] as { output: string }).output, "xx");
  assert.equal((model.entries[3] as { output: string }).output, "xx");
});

test("transport event identity disables content deduplication without an item ID", () => {
  const model = deriveSessionTimeline([
    evt({ type: "message_chunk", eventId: "first", role: "assistant", text: "ha" }),
    evt({ type: "message_chunk", eventId: "second", role: "assistant", text: "ha" }),
  ]);
  assert.equal((model.entries[0] as { text: string }).text, "haha");
});

test("tool completion without stream metadata updates the same scoped tool", () => {
  const model = deriveSessionTimeline([
    evt({ type: "tool_call", threadId: "thread", turnId: "turn", toolCallId: "tool", name: "exec", status: "in_progress", streamId: "stdout", output: "hello", outputMode: "delta" }),
    evt({ type: "tool_call", threadId: "thread", turnId: "turn", toolCallId: "tool", name: "exec", status: "completed", output: "hello", outputMode: "snapshot" }),
  ]);
  assert.equal(model.entries.length, 1);
  assert.equal((model.entries[0] as { output: string }).output, "hello");
});

test("asynchronous questions survive turn completion until explicitly resolved", () => {
  const events = [
    evt({type:"turn_started",turnId:"turn"}),
    evt({type:"user_input_request",requestId:"async-question",prompt:"Which plan?",responseMode:"message"}),
    evt({type:"user_input_request",requestId:"rpc-question",prompt:"Continue?",responseMode:"rpc"}),
    evt({type:"turn_finished",turnId:"turn",stopReason:"completed"}),
  ];
  assert.deepEqual(deriveSessionTimeline(events).pendingUserInputs.map(question=>question.requestId),["async-question"]);
  assert.deepEqual(deriveSessionTimeline([...events,evt({type:"user_input_resolved",requestId:"async-question"})]).pendingUserInputs,[]);
});

test("bare and enriched resolutions render one exact question receipt and active interruption stays on the root turn",()=>{
 const response={prompt:"Question",answeredAt:"now",questions:[{id:"choice",header:"Choice",question:"Which?",answers:["Custom"]}]};
 const model=deriveSessionTimeline([
  evt({type:"turn_started",threadId:"root",turnId:"root-turn"}),
  evt({type:"turn_started",threadId:"child",parentThreadId:"root",turnId:"child-turn"}),
  evt({type:"user_input_resolved",requestId:"question"}),
  evt({type:"user_input_resolved",requestId:"question",response,eventId:"native"}),
  evt({type:"user_input_resolved",requestId:"question",response,eventId:"fallback"}),
 ]);
 assert.equal(model.entries.filter(entry=>entry.kind==="user_input_response").length,1);
 assert.equal(model.activeTurnId,"root-turn");
});


test("hook progress updates its native row without ending the active turn", () => {
  const started = evt({ type: "hook_activity", threadId: "t", hookId: "h", eventName: "Stop", status: "running" });
  const turn = evt({ type: "turn_started", threadId: "t", turnId: "turn" });
  const progress = evt({ type: "hook_activity", threadId: "t", turnId: "turn", hookId: "h", eventName: "Stop", status: "running" });
  const pending = deriveSessionTimeline([started, turn, progress]);
  assert.equal(pending.entries.length, 1);
  assert.equal(pending.activeTurn, true);
  const complete = deriveSessionTimeline([started, turn, progress, evt({ type: "hook_activity", threadId: "t", turnId: "turn", hookId: "h", eventName: "Stop", status: "completed", exitCode: 0 })]);
  assert.equal(complete.entries.length, 1);
  assert.equal(complete.entries[0]?.kind, "hook_activity");
  assert.equal(complete.activeTurn, true);
  const other = deriveSessionTimeline([started, evt({ type: "hook_activity", threadId: "other", turnId: "turn", hookId: "h", eventName: "Stop", status: "running" })]);
  assert.equal(other.entries.length, 2);
});


test("equal occurrence IDs in different provider generations remain distinct", () => {
  const event = evt({ type: "message_chunk", eventId: "native-occurrence", role: "assistant", contentMode: "delta", itemId: "native-item", streamId: "text", threadId: "thread", turnId: "turn", text: "repeat" });
  const model = deriveSessionTimeline([{ ...event, runtimeGenerationId: "one" }, { ...event, runtimeGenerationId: "two" }, { ...event, runtimeGenerationId: "two", providerInstanceId: "other" }]);
  assert.equal(model.entries.filter((entry) => entry.kind === "message").map((entry) => entry.kind === "message" ? entry.text : "").join(""), "repeatrepeatrepeat");
});
