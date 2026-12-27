import { expect, test } from "bun:test";
import { runBulkSessionAction, runDeleteAndCleanup } from "./bulk-session-actions";

test("bulk session actions report partial success without skipping later sessions", async () => {
  const visited: string[] = [];
  const result = await runBulkSessionAction(["one", "two", "three"], async (sessionId) => {
    visited.push(sessionId);
    if (sessionId === "two") throw new Error("provider unavailable");
  });

  expect(visited).toEqual(["one", "two", "three"]);
  expect(result).toEqual({
    succeeded: ["one", "three"],
    failed: [{ sessionId: "two", message: "provider unavailable" }],
  });
});

test("delete and cleanup durably queues inventory before deleting sessions", async () => {
  const order: string[] = [];
  const result = await runDeleteAndCleanup({
    sessionIds: ["one", "two", "three"],
    cleanupTargets: [
      { contextId: "safe", referencingSessionIds: ["one"] },
      { contextId: "blocked", referencingSessionIds: ["two", "three"] },
    ],
    deleteSession: async (sessionId) => {
      order.push(`delete:${sessionId}`);
    },
    cleanupContext: async (contextId) => {
      order.push(`queue:${contextId}`);
      if (contextId === "blocked") throw new Error("queue unavailable");
    },
  });

  expect(order).toEqual(["queue:safe", "queue:blocked", "delete:one"]);
  expect(result.deletion.failed).toEqual([
    {
      sessionId: "two",
      message: "Workspace cleanup inventory could not be queued; session was retained.",
    },
    {
      sessionId: "three",
      message: "Workspace cleanup inventory could not be queued; session was retained.",
    },
  ]);
  expect(result.cleanup.succeeded).toEqual(["safe"]);
  expect(result.cleanupSkippedAfterDeleteFailure).toBe(0);
});
