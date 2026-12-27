import { strict as assert } from "node:assert";
import test from "node:test";
import { FleetStore } from "./store";

/**
 * The stall watchdog exists for one case: an `EventSource` that is OPEN and
 * delivering nothing. The browser only retries a connection it OBSERVED fail,
 * so a half-open one (a slept laptop, a moved network path) never errors, never
 * reconnects, and `connect()` refuses to replace it while `this.stream` is a
 * live object. Everything downstream then ages out against a running clock —
 * host records stop advancing and the UI invents an outage for a healthy fleet.
 *
 * So these tests turn on `readyState`, which the fake in
 * `store.runtime-events.test.ts` does not carry.
 */

const OPEN = 1;
const CONNECTING = 0;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onopen: (() => void) | null = null;
  closed = false;
  readyState = CONNECTING;

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  close() {
    this.closed = true;
    this.readyState = 2;
  }

  emitOpen() {
    this.readyState = OPEN;
    this.onopen?.();
  }

  emitDelta(delta: unknown) {
    this.onmessage?.({ data: JSON.stringify(delta) });
  }
}

const STALL_MS = 30_000;

type Clock = { advance: (ms: number) => void };

function withFakeStream(run: (state: { urls: string[]; clock: Clock }) => Promise<void>) {
  const originalEventSource = globalThis.EventSource;
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const originalWindow = (globalThis as { window?: unknown }).window;
  // The store schedules its debounced refetch through `window`, which this
  // runner does not provide. defineProperty rather than assignment: bun exposes
  // `window` as a non-writable global, so `globalThis.window = …` throws.
  const setWindow = (value: unknown) =>
    Object.defineProperty(globalThis, "window", { value, configurable: true, writable: true });
  if (!originalWindow) {
    setWindow({
      setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
      clearTimeout: (handle: number) => clearTimeout(handle),
    });
  }
  // One mutable instant, so successive advances compose instead of each one
  // re-basing on the previously stubbed value.
  let nowMs = originalNow();
  // defineProperty, not assignment: another suite in the same process can leave
  // `Date.now` non-writable, and a plain assignment then throws.
  const setNow = (fn: () => number) =>
    Object.defineProperty(Date, "now", { value: fn, configurable: true, writable: true });
  setNow(() => nowMs);
  const state = {
    urls: [] as string[],
    clock: { advance: (ms: number) => { nowMs += ms; } },
  };
  FakeEventSource.instances = [];
  (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
  globalThis.fetch = (async (input: string | URL | Request) => {
    state.urls.push(String(input));
    return new Response(JSON.stringify({ events: [], lastSequence: 0, reset: false }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return run(state).finally(() => {
    (globalThis as { EventSource?: unknown }).EventSource = originalEventSource;
    globalThis.fetch = originalFetch;
    setNow(originalNow);
    setWindow(originalWindow);
  });
}

test("an OPEN stream that goes silent is replaced", () =>
  withFakeStream(async ({ clock }) => {
    const store = new FleetStore();
    store.connect();
    const first = FakeEventSource.instances[0];
    first.emitOpen();

    clock.advance(STALL_MS + 1);
    store.flushStreamWatchdogForTest();

    assert.equal(first.closed, true, "the silent connection must be torn down");
    assert.equal(FakeEventSource.instances.length, 2, "exactly one replacement");
    assert.equal(FakeEventSource.instances[1].closed, false);
    store.disconnect();
  }));

test("a replacement stream replays the timelines this client tracks", () =>
  withFakeStream(async (state) => {
    const { clock } = state;
    const store = new FleetStore();
    store.connect();
    FakeEventSource.instances[0].emitOpen();
    await store.seedRuntimeEvents("session-1");
    const seedsBefore = state.urls.length;

    clock.advance(STALL_MS + 1);
    store.flushStreamWatchdogForTest();
    FakeEventSource.instances[1].emitOpen();

    assert.ok(
      state.urls.slice(seedsBefore).some((url) => url.includes("session-1")),
      "a tracked timeline must be re-seeded after the gap",
    );
    store.disconnect();
  }));

test("a stalled stream also reloads the fleet state the gap invalidated", () =>
  withFakeStream(async (state) => {
    const { clock } = state;
    const store = new FleetStore();
    store.connect();
    FakeEventSource.instances[0].emitOpen();

    clock.advance(STALL_MS + 1);
    store.flushStreamWatchdogForTest();
    FakeEventSource.instances[1].emitOpen();
    // scheduleRefetch is debounced through a real timer; the stubbed Date.now
    // does not affect it.
    await new Promise((resolve) => setTimeout(resolve, 700));

    assert.ok(
      state.urls.some((url) => url.includes("/bootstrap")),
      "everything outside the tracked timelines came from the whole-fleet load",
    );
    store.disconnect();
  }));

test("traffic inside the window prevents a replacement", () =>
  withFakeStream(async ({ clock }) => {
    const store = new FleetStore();
    store.connect();
    const first = FakeEventSource.instances[0];
    first.emitOpen();

    // A heartbeat lands after 1.5 windows of quiet...
    clock.advance(STALL_MS * 1.5);
    first.emitDelta({ kind: "hello", timestamp: "2026-09-05T00:00:00.000Z" });
    store.flushStreamWatchdogForTest();
    assert.equal(FakeEventSource.instances.length, 1, "recent traffic is not a stall");

    // ...so half a window later the link has been silent for 0.5x, not 2x.
    clock.advance(STALL_MS * 0.5);
    store.flushStreamWatchdogForTest();
    assert.equal(FakeEventSource.instances.length, 1);
    assert.equal(first.closed, false);
    store.disconnect();
  }));

test("a stream the browser is already retrying is left alone", () =>
  withFakeStream(async ({ clock }) => {
    const store = new FleetStore();
    store.connect();
    const first = FakeEventSource.instances[0];
    first.emitOpen();
    // Not OPEN means the browser saw the failure and is reconnecting itself;
    // onerror has already scheduled a refetch. Racing that would open a second
    // connection for the same gap.
    first.readyState = CONNECTING;

    clock.advance(STALL_MS + 1);
    store.flushStreamWatchdogForTest();

    assert.equal(FakeEventSource.instances.length, 1);
    assert.equal(first.closed, false);
    store.disconnect();
  }));

test("a stall during a filter swap tears down both connections", () =>
  withFakeStream(async ({ clock }) => {
    const store = new FleetStore();
    store.connect();
    const first = FakeEventSource.instances[0];
    first.emitOpen();
    await store.seedRuntimeEvents("session-1");
    store.flushResubscribe();
    const pending = FakeEventSource.instances[1];
    assert.equal(FakeEventSource.instances.length, 2, "a swap is in flight");

    clock.advance(STALL_MS + 1);
    store.flushStreamWatchdogForTest();

    assert.equal(first.closed, true);
    assert.equal(pending.closed, true, "the half-open candidate must not leak");
    assert.equal(FakeEventSource.instances.length, 3, "one fresh connection, not two");
    store.disconnect();
  }));

test("a normal swap still works after a stall replacement", () =>
  withFakeStream(async ({ clock }) => {
    const store = new FleetStore();
    store.connect();
    FakeEventSource.instances[0].emitOpen();

    clock.advance(STALL_MS + 1);
    store.flushStreamWatchdogForTest();
    const replacement = FakeEventSource.instances[1];
    replacement.emitOpen();

    // The stall path clears streamFilterKey, so growth must still open a
    // normal make-before-break candidate rather than being seen as a no-op.
    await store.seedRuntimeEvents("session-1");
    store.flushResubscribe();

    assert.equal(FakeEventSource.instances.length, 3);
    assert.equal(replacement.closed, false, "make-before-break still holds");
    assert.ok(FakeEventSource.instances[2].url.includes("session-1"));
    store.disconnect();
  }));

test("disconnect stops the watchdog", () =>
  withFakeStream(async ({ clock }) => {
    const store = new FleetStore();
    store.connect();
    FakeEventSource.instances[0].emitOpen();
    store.disconnect();

    clock.advance(STALL_MS + 1);
    store.flushStreamWatchdogForTest();

    assert.equal(FakeEventSource.instances.length, 1, "a torn-down store must not reconnect");
  }));

test("a replacement stream restores Root updates after the old stream fails during a filter swap", () =>
  withFakeStream(async () => {
    const store = new FleetStore();
    const connections: string[] = [];
    const unsubscribe = store.subscribeWorkUpdates(() => connections.push(store.workConnectionStatus));
    try {
      store.connect();
      const first = FakeEventSource.instances[0];
      first.emitOpen();
      await store.seedRuntimeEvents("session-1");
      store.flushResubscribe();
      first.onerror?.(new Event("error"));
      assert.equal(store.workConnectionStatus, "reconnecting");
      FakeEventSource.instances[1].emitOpen();
      assert.equal(store.workConnectionStatus, "connected");
      assert.deepEqual(connections, ["connected", "reconnecting", "connected"]);
    } finally {
      unsubscribe();
      store.disconnect();
    }
  }));
