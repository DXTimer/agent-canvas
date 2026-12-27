import { expect, test } from "bun:test";
import type { SessionRecord } from "@agent-canvas/shared";
import type { LiveTerminalBackend } from "./terminal-backend-types";
import {
  createTerminalAttachmentRecovery,
  TERMINAL_RECOVERY_MAX_DELAY_MS,
  TERMINAL_RECOVERY_STABLE_MS,
} from "./attachment-recovery";

function harness() {
  let session: SessionRecord | undefined = { id: "worker", status: "running" } as SessionRecord;
  const live = new Map<string, LiveTerminalBackend>();
  const timers = new Map<number, { fn: () => void; delay: number }>();
  let nextTimer = 0;
  let attempts = 0;
  let succeeds = false;
  const recovery = createTerminalAttachmentRecovery({
    getSession: () => session,
    liveTerminalSessions: live,
    canRecover: (session) => session.status === "running",
    reattach: () => {
      attempts++;
      if (succeeds) live.set("worker", {} as LiveTerminalBackend);
    },
    schedule: (fn, delay) => {
      const id = nextTimer++;
      timers.set(id, { fn, delay });
      return id;
    },
    cancel: (id) => timers.delete(id as number),
    random: () => 0.5,
  });
  return {
    recovery,
    live,
    timers,
    attempts: () => attempts,
    delay: () => [...timers.values()][0]?.delay,
    fire: () => {
      const [id, timer] = [...timers.entries()][0]!;
      timers.delete(id);
      timer.fn();
    },
    succeed: () => (succeeds = true),
    stop: () => (session!.status = "stopped"),
    remove: () => (session = undefined),
  };
}

test("viewers share one recovery attempt and cannot shorten its cooldown", () => {
  const h = harness();
  for (let viewer = 0; viewer < 20; viewer++) h.recovery.request("worker");
  expect(h.timers.size).toBe(1);
  expect(h.delay()).toBe(1_000);
  h.fire();
  expect(h.attempts()).toBe(1);
  expect(h.delay()).toBe(2_000);
  for (let viewer = 0; viewer < 20; viewer++) h.recovery.request("worker");
  expect(h.timers.size).toBe(1);
  expect(h.delay()).toBe(2_000);
  h.recovery.dispose();
});

test("repeated failures back off to a bounded polling interval", () => {
  const h = harness();
  h.recovery.request("worker");
  const delays: number[] = [];
  for (let attempt = 0; attempt < 9; attempt++) {
    delays.push(h.delay()!);
    h.fire();
  }
  expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 30_000]);
  expect(h.delay()).toBe(TERMINAL_RECOVERY_MAX_DELAY_MS);
  h.recovery.dispose();
});

test("short-lived reattachments retain backoff, stable attachments reset it", () => {
  const h = harness();
  h.succeed();
  h.recovery.request("worker");
  h.fire();
  expect(h.delay()).toBe(TERMINAL_RECOVERY_STABLE_MS);
  h.live.delete("worker");
  h.recovery.request("worker");
  expect(h.timers.size).toBe(1);
  expect(h.delay()).toBe(2_000);
  h.fire();
  h.fire(); // This exact attachment survived the stability interval.
  expect(h.timers.size).toBe(0);
  h.live.delete("worker");
  h.recovery.request("worker");
  expect(h.delay()).toBe(1_000);
  h.recovery.dispose();
});

test("a pending retry cannot reattach a stopped or deleted session", () => {
  for (const change of ["stop", "remove"] as const) {
    const h = harness();
    h.recovery.request("worker");
    h[change]();
    h.fire();
    expect(h.attempts()).toBe(0);
    expect(h.timers.size).toBe(0);
  }
});

test("an explicit attachment wins over a queued retry", () => {
  const h = harness();
  h.recovery.request("worker");
  const backend = {} as LiveTerminalBackend;
  h.live.set("worker", backend);
  h.fire();
  expect(h.attempts()).toBe(0);
  expect(h.live.get("worker")).toBe(backend);
  h.recovery.dispose();
});

test("shutdown cancels retries and stability checks", () => {
  const h = harness();
  h.recovery.request("worker");
  const staleCallback = [...h.timers.values()][0]!.fn;
  h.recovery.dispose();
  staleCallback();
  h.recovery.request("worker");
  expect(h.timers.size).toBe(0);
  expect(h.attempts()).toBe(0);
});
