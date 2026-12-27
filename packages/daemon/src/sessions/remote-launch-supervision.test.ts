import { expect, test } from "bun:test";
import type { SessionAllocationResponse } from "@agent-canvas/shared";
import { superviseRemoteLaunch } from "./remote-launch-supervision";

/**
 * A controllable clock and delay. `delay` resolves on the next tick rather than
 * after real time, so a ten-minute deadline is exercised in microseconds.
 */
function harness(probeAnswers: Array<SessionAllocationResponse | Error>) {
  let clock = 0;
  const probes: number[] = [];
  return {
    now: () => clock,
    probes,
    advance: (ms: number) => {
      clock += ms;
    },
    delay: async (ms: number, signal: AbortSignal) => {
      if (signal.aborted) throw new Error("aborted");
      clock += ms;
      await Promise.resolve();
      if (signal.aborted) throw new Error("aborted");
    },
    probe: async () => {
      const answer = probeAnswers[Math.min(probes.length, probeAnswers.length - 1)];
      probes.push(clock);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

const inProgress = (phase: string): SessionAllocationResponse => ({
  verdict: "in_progress",
  progress: { phase, message: `${phase}…`, startedAt: "s", updatedAt: "u" },
});

test("a launch that keeps reporting progress is never cut off, however long it runs", async () => {
  const h = harness([inProgress("provisioning_worktree")]);
  const phases: string[] = [];
  let release!: (value: string) => void;
  const created = new Promise<string>((resolve) => {
    release = resolve;
  });

  const waiting = superviseRemoteLaunch<string>({
    create: () => created,
    probe: h.probe,
    onRemoteProgress: ({ phase }) => phases.push(phase),
    now: h.now,
    delay: h.delay,
    deadlineMs: 10 * 60_000,
    probeIntervalMs: 30_000,
  });

  // Let the supervisor poll well past the old 30s budget.
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  release("session");
  expect(await waiting).toBe("session");
  expect(h.probes.length).toBeGreaterThan(1);
  // The remote phase is forwarded once, not once per poll.
  expect(phases).toEqual(["provisioning_worktree"]);
});

test("a target that no longer has the launch fails fast instead of waiting out the deadline", async () => {
  const h = harness([{ verdict: "available" }]);
  const waiting = superviseRemoteLaunch<string>({
    create: (signal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      }),
    probe: h.probe,
    now: h.now,
    delay: h.delay,
    deadlineMs: 10 * 60_000,
    probeIntervalMs: 30_000,
  });

  await expect(waiting).rejects.toThrow("no longer running this session launch");
  // One probe was enough; it did not sit for the full deadline.
  expect(h.probes).toHaveLength(1);
});

test("consecutive unanswered probes end the wait, a single blip does not", async () => {
  const unreachable = new Error("connect ECONNREFUSED");
  const h = harness([inProgress("starting_runtime"), unreachable, unreachable, unreachable]);
  const waiting = superviseRemoteLaunch<string>({
    create: (signal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      }),
    probe: h.probe,
    now: h.now,
    delay: h.delay,
    deadlineMs: 10 * 60_000,
    probeIntervalMs: 30_000,
    unreachableLimit: 3,
  });

  await expect(waiting).rejects.toThrow("stopped answering");
  // First probe healthy, then three failures — the limit, not the first blip.
  expect(h.probes).toHaveLength(4);
});

test("a reachable target that claims progress forever still stops at the deadline", async () => {
  const h = harness([inProgress("provisioning_worktree")]);
  const waiting = superviseRemoteLaunch<string>({
    create: (signal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      }),
    probe: h.probe,
    now: h.now,
    delay: h.delay,
    deadlineMs: 2 * 60_000,
    probeIntervalMs: 30_000,
  });

  await expect(waiting).rejects.toThrow("still provisioning");
});

test("a refusal mid-flight surfaces the host's reason, not an abort", async () => {
  const h = harness([{ verdict: "refused", reason: "Host is read-only: Session start." }]);
  const waiting = superviseRemoteLaunch<string>({
    create: (signal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      }),
    probe: h.probe,
    now: h.now,
    delay: h.delay,
  });

  await expect(waiting).rejects.toThrow("Host is read-only: Session start.");
});

test("occupied means the far side finished, so the wait continues for the response", async () => {
  const h = harness([{ verdict: "occupied", reason: "already owns it" }]);
  let release!: (value: string) => void;
  const created = new Promise<string>((resolve) => {
    release = resolve;
  });
  const waiting = superviseRemoteLaunch<string>({
    create: () => created,
    probe: h.probe,
    now: h.now,
    delay: h.delay,
  });
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
  release("session");
  expect(await waiting).toBe("session");
});

test("caller cancellation aborts the create and keeps the caller's own error", async () => {
  const h = harness([inProgress("provisioning_worktree")]);
  const canceller = new AbortController();
  const waiting = superviseRemoteLaunch<string>({
    create: (signal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          const error = new Error("Session launch was canceled.");
          error.name = "AbortError";
          reject(error);
        });
      }),
    probe: h.probe,
    signal: canceller.signal,
    now: h.now,
    delay: h.delay,
  });
  canceller.abort();
  await expect(waiting).rejects.toThrow("Session launch was canceled.");
});
