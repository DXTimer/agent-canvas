import { strict as assert } from "node:assert";
import test from "node:test";

import { TERMINAL_ACK_QUANTUM_UNITS, createTerminalAckTracker } from "./terminalFlowControl";

function fakeSocket(readyState = 1) {
  const sent: string[] = [];
  return { sent, socket: { readyState, send: (data: string) => sent.push(data) } };
}

test("small writes batch instead of acking per frame", () => {
  const { sent, socket } = fakeSocket();
  const tracker = createTerminalAckTracker(socket);
  for (let i = 0; i < 10; i += 1) tracker.onParsed(100);
  assert.equal(sent.length, 0, "1 KB of output must not cost 10 ack frames");
  tracker.dispose();
});

test("crossing the quantum flushes one ack carrying the whole batch", () => {
  const { sent, socket } = fakeSocket();
  const tracker = createTerminalAckTracker(socket);
  tracker.onParsed(TERMINAL_ACK_QUANTUM_UNITS - 1);
  assert.equal(sent.length, 0);
  tracker.onParsed(5);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0]), {
    type: "ack",
    units: TERMINAL_ACK_QUANTUM_UNITS + 4,
  });
  tracker.dispose();
});

test("a trailing residue drains once output goes quiet", async () => {
  const { sent, socket } = fakeSocket();
  const tracker = createTerminalAckTracker(socket);
  tracker.onParsed(10);
  assert.equal(sent.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(sent.length, 1, "the daemon must not hold credit for a partial batch forever");
  assert.deepEqual(JSON.parse(sent[0]), { type: "ack", units: 10 });
  tracker.dispose();
});

test("a closed socket is never acked to", () => {
  const { sent, socket } = fakeSocket(3);
  const tracker = createTerminalAckTracker(socket);
  tracker.onParsed(TERMINAL_ACK_QUANTUM_UNITS + 1);
  assert.equal(sent.length, 0);
  tracker.dispose();
});

test("dispose cancels a pending trailing ack", async () => {
  const { sent, socket } = fakeSocket();
  const tracker = createTerminalAckTracker(socket);
  tracker.onParsed(10);
  tracker.dispose();
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(sent.length, 0);
});
