import { expect, test } from "bun:test";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { createSerialQueue } from "./serial-queue";
import { createAwaitedRuntimeEventIngress } from "./runtime-event-ingress";

const event: RuntimeEvent = {
  type: "turn_finished",
  stopReason: "completed",
  sessionId: "s",
  turnId: "old",
  providerInstanceId: "codex",
  providerKind: "codex-cli",
  timestamp: "2026-09-20T00:00:00Z",
};

test("recovery checks native turn identity inside the persistence queue and waits for durable ingestion", async () => {
  const queue = createSerialQueue();
  let active = "old";
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ingested: RuntimeEvent[] = [];
  queue.push(async () => {
    await gate;
    active = "new";
  });
  const emit = createAwaitedRuntimeEventIngress({
    queue,
    activeTurn: () => active,
    ingest: async (item) => {
      ingested.push(item);
    },
  });
  let settled = false;
  const stale = emit(event, "old").then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  release();
  await stale;
  expect(ingested).toEqual([]);
  await emit({ ...event, turnId: "new" }, "new");
  expect(ingested.map((item) => item.turnId)).toEqual(["new"]);
  await emit({ ...event, type: "notice", text: "local response" });
  expect(ingested).toHaveLength(2);
});

test("local persistence failure rejects its caller without poisoning later native events", async () => {
  const queue = createSerialQueue();
  let count = 0;
  const emit = createAwaitedRuntimeEventIngress({
    queue,
    activeTurn: () => "old",
    ingest: async () => {
      count++;
      if (count === 1) throw new Error("database unavailable");
    },
  });
  await expect(emit(event, "old")).rejects.toThrow("database unavailable");
  await emit(event, "old");
  expect(count).toBe(2);
});
