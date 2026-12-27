import { strict as assert } from "node:assert";
import test from "node:test";

import {
  DROPPED_OUTPUT_MARKER,
  TERMINAL_FLOW_CONTROL_LIMITS,
  TerminalClientChannel,
} from "./client-flow-control";
import type { TerminalSnapshot } from "./terminal-backend-types";

const { highWaterUnits, lowWaterUnits, pendingCapUnits } = TERMINAL_FLOW_CONTROL_LIMITS;

function fakeSocket() {
  const sent: string[] = [];
  return {
    sent,
    socket: {
      readyState: 1,
      OPEN: 1,
      send(data: string) {
        sent.push(data);
      },
    },
  };
}

const block = (units: number, fill = "x") => fill.repeat(units);

await test("a client that never acks keeps today's raw-send behaviour", async () => {
  const { sent, socket } = fakeSocket();
  const channel = new TerminalClientChannel({ socket });
  // Far past every watermark: an un-acking client must not be throttled, or an
  // older build would silently stall instead of degrading.
  for (let i = 0; i < 20; i += 1) channel.send(block(1_000_000));
  assert.equal(sent.length, 20);
  assert.equal(channel.stats.queuedUnits, 0);
  assert.equal(channel.stats.ackAware, false);
});

await test("below the high-water mark output passes straight through", async () => {
  const { sent, socket } = fakeSocket();
  const channel = new TerminalClientChannel({ socket });
  channel.ack(0); // arms flow control without crediting anything
  channel.send(block(1000));
  channel.send(block(1000));
  assert.equal(sent.length, 2);
  assert.equal(channel.stats.unackedUnits, 2000);
  assert.equal(channel.stats.queuedUnits, 0);
});

await test("output queues past the high-water mark and drains in order on ack", async () => {
  const { sent, socket } = fakeSocket();
  const channel = new TerminalClientChannel({ socket });
  channel.ack(0);
  channel.send(block(highWaterUnits, "a")); // sent, now at the mark
  channel.send(block(10, "b")); // queued
  channel.send(block(10, "c")); // queued
  assert.equal(sent.length, 1);
  assert.equal(channel.stats.queuedUnits, 20);

  channel.ack(highWaterUnits);
  assert.deepEqual(
    sent.map((chunk) => chunk[0]),
    ["a", "b", "c"],
    "queued frames must drain in the order they were produced",
  );
  assert.equal(channel.stats.queuedUnits, 0);
});

await test("breaching the pending cap drops the backlog and resyncs once drained", async () => {
  const { sent, socket } = fakeSocket();
  const channel = new TerminalClientChannel({
    socket,
    getResyncSnapshot: () => "SNAPSHOT",
  });
  channel.ack(0);
  channel.send(block(highWaterUnits, "a"));
  // Queue past the cap.
  let queued = 0;
  while (queued <= pendingCapUnits) {
    channel.send(block(500_000, "b"));
    queued += 500_000;
  }
  assert.equal(channel.stats.overflowed, true);
  assert.equal(channel.stats.queuedUnits, 0, "the abandoned backlog is not retained");

  // Still above the low-water mark: no resync yet.
  channel.ack(highWaterUnits - lowWaterUnits - 1);
  assert.equal(sent.filter((chunk) => chunk === "SNAPSHOT").length, 0);

  channel.ack(highWaterUnits);
  const snapshots = sent.filter((chunk) => chunk === "SNAPSHOT");
  assert.equal(snapshots.length, 1, "exactly one resync when the client catches up");
  assert.equal(channel.stats.overflowed, false);
});

await test("a backend with no snapshot says so instead of losing output silently", async () => {
  const { sent, socket } = fakeSocket();
  const channel = new TerminalClientChannel({ socket }); // node-pty: no snapshot
  channel.ack(0);
  channel.send(block(highWaterUnits, "a"));
  let queued = 0;
  while (queued <= pendingCapUnits) {
    channel.send(block(500_000, "b"));
    queued += 500_000;
  }
  channel.ack(highWaterUnits);
  assert.equal(sent.at(-1), DROPPED_OUTPUT_MARKER);
});

await test("a disposed channel stops sending and drops its queue", async () => {
  const { sent, socket } = fakeSocket();
  const channel = new TerminalClientChannel({ socket });
  channel.ack(0);
  channel.send(block(highWaterUnits, "a"));
  channel.send(block(10, "b"));
  const before = sent.length;
  channel.dispose();
  channel.send(block(10, "c"));
  channel.ack(highWaterUnits);
  assert.equal(sent.length, before, "nothing is sent after dispose");
  assert.equal(channel.stats.queuedUnits, 0);
});

await test("a closed socket is never written to", async () => {
  const sent: string[] = [];
  const channel = new TerminalClientChannel({
    socket: { readyState: 3, OPEN: 1, send: (d: string) => sent.push(d) },
  });
  channel.send("hello");
  assert.equal(sent.length, 0);
});

await test("queued output keeps its original geometry and resync uses the current geometry", () => {
  const sent: Array<string | Uint8Array> = [];
  let cols = 120;
  const channel = new TerminalClientChannel({
    socket: {
      readyState: 1,
      OPEN: 1,
      send: (data) => {
        sent.push(data);
      },
    },
    encodeOutput: (data) => new TextEncoder().encode(JSON.stringify({ cols, data })),
    getResyncSnapshot: () => "SNAPSHOT",
  });
  channel.ack(0);
  channel.send(block(highWaterUnits));
  channel.send("OLD_GRID");
  cols = 80;
  channel.send("NEW_GRID");
  channel.ack(highWaterUnits);
  const decode = (frame: string | Uint8Array) =>
    JSON.parse(typeof frame === "string" ? frame : new TextDecoder().decode(frame));
  assert.deepEqual(sent.slice(1).map(decode), [
    { cols: 120, data: "OLD_GRID" },
    { cols: 80, data: "NEW_GRID" },
  ]);
  assert.equal(channel.stats.unackedUnits, "OLD_GRIDNEW_GRID".length);
  channel.send(block(highWaterUnits));
  channel.send(block(pendingCapUnits + 1));
  cols = 100;
  channel.ack(highWaterUnits + 100);
  assert.deepEqual(decode(sent.at(-1)!), { cols: 100, data: "SNAPSHOT" });
});

await test("an async snapshot discards covered output and preserves later output only for its viewer", async () => {
  const viewer = fakeSocket();
  const other = fakeSocket();
  const channel = new TerminalClientChannel({ socket: viewer.socket });
  const fast = new TerminalClientChannel({ socket: other.socket });
  let resolve!: (snapshot: TerminalSnapshot) => void;
  const capture = channel.resync(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  for (const client of [channel, fast]) {
    client.send("covered footer", 7);
    client.send("later output", 8);
  }
  channel.ack(0);
  assert.deepEqual(viewer.sent, [], "acks must not drain live bytes before the snapshot");
  resolve({ data: "SNAPSHOT", sequence: 7 });
  assert.equal(await capture, true);
  channel.send("late covered footer", 7);
  assert.deepEqual(viewer.sent, ["SNAPSHOT", "later output"]);
  assert.deepEqual(other.sent, ["covered footer", "later output"]);
  assert.equal(channel.stats.unackedUnits, "SNAPSHOTlater output".length);
});

await test("snapshot failure drains buffered output and disposal cancels a pending replay", async () => {
  const { sent, socket } = fakeSocket();
  const channel = new TerminalClientChannel({ socket });
  let reject!: (error: Error) => void;
  const capture = channel.resync(
    () =>
      new Promise((_done, fail) => {
        reject = fail;
      }),
  );
  channel.send("keep this", 1);
  reject(new Error("capture interrupted"));
  assert.equal(await capture, false);
  assert.deepEqual(sent, ["keep this"]);
  const pending = channel.resync(async () => ({ data: "STALE", sequence: 1 }));
  channel.dispose();
  assert.equal(await pending, false);
  assert.deepEqual(sent, ["keep this"]);
});

await test("a newer replay replaces an older snapshot still waiting behind backpressure", async () => {
  const { sent, socket } = fakeSocket();
  const channel = new TerminalClientChannel({ socket });
  channel.ack(0);
  channel.send(block(highWaterUnits));
  await channel.resync(() => ({ data: "OLD SNAPSHOT", sequence: 4 }));
  channel.send("covered by new snapshot", 5);
  await channel.resync(() => ({ data: "NEW SNAPSHOT", sequence: 5 }));
  channel.send("later", 6);
  channel.ack(highWaterUnits);
  assert.deepEqual(sent.slice(1), ["NEW SNAPSHOT", "later"]);
});
