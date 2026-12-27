import { describe, expect, test } from "bun:test";
import type { RuntimeEvent, SessionStatus } from "@agent-canvas/shared";
import {
  applyRuntimeEventSessionState,
  isTerminalSessionStatus,
  type RuntimeEventSessionStateInput,
} from "./runtime-event-session-state";

const base = {
  sessionId: "session-1",
  providerInstanceId: "codex-cli",
  providerKind: "codex-cli" as const,
  timestamp: "2026-07-05T00:00:00.000Z",
};

// Distributive Omit so each variant's discriminant + payload survive.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type RuntimeEventVariant = DistributiveOmit<RuntimeEvent, keyof typeof base>;
const evt = (variant: RuntimeEventVariant): RuntimeEvent =>
  ({ ...base, ...variant }) as RuntimeEvent;

function recorder() {
  const statuses: { sessionId: string; status: SessionStatus }[] = [];
  const resolved: string[] = [];
  // Every call, so a test can assert that status and resolution arrive
  // TOGETHER rather than merely both arriving.
  const calls: RuntimeEventSessionStateInput[] = [];
  const actions = {
    applySessionState: (input: RuntimeEventSessionStateInput) => {
      calls.push(input);
      if (input.status !== undefined) {
        statuses.push({ sessionId: input.sessionId, status: input.status });
      }
      if (input.resolveAttention) resolved.push(input.sessionId);
    },
  };
  return { statuses, resolved, calls, actions };
}

describe("applyRuntimeEventSessionState", () => {
  test("child boundaries cannot clear root attention or finish its session", async () => {
    const r = recorder();
    for (const event of [
      evt({
        type: "turn_started",
        parentThreadId: "root",
        threadId: "child",
        turnId: "child-turn",
      }),
      evt({
        type: "turn_finished",
        parentThreadId: "root",
        threadId: "child",
        turnId: "child-turn",
        stopReason: "end_turn",
      }),
      evt({ type: "session_status", parentThreadId: "root", threadId: "child", status: "failed" }),
    ])
      await applyRuntimeEventSessionState(event, r.actions);
    expect(r.calls).toEqual([]);
  });

  test("async questions retain attention across completion and dismissal clears only the final interaction", async () => {
    const r = recorder();
    let pending = true;
    const actions = {
      ...r.actions,
      pendingInteractions: (_id: string, exclude?: string) => pending && exclude !== "question",
      sessionStatus: () => "needs_attention" as const,
    };
    await applyRuntimeEventSessionState(
      evt({ type: "turn_finished", stopReason: "end_turn" }),
      actions,
    );
    expect(r.calls).toEqual([]);
    await applyRuntimeEventSessionState(evt({ type: "turn_started", turnId: "next" }), actions);
    expect(r.calls.at(-1)).toEqual({
      sessionId: "session-1",
      status: "needs_attention",
      resolveAttention: false,
    });
    await applyRuntimeEventSessionState(
      evt({ type: "session_status", status: "finished" }),
      actions,
    );
    expect(r.calls.at(-1)).toEqual({
      sessionId: "session-1",
      status: "finished",
      resolveAttention: false,
    });
    await applyRuntimeEventSessionState(
      evt({ type: "user_input_resolved", requestId: "other" }),
      actions,
    );
    expect(r.resolved).toEqual([]);
    pending = false;
    await applyRuntimeEventSessionState(
      evt({ type: "user_input_resolved", requestId: "question" }),
      actions,
    );
    expect(r.calls.at(-1)).toEqual({
      sessionId: "session-1",
      status: "running",
      resolveAttention: true,
    });
  });
  test("approval_request flips the session to needs_attention (no resolution)", async () => {
    const { statuses, resolved, actions } = recorder();
    await applyRuntimeEventSessionState(
      evt({ type: "approval_request", requestId: "ar-1", tool: "write" }),
      { ...actions, pendingInteractions: () => true },
    );
    expect(statuses).toEqual([{ sessionId: "session-1", status: "needs_attention" }]);
    expect(resolved).toEqual([]);
  });

  test("user_input_request flips the session to needs_attention (no resolution)", async () => {
    const { statuses, resolved, actions } = recorder();
    await applyRuntimeEventSessionState(
      evt({ type: "user_input_request", requestId: "ui-1", prompt: "Pick one" }),
      { ...actions, pendingInteractions: () => true },
    );
    expect(statuses).toEqual([{ sessionId: "session-1", status: "needs_attention" }]);
    expect(resolved).toEqual([]);
  });

  test("approve -> finish: a terminal session_status applies finished AND resolves attention", async () => {
    // The observed approval flow: parked in needs_attention on the approval, then it
    // finishes. The finish must land as `finished` AND clear the open item.
    const { statuses, resolved, actions } = recorder();
    await applyRuntimeEventSessionState(
      evt({ type: "approval_request", requestId: "ar-1", tool: "write" }),
      actions,
    );
    await applyRuntimeEventSessionState(
      evt({ type: "session_status", status: "finished" }),
      actions,
    );
    expect(statuses).toEqual([
      { sessionId: "session-1", status: "needs_attention" },
      { sessionId: "session-1", status: "finished" },
    ]);
    expect(resolved).toEqual(["session-1"]);
  });

  test("failed and stopped are terminal too and resolve attention", async () => {
    for (const status of ["failed", "stopped"] as const) {
      const { statuses, resolved, actions } = recorder();
      await applyRuntimeEventSessionState(evt({ type: "session_status", status }), actions);
      expect(statuses).toEqual([{ sessionId: "session-1", status }]);
      expect(resolved).toEqual(["session-1"]);
    }
  });

  test("a NON-terminal session_status (running) does NOT clear an awaiting-input session", async () => {
    const { statuses, resolved, actions } = recorder();
    await applyRuntimeEventSessionState(
      evt({ type: "user_input_request", requestId: "ui-1", prompt: "?" }),
      actions,
    );
    // The session is genuinely still awaiting input; a running heartbeat must not
    // force a status write nor resolve the still-open attention item.
    await applyRuntimeEventSessionState(evt({ type: "session_status", status: "running" }), {
      ...actions,
      pendingInteractions: () => true,
    });
    expect(statuses).toEqual([
      { sessionId: "session-1", status: "needs_attention" },
      { sessionId: "session-1", status: "needs_attention" },
    ]);
    expect(resolved).toEqual([]);
  });

  test("turn_started marks the session running and clears prior attention", async () => {
    const { statuses, resolved, actions } = recorder();
    await applyRuntimeEventSessionState(evt({ type: "turn_started", turnId: "turn-1" }), actions);
    expect(statuses).toEqual([{ sessionId: "session-1", status: "running" }]);
    expect(resolved).toEqual(["session-1"]);
  });

  test("active child work keeps the durable parent session running", async () => {
    const { statuses, resolved, actions } = recorder();
    await applyRuntimeEventSessionState(
      evt({
        type: "child_work_status",
        workId: "agent-1",
        workKind: "subagent",
        status: "in_progress",
      }),
      actions,
    );
    expect(statuses).toEqual([{ sessionId: "session-1", status: "running" }]);
    expect(resolved).toEqual([]);
  });

  test("child work cannot hide a pending question or approval", async () => {
    const { statuses, resolved, actions } = recorder();
    await applyRuntimeEventSessionState(
      evt({
        type: "child_work_status",
        workId: "child",
        workKind: "subagent",
        status: "in_progress",
      }),
      { ...actions, pendingInteractions: () => true },
    );
    expect(statuses).toEqual([{ sessionId: "session-1", status: "needs_attention" }]);
    expect(resolved).toEqual([]);
  });

  test("turn_finished clears stale input before its review item is recorded", async () => {
    const { statuses, resolved, actions } = recorder();
    await applyRuntimeEventSessionState(
      evt({ type: "turn_finished", stopReason: "end_turn" }),
      actions,
    );
    expect(statuses).toEqual([]);
    expect(resolved).toEqual(["session-1"]);
  });

  test("'stopping' is transient and never resolves interactions", async () => {
    const { statuses, resolved, actions } = recorder();
    await applyRuntimeEventSessionState(
      evt({ type: "session_status", status: "stopping" }),
      actions,
    );
    expect(statuses).toEqual([{ sessionId: "session-1", status: "stopping" }]);
    expect(resolved).toEqual([]);
  });

  test("unrelated events (message_chunk) have no session-state side effects", async () => {
    const { statuses, resolved, actions } = recorder();
    await applyRuntimeEventSessionState(
      evt({ type: "message_chunk", role: "assistant", text: "hi" }),
      actions,
    );
    expect(statuses).toEqual([]);
    expect(resolved).toEqual([]);
  });

  test("isTerminalSessionStatus flags only finished/failed/stopped", async () => {
    expect(isTerminalSessionStatus("finished")).toBe(true);
    expect(isTerminalSessionStatus("failed")).toBe(true);
    expect(isTerminalSessionStatus("stopped")).toBe(true);
    expect(isTerminalSessionStatus("running")).toBe(false);
    expect(isTerminalSessionStatus("needs_attention")).toBe(false);
    expect(isTerminalSessionStatus("stopping")).toBe(false);
  });

  test("status and attention resolution arrive as ONE call, not two", async () => {
    // The whole point of the fused operation. Two calls would be two chances to
    // interleave — and, before the transaction, two chances to crash between —
    // which is exactly the stale "NEEDS INPUT" badge this pairing prevents.
    const { calls, actions } = recorder();
    await applyRuntimeEventSessionState(
      evt({ type: "session_status", status: "finished" }),
      actions,
    );
    expect(calls).toEqual([{ sessionId: "session-1", status: "finished", resolveAttention: true }]);
  });

  test("turn_started is the same paired shape as a terminal status", async () => {
    const { calls, actions } = recorder();
    await applyRuntimeEventSessionState(evt({ type: "turn_started", turnId: "t-1" }), actions);
    expect(calls).toEqual([{ sessionId: "session-1", status: "running", resolveAttention: true }]);
  });

  test("an event that triggers no branch never reaches the database", async () => {
    // Message chunks are the bulk of the stream. A round trip per chunk would
    // put more on the queue than moving these writes off the thread takes off.
    const { calls, actions } = recorder();
    await applyRuntimeEventSessionState(
      evt({ type: "message_chunk", role: "assistant", text: "hello" }),
      actions,
    );
    await applyRuntimeEventSessionState(
      evt({ type: "session_status", status: "running" }),
      actions,
    );
    expect(calls).toEqual([{ sessionId: "session-1", status: "running", resolveAttention: false }]);
  });
});
