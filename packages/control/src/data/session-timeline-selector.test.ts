import { expect, test } from "bun:test";
import type { ApprovalLifecycleRecord, RuntimeEvent } from "@agent-canvas/shared";
import { selectSessionTimeline } from "./session-timeline-selector";

const base = {
  sessionId: "session",
  providerKind: "codex-cli" as const,
  providerInstanceId: "codex",
  timestamp: "2026-09-29T00:00:00Z",
  threadId: "thread",
  turnId: "turn",
};

test("unchanged transcript reuses its model across fleet renders", () => {
  const events: RuntimeEvent[] = [
    { ...base, type: "message_chunk", itemId: "message", role: "assistant", text: "hello" },
  ];
  const first = selectSessionTimeline(events);
  for (let tick = 0; tick < 100; tick++) expect(selectSessionTimeline(events)).toBe(first);
  expect(selectSessionTimeline()).toBe(selectSessionTimeline());
  const updated = selectSessionTimeline([
    ...events,
    { ...base, type: "message_chunk", itemId: "message", role: "assistant", text: " again" },
  ]);
  expect(updated).not.toBe(first);
  expect(updated.entries[0]).toMatchObject({ text: "hello again" });
  expect(first.entries[0]).toMatchObject({ text: "hello" });
});

test("approval, answer and lifecycle changes invalidate without new runtime events", () => {
  const events: RuntimeEvent[] = [
    { ...base, type: "turn_started" },
    { ...base, type: "user_input_request", requestId: "question", prompt: "Which branch?" },
  ];
  const approval: ApprovalLifecycleRecord = {
    ...base,
    approvalId: "occurrence",
    bindingId: "binding",
    requestId: "approval",
    tool: "write",
    requestedAt: base.timestamp,
    sequence: 1,
    state: "pending",
  };
  const approvals = [approval];
  const running = selectSessionTimeline(events, undefined, approvals, "running");
  expect(running.pendingApprovals).toHaveLength(1);
  expect(running.pendingUserInputs).toHaveLength(1);
  expect(running.activeTurn).toBe(true);
  const answered = selectSessionTimeline(events, ["question"], approvals, "running");
  expect(answered.pendingUserInputs).toHaveLength(0);
  expect(answered.pendingApprovals).toHaveLength(1);
  const stopped = selectSessionTimeline(events, undefined, [], "stopped");
  expect(stopped.activeTurn).toBe(false);
  expect(stopped.pendingApprovals).toHaveLength(0);
  expect(running.activeTurn).toBe(true);
});
