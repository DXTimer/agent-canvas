import { describe, expect, test } from "bun:test";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { claudeTurnIsActive, quiesceClaudePtySession } from "./claude-relocation-quiesce";

const base = {
  sessionId: "session-1",
  providerKind: "claude-code" as const,
  providerInstanceId: "claude-code",
  timestamp: "2026-08-21T00:00:00.000Z",
};

describe("Claude relocation quiesce", () => {
  test("derives active state from durable turn boundaries", () => {
    const started = { ...base, type: "turn_started" as const, turnId: "turn-1" };
    const finished = { ...base, type: "turn_finished" as const, stopReason: "end_turn" };
    expect(claudeTurnIsActive([started])).toBe(true);
    expect(claudeTurnIsActive([started, finished])).toBe(false);
  });

  test("also waits for provider-owned child work to finish", () => {
    const started = {
      ...base,
      type: "child_work_status" as const,
      workId: "agent-1",
      workKind: "subagent" as const,
      status: "in_progress" as const,
    };
    const finished = { ...started, status: "completed" as const };
    expect(claudeTurnIsActive([started])).toBe(true);
    expect(claudeTurnIsActive([started, finished])).toBe(false);
    expect(claudeTurnIsActive([started, { ...started, status: "paused" }])).toBe(true);
    expect(claudeTurnIsActive([started, { ...started, status: "inactive" }])).toBe(false);
  });

  test("waits for an active turn boundary and transcript stability before stopping", async () => {
    const calls: string[] = [];
    let active = true;
    const started = { ...base, type: "turn_started" as const, turnId: "turn-1" };
    const finished = { ...base, type: "turn_finished" as const, stopReason: "end_turn" };
    await quiesceClaudePtySession({
      history: () => [started, ...(active ? [] : [finished])] as RuntimeEvent[],
      interrupt: () => calls.push("interrupt"),
      stop: () => calls.push("stop"),
      waitForTranscriptStable: async () => {
        calls.push("stable");
      },
      sleep: async () => {
        calls.push("wait");
        active = false;
      },
      idleFenceMs: 0,
    });
    expect(calls).toEqual(["interrupt", "wait", "stable", "wait", "stable", "stop", "stable"]);
  });

  test("does not interrupt an already-idle Claude session", async () => {
    const calls: string[] = [];
    await quiesceClaudePtySession({
      history: () => [],
      interrupt: () => calls.push("interrupt"),
      stop: () => calls.push("stop"),
      waitForTranscriptStable: async () => {
        calls.push("stable");
      },
      idleFenceMs: 0,
    });
    expect(calls).toEqual(["stable", "stable", "stop", "stable"]);
  });

  test("catches a prompt hook that appears after the first idle sample", async () => {
    const calls: string[] = [];
    let active = false;
    let fenceWaits = 0;
    const started = { ...base, type: "turn_started" as const, turnId: "turn-1" };
    const finished = { ...base, type: "turn_finished" as const, stopReason: "end_turn" };
    await quiesceClaudePtySession({
      history: () =>
        [
          ...(active || fenceWaits > 0 ? [started] : []),
          ...(fenceWaits > 1 ? [finished] : []),
        ] as RuntimeEvent[],
      interrupt: () => calls.push("interrupt"),
      stop: () => calls.push("stop"),
      waitForTranscriptStable: async () => {
        calls.push("stable");
      },
      sleep: async () => {
        calls.push("wait");
        fenceWaits += 1;
        active = fenceWaits === 1;
      },
      idleFenceMs: 1,
    });
    expect(calls).toContain("interrupt");
    expect(calls.at(-2)).toBe("stop");
  });

  test("accepts Claude's durable JSONL interruption receipt when no Stop hook fires", async () => {
    const calls: string[] = [];
    let receipt = "older-interruption";
    let waits = 0;
    const started = { ...base, type: "turn_started" as const, turnId: "turn-1" };
    await quiesceClaudePtySession({
      history: () => [started],
      interrupt: () => calls.push("interrupt"),
      stop: () => calls.push("stop"),
      interruptionReceipt: async () => receipt,
      waitForTranscriptStable: async () => {
        calls.push("stable");
      },
      sleep: async () => {
        calls.push("wait");
        waits += 1;
        if (waits === 1) receipt = "new-interruption";
      },
      idleFenceMs: 0,
    });
    expect(calls).toEqual(["interrupt", "wait", "stable", "wait", "stable", "stop", "stable"]);
  });

  test("fails closed and stops the PTY when no turn boundary arrives", async () => {
    let clock = 0;
    const calls: string[] = [];
    const started = { ...base, type: "turn_started" as const, turnId: "turn-1" };
    await expect(
      quiesceClaudePtySession({
        history: () => [started],
        interrupt: () => calls.push("interrupt"),
        stop: () => calls.push("stop"),
        waitForTranscriptStable: async () => undefined,
        sleep: async (milliseconds) => {
          clock += milliseconds;
        },
        now: () => clock,
        timeoutMs: 200,
        pollMs: 100,
        idleFenceMs: 0,
      }),
    ).rejects.toThrow("durable turn boundary");
    expect(calls).toEqual(["interrupt", "stop"]);
  });
});

test("root and child native turns remain independently active during relocation", () => {
  const root: RuntimeEvent = {
    ...base,
    type: "turn_started",
    turnId: "root-turn",
    threadId: "root",
  };
  const child: RuntimeEvent = {
    ...base,
    type: "turn_started",
    turnId: "child-turn",
    threadId: "child",
    parentThreadId: "root",
  };
  const rootEnd: RuntimeEvent = { ...root, type: "turn_finished", stopReason: "completed" };
  const childEnd: RuntimeEvent = { ...child, type: "turn_finished", stopReason: "completed" };
  expect(claudeTurnIsActive([root, child, childEnd])).toBe(true);
  expect(claudeTurnIsActive([root, child, rootEnd])).toBe(true);
  expect(claudeTurnIsActive([root, child, rootEnd, childEnd])).toBe(false);
  expect(claudeTurnIsActive([root, { ...rootEnd, turnId: "stale" }])).toBe(true);
});
