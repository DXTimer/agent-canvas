import { expect, test } from "bun:test";
import type { StopSessionResponse } from "@agent-canvas/shared";
import { createSessionStopFence } from "./session-stop-fence";

test("stop fences resume before cleanup starts and through durable settlement, coalescing duplicate stops", async () => {
  const fence = createSessionStopFence();
  let release!: () => void;
  const settlement = new Promise<void>((resolve) => {
    release = resolve;
  });
  let cleanups = 0;
  const result = { session: { id: "session", status: "stopped" } } as StopSessionResponse;
  const stop = () =>
    fence.run("session", async () => {
      cleanups++;
      await settlement;
      return result;
    });
  const first = stop();
  const second = stop();
  expect(first).toBe(second);
  expect(() => fence.assertInputAllowed("session")).toThrow("stop is still being saved");
  expect(() => fence.assertInputAllowed("another-session")).not.toThrow();
  await Promise.resolve();
  expect(cleanups).toBe(1);
  expect(() => fence.assertInputAllowed("session")).toThrow();
  release();
  expect(await first).toBe(result);
  expect(() => fence.assertInputAllowed("session")).not.toThrow();
});

test("failed stop settlement rejects callers and a new explicit stop can retry", async () => {
  const fence = createSessionStopFence();
  const error = new Error("Storage unavailable");
  const first = fence.run("session", async () => {
    throw error;
  });
  await expect(first).rejects.toBe(error);
  const result = { session: { id: "session", status: "stopped" } } as StopSessionResponse;
  expect(await fence.run("session", async () => result)).toBe(result);
});

test("a resume prepared before Stop cannot start a runtime even after Stop has finished", async () => {
  const fence = createSessionStopFence();
  const preparedResume = fence.resumeGuard("session");
  const result = { session: { id: "session", status: "stopped" } } as StopSessionResponse;
  await fence.run("session", async () => result);
  expect(() => preparedResume()).toThrow("stopped while resume was being prepared");
  expect(() => fence.resumeGuard("session")()).not.toThrow();
});
