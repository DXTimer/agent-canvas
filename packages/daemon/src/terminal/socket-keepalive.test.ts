import { describe, expect, test } from "bun:test";
import { keepSocketAlive, type KeepaliveSocket } from "./socket-keepalive";

function fakeSocket() {
  const pongListeners = new Set<() => void>();
  const calls = { pings: 0, terminates: 0 };
  const socket: KeepaliveSocket & { pong: () => void; listenerCount: () => number } = {
    ping: () => {
      calls.pings += 1;
    },
    terminate: () => {
      calls.terminates += 1;
    },
    on: (_event, listener) => pongListeners.add(listener),
    off: (_event, listener) => pongListeners.delete(listener),
    pong: () => {
      for (const listener of [...pongListeners]) listener();
    },
    listenerCount: () => pongListeners.size,
  };
  return { socket, calls };
}

/** A manual interval: the test decides when each tick happens. */
function manualSchedule() {
  const ticks: (() => void)[] = [];
  let cancelled = false;
  const schedule = (tick: () => void) => {
    ticks.push(tick);
    return () => {
      cancelled = true;
    };
  };
  return {
    schedule,
    fire: (times = 1) => {
      for (let index = 0; index < times; index += 1) {
        if (cancelled) return;
        for (const tick of ticks) tick();
      }
    },
    cancelled: () => cancelled,
  };
}

describe("keepSocketAlive", () => {
  test("pings a responsive socket and never terminates it", () => {
    const { socket, calls } = fakeSocket();
    const clock = manualSchedule();
    keepSocketAlive(socket, 10, clock.schedule);

    for (let round = 0; round < 3; round += 1) {
      clock.fire();
      socket.pong();
    }

    expect(calls.pings).toBe(3);
    expect(calls.terminates).toBe(0);
  });

  test("terminates a socket that misses a whole interval", () => {
    const { socket, calls } = fakeSocket();
    const clock = manualSchedule();
    keepSocketAlive(socket, 10, clock.schedule);

    // First tick pings and arms the deadline; the second finds no pong.
    clock.fire();
    expect(calls.pings).toBe(1);
    expect(calls.terminates).toBe(0);

    clock.fire();
    expect(calls.terminates).toBe(1);
  });

  test("a late pong rescues the socket before the next deadline", () => {
    const { socket, calls } = fakeSocket();
    const clock = manualSchedule();
    keepSocketAlive(socket, 10, clock.schedule);

    clock.fire();
    socket.pong();
    clock.fire();

    expect(calls.terminates).toBe(0);
    expect(calls.pings).toBe(2);
  });

  test("stop halts the timer and detaches the pong listener", () => {
    const { socket, calls } = fakeSocket();
    const clock = manualSchedule();
    const stop = keepSocketAlive(socket, 10, clock.schedule);
    expect(socket.listenerCount()).toBe(1);

    stop();
    clock.fire(3);

    expect(clock.cancelled()).toBe(true);
    expect(calls.pings).toBe(0);
    expect(calls.terminates).toBe(0);
    expect(socket.listenerCount()).toBe(0);
  });

  test("stop is idempotent", () => {
    const { socket } = fakeSocket();
    const stop = keepSocketAlive(socket, 10, manualSchedule().schedule);
    stop();
    expect(() => stop()).not.toThrow();
  });
});

describe("application-level keepalive", () => {
  test("onPing fires once per healthy tick and never on the terminate branch", () => {
    const { socket, calls } = fakeSocket();
    const clock = manualSchedule();
    let keepalives = 0;
    keepSocketAlive(socket, 15_000, clock.schedule, () => {
      keepalives += 1;
    });

    clock.fire();
    expect(keepalives).toBe(1);
    expect(calls.pings).toBe(1);

    // Peer answers: next tick is healthy too.
    socket.pong();
    clock.fire();
    expect(keepalives).toBe(2);

    // No pong: the tick terminates instead, and must emit no keepalive.
    clock.fire();
    expect(calls.terminates).toBe(1);
    expect(keepalives).toBe(2);
  });
});
