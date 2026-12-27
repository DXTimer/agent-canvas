import { expect, test } from "bun:test";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { createRuntimeEventCoalescer } from "./runtime-event-coalescer";

const event = (id: string, extra: Record<string, unknown> = {}): RuntimeEvent =>
  ({
    type: "message_chunk",
    role: "assistant",
    contentMode: "delta",
    sessionId: "s",
    providerInstanceId: "p",
    providerKind: "codex-cli",
    runtimeGenerationId: "g",
    timestamp: `2026-10-01T00:00:00.${id.padStart(3, "0")}Z`,
    eventId: id,
    threadId: "thread",
    turnId: "turn",
    itemId: "item",
    streamId: "text",
    text: id,
    ...extra,
  }) as RuntimeEvent;
function clock() {
  let time = 0;
  let id = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => time,
    setTimer: (fn: () => void, delay: number) => {
      timers.set(++id, { at: time + delay, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer: ReturnType<typeof setTimeout>) => {
      timers.delete(timer as unknown as number);
    },
    advance: (ms: number) => {
      time += ms;
      for (const [id, timer] of timers)
        if (timer.at <= time) {
          timers.delete(id);
          timer.fn();
        }
    },
  };
}
test("first token is immediate and trailing deadlines cannot slide under sustained input", async () => {
  const emitted: RuntimeEvent[] = [];
  const timer = clock();
  const coalescer = createRuntimeEventCoalescer({
    ...timer,
    emit: (event) => {
      emitted.push(event);
    },
    windowMs: 10,
  });
  coalescer.push(event("1"));
  expect(emitted).toHaveLength(1);
  timer.advance(3);
  coalescer.push(event("2"));
  timer.advance(3);
  coalescer.push(event("3"));
  timer.advance(4);
  expect(emitted[1]).toMatchObject({
    text: "23",
    textBatch: [
      { eventId: "2", bytes: 1 },
      { eventId: "3", bytes: 1 },
    ],
  });
  timer.advance(10);
  coalescer.push(event("4"));
  expect(emitted).toHaveLength(3);
  await coalescer.drain();
});
test("each identity axis and every non-delta boundary flushes pending text in order", async () => {
  for (const change of [
    { providerInstanceId: "p2" },
    { runtimeGenerationId: "g2" },
    { threadId: "child", parentThreadId: "thread" },
    { turnId: "t2" },
    { itemId: "i2" },
    { streamId: "thought" },
    { role: "thought" },
    { contentMode: "snapshot" },
    { itemId: undefined },
    { role: "user" },
    { type: "turn_finished", stopReason: "interrupted" },
    { type: "error", fatal: false, message: "diagnostic" },
    { type: "approval_request", requestId: "r", tool: "shell" },
  ]) {
    const emitted: RuntimeEvent[] = [];
    const coalescer = createRuntimeEventCoalescer({
      ...clock(),
      emit: (event) => {
        emitted.push(event);
      },
    });
    coalescer.push(event("1"));
    coalescer.push(event("2"));
    coalescer.push(event("3", change));
    expect(emitted.map((event) => event.eventId)).toEqual(["1", "2", "3"]);
    await coalescer.drain();
  }
});
test("interleaved sessions have independent deadlines and Unicode uses byte caps", async () => {
  const emitted: RuntimeEvent[] = [];
  const timer = clock();
  const coalescer = createRuntimeEventCoalescer({
    ...timer,
    byteCap: 4,
    emit: (event) => {
      emitted.push(event);
    },
  });
  coalescer.push(event("1"));
  coalescer.push(event("2", { text: "é" }));
  coalescer.push(event("3", { sessionId: "other" }));
  coalescer.push(event("4", { text: "é" }));
  coalescer.push(event("5", { text: "🦋" }));
  expect(emitted.map((event) => (event.type === "message_chunk" ? event.text : ""))).toEqual([
    "1",
    "3",
    "éé",
    "🦋",
  ]);
  await coalescer.drain();
  expect(coalescer.bufferedBytes).toBe(0);
});
test("drain awaits commits and propagates failure to source acknowledgements", async () => {
  const gate = Promise.withResolvers<void>();
  const emitted: RuntimeEvent[] = [];
  const coalescer = createRuntimeEventCoalescer({
    ...clock(),
    emit: async (event) => {
      emitted.push(event);
      await gate.promise;
    },
  });
  coalescer.push(event("1"));
  coalescer.push(event("2"));
  let drained = false;
  const draining = coalescer.drain().then(() => {
    drained = true;
  });
  await Promise.resolve();
  expect(drained).toBe(false);
  expect(emitted).toHaveLength(2);
  gate.resolve();
  await draining;
  expect(drained).toBe(true);
  const failing = createRuntimeEventCoalescer({
    emit: async () => {
      throw new Error("failed commit");
    },
  });
  failing.push(event("3"));
  await expect(failing.drain()).rejects.toThrow("Canonical runtime commits failed");
});

test("constituent and serialized payload caps flush before accepting another occurrence", async () => {
  const emitted: RuntimeEvent[] = [];
  const coalescer = createRuntimeEventCoalescer({
    ...clock(),
    byteCap: 8192,
    emit: (event) => {
      emitted.push(event);
    },
  });
  for (let index = 0; index < 67; index++) coalescer.push(event(String(index), { text: "é" }));
  await coalescer.drain();
  expect(emitted[1]?.textBatch).toHaveLength(64);
  expect(emitted.reduce((total, value) => total + (value.textBatch?.length ?? 1), 0)).toBe(67);
  const large: RuntimeEvent[] = [];
  const payload = createRuntimeEventCoalescer({
    ...clock(),
    byteCap: 8192,
    emit: (event) => {
      large.push(event);
    },
  });
  for (let index = 0; index < 30; index++)
    payload.push(event("x".repeat(4096) + index, { text: "x" }));
  await payload.drain();
  expect(large.length).toBeGreaterThan(2);
  expect(large.every((event) => Buffer.byteLength(JSON.stringify(event)) <= 64 * 1024)).toBe(true);
});

test("text without a producer occurrence identity remains a separate event", async () => {
  const emitted: RuntimeEvent[] = [];
  const coalescer = createRuntimeEventCoalescer({
    ...clock(),
    emit: (event) => {
      emitted.push(event);
    },
  });
  coalescer.push(event("first"));
  coalescer.push(event("pending"));
  coalescer.push(event("unknown", { eventId: undefined }));
  coalescer.push(event("unknown-again", { eventId: undefined }));
  await coalescer.drain();
  expect(emitted).toHaveLength(4);
  expect(emitted.every((event) => (event.textBatch?.length ?? 1) === 1)).toBe(true);
});

test("idle batching state expires and pending duplicate constituents are not folded twice", async () => {
  const timer = clock();
  const emitted: RuntimeEvent[] = [];
  const coalescer = createRuntimeEventCoalescer({
    ...timer,
    emit: (event) => {
      emitted.push(event);
    },
    windowMs: 10,
  });
  coalescer.push(event("1"));
  coalescer.push(event("2"));
  coalescer.push(event("2"));
  timer.advance(10);
  expect(emitted.map((event) => (event.type === "message_chunk" ? event.text : ""))).toEqual([
    "1",
    "2",
  ]);
  timer.advance(10);
  expect(coalescer.activeSessionCount).toBe(0);
  for (let index = 0; index < 100; index++)
    coalescer.push(event(String(index), { sessionId: String(index) }));
  expect(coalescer.activeSessionCount).toBe(100);
  timer.advance(10);
  expect(coalescer.activeSessionCount).toBe(0);
  await coalescer.drain();
});
