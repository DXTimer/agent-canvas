import { strict as assert } from "node:assert";
import test from "node:test";

import {
  createTerminalSocketLink,
  TERMINAL_RECONNECT_BASE_DELAY_MS,
  TERMINAL_RECONNECT_MAX_DELAY_MS,
  TERMINAL_RECONNECT_STABLE_MS,
  TERMINAL_FIRST_OUTPUT_MS,
  type LinkSocket,
  type LinkSocketEvent,
  type LinkState,
} from "./terminalSocketLink";

/** A WebSocket stand-in whose transitions the test drives by hand. */
class FakeSocket implements LinkSocket {
  readyState = 0;
  binaryType: "blob" | "arraybuffer" = "blob";
  sent: (string | Uint8Array<ArrayBuffer>)[] = [];
  closed = false;
  private listeners = new Map<string, Set<(event: LinkSocketEvent) => void>>();

  send(data: string | Uint8Array<ArrayBuffer>) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  addEventListener(type: string, listener: (event: LinkSocketEvent) => void) {
    const set = this.listeners.get(type) ?? new Set();
    this.listeners.set(type, set);
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: LinkSocketEvent) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: string, event: LinkSocketEvent = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
  listenerCount(type: string) {
    return this.listeners.get(type)?.size ?? 0;
  }
  open() {
    this.readyState = 1;
    this.emit("open");
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.emit("close", { code });
  }
}

/** A manual clock: the harness decides when a scheduled reconnect fires. */
function harness(
  overrides: {
    shouldReconnect?: () => boolean;
    random?: () => number;
    staleAfterMs?: number;
    requireOutput?: boolean;
  } = {},
) {
  let nowMs = 0;
  const sockets: FakeSocket[] = [];
  const pending: { id: number; fn: () => void; delayMs: number }[] = [];
  /** Every delay ever scheduled; `pending` only holds the ones still armed. */
  const scheduledDelays: number[] = [];
  let nextTimerId = 0;
  const states: LinkState[] = [];
  const messages: unknown[] = [];
  let abandons = 0;
  let opens = 0;

  const link = createTerminalSocketLink<FakeSocket>({
    open: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    onOpen: () => {
      opens += 1;
    },
    onMessage: (data) => messages.push(data),
    shouldReconnect: overrides.shouldReconnect ?? (() => true),
    onAbandon: () => {
      abandons += 1;
    },
    schedule: (fn, delayMs) => {
      const id = nextTimerId++;
      pending.push({ id, fn, delayMs });
      scheduledDelays.push(delayMs);
      return id;
    },
    cancel: (handle) => {
      const index = pending.findIndex((entry) => entry.id === handle);
      if (index >= 0) pending.splice(index, 1);
    },
    random: overrides.random ?? (() => 0.5), // 0.5 => no jitter
    staleAfterMs: overrides.staleAfterMs,
    requireOutput: overrides.requireOutput,
    now: () => nowMs,
  });
  link.subscribe((state) => states.push(state));

  return {
    link,
    sockets,
    pending,
    states,
    messages,
    opens: () => opens,
    abandons: () => abandons,
    latest: () => sockets[sockets.length - 1],
    fireLast: () => {
      const next = pending.pop();
      next?.fn();
    },
    lastDelay: () => scheduledDelays[scheduledDelays.length - 1],
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

const STALE_MS = 45_000;

test("a half-open socket is dropped and replaced even though no close ever arrives", () => {
  // The reported bug: readyState stays OPEN, every send succeeds into the void,
  // no banner, and only a page reload recovers.
  const h = harness({ staleAfterMs: STALE_MS });
  h.latest().open();
  assert.equal(h.link.state(), "open");

  // The path dies. No close event, so the socket still claims to be OPEN.
  h.advance(STALE_MS + 1);
  h.fireLast();

  assert.equal(h.latest().closed, true, "the link must drop a socket nobody else will");
  assert.equal(h.link.state(), "reconnecting");
  assert.equal(h.link.send("x"), false, "a dropped link must not claim the send went out");

  h.fireLast();
  assert.equal(h.sockets.length, 2, "a stall must reconnect like any other loss");
  h.latest().open();
  assert.equal(h.link.state(), "open");
});

test("traffic inside the window re-arms the watchdog instead of dropping a live socket", () => {
  const h = harness({ staleAfterMs: STALE_MS });
  const socket = h.latest();
  socket.open();

  // A keepalive lands halfway through the window.
  h.advance(STALE_MS / 2);
  socket.emit("message", { data: "" });

  // The pending check fires on its original schedule and must NOT drop.
  h.fireLast();
  assert.equal(socket.closed, false, "a socket that spoke recently is alive");
  assert.equal(h.link.state(), "open");
  assert.equal(h.lastDelay(), STALE_MS, "waits out the remainder of the window");

  // Now genuinely silent past the window.
  h.advance(STALE_MS + 1);
  h.fireLast();
  assert.equal(socket.closed, true);
  assert.equal(h.link.state(), "reconnecting");
});

test("a socket that dies while the pane is mounted is replaced", () => {
  const h = harness();
  h.latest().open();
  assert.equal(h.sockets.length, 1);

  // This is the bug: before the link, a close while mounted left the pane wired
  // to a dead socket, silently dropping every keystroke until a page reload.
  h.latest().drop();
  assert.equal(h.link.state(), "reconnecting");
  h.fireLast();

  assert.equal(h.sockets.length, 2, "a mounted pane must reconnect");
  h.latest().open();
  assert.equal(h.link.state(), "open");
  assert.equal(h.opens(), 2);
});

test("backoff doubles from the base delay and clamps at the cap", () => {
  const h = harness();
  h.latest().open();

  const observed: number[] = [];
  for (let round = 0; round < 8; round += 1) {
    h.latest().drop();
    observed.push(h.lastDelay());
    h.fireLast();
  }

  assert.deepEqual(observed.slice(0, 5), [1_000, 2_000, 4_000, 8_000, 16_000]);
  assert.equal(TERMINAL_RECONNECT_BASE_DELAY_MS, 1_000);
  for (const delay of observed) assert.ok(delay <= TERMINAL_RECONNECT_MAX_DELAY_MS);
  assert.equal(observed[observed.length - 1], TERMINAL_RECONNECT_MAX_DELAY_MS);
});

test("backoff resets only after received traffic proves a stable connection", () => {
  const h = harness();
  h.latest().open();
  for (let round = 0; round < 4; round += 1) {
    h.latest().drop();
    h.fireLast();
  }
  assert.ok(h.lastDelay() > TERMINAL_RECONNECT_BASE_DELAY_MS);

  h.latest().open();
  h.advance(TERMINAL_RECONNECT_STABLE_MS);
  h.latest().emit("message", { data: "screen" });
  h.latest().drop();
  assert.equal(h.lastDelay(), TERMINAL_RECONNECT_BASE_DELAY_MS);
});

test("rapid open-close flapping retains exponential backoff", () => {
  const h = harness();
  const delays: number[] = [];
  for (let round = 0; round < 6; round++) {
    h.latest().open();
    h.latest().drop();
    delays.push(h.lastDelay());
    h.fireLast();
  }
  assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
});

test("failed handshakes after a stable connection retain exponential backoff", () => {
  for (const requireOutput of [false, true]) {
    const h = harness({ requireOutput });
    h.latest().open();
    h.latest().emit("message", { data: "initial screen" });
    h.advance(TERMINAL_RECONNECT_STABLE_MS);
    h.latest().emit("message", { data: "updated screen" });

    const delays: number[] = [];
    for (let round = 0; round < 7; round++) {
      h.latest().drop();
      delays.push(h.lastDelay());
      h.fireLast();
    }
    assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    h.link.dispose();
  }
});

test("a socket with only keepalives stays unready and eventually reconnects", () => {
  const h = harness({ requireOutput: true });
  h.latest().open();
  h.advance(TERMINAL_FIRST_OUTPUT_MS);
  h.latest().emit("message", { data: new ArrayBuffer(0) });
  assert.equal(h.link.state(), "connecting");
  assert.equal(h.link.send(new Uint8Array([121, 13])), false);
  assert.equal(h.link.send(JSON.stringify({ type: "resize", cols: 100, rows: 30 })), true);
  h.fireLast();
  assert.equal(h.latest().closed, true);
  assert.equal(h.link.state(), "reconnecting");
  h.fireLast();
  h.latest().open();
  assert.equal(h.link.state(), "reconnecting");
  h.latest().emit("message", { data: new TextEncoder().encode("real terminal screen").buffer });
  assert.equal(h.link.state(), "open");
  assert.equal(h.link.send(new Uint8Array([121, 13])), true);
});

test("jitter cannot exceed the maximum reconnect delay", () => {
  const h = harness({ random: () => 1 });
  for (let round = 0; round < 8; round++) {
    h.latest().open();
    h.latest().drop();
    assert.ok(h.lastDelay() <= TERMINAL_RECONNECT_MAX_DELAY_MS);
    h.fireLast();
  }
});

test("jitter stays within a quarter of the nominal delay", () => {
  for (const [random, expected] of [
    [() => 0, 750],
    [() => 1, 1_250],
  ] as const) {
    const h = harness({ random });
    h.latest().open();
    h.latest().drop();
    assert.equal(h.lastDelay(), expected);
  }
});

test("close code 1008 retries promptly rather than being special-cased", () => {
  const h = harness();
  h.latest().open();

  // The daemon sends 1008 for "Host is not paired", which a remote host passes
  // through on every pairing flap — measured at 4 of 8 connection attempts on a
  // healthy tailscale peer, cleared by the next 10s heartbeat. Treating it as
  // terminal would kill the session the user is waiting on; parking it at the
  // 30s cap would leave the terminal dead long after the host recovered.
  h.latest().drop(1008);
  assert.equal(h.lastDelay(), TERMINAL_RECONNECT_BASE_DELAY_MS);
  h.fireLast();
  assert.equal(h.sockets.length, 2, "1008 must still retry");
});

test("a host stuck unpaired still backs off to the cap", () => {
  // Prompt retry must not become a hot loop against a host that never returns:
  // ordinary backoff gets there on its own after a handful of failures.
  const h = harness();
  h.latest().open();
  for (let round = 0; round < 8; round += 1) {
    h.latest().drop(1008);
    h.fireLast();
  }
  assert.equal(h.lastDelay(), TERMINAL_RECONNECT_MAX_DELAY_MS);
});

test("an unmounted pane is abandoned instead of reconnected", () => {
  let mounted = true;
  const h = harness({ shouldReconnect: () => mounted });
  h.latest().open();

  mounted = false;
  h.latest().drop();

  assert.equal(h.abandons(), 1);
  assert.equal(h.sockets.length, 1, "no reconnect for a pane nobody is looking at");
  assert.equal(h.pending.length, 0, "and nothing left scheduled");
});

test("a pane unmounted while the retry is pending is abandoned when it fires", () => {
  let mounted = true;
  const h = harness({ shouldReconnect: () => mounted });
  h.latest().open();
  h.latest().drop();
  assert.equal(h.pending.length, 1);

  mounted = false;
  h.fireLast();

  assert.equal(h.abandons(), 1);
  assert.equal(h.sockets.length, 1);
});

test("dispose cancels a pending retry and closes the live socket", () => {
  const h = harness();
  h.latest().open();
  h.latest().drop();

  h.link.dispose();
  h.fireLast();

  assert.equal(h.sockets.length, 1, "a disposed link must not reconnect");

  const fresh = harness();
  fresh.latest().open();
  fresh.link.dispose();
  assert.equal(fresh.latest().closed, true);
});

test("send goes out only while open, and reports whether it did", () => {
  const h = harness();
  const socket = h.latest();
  assert.equal(h.link.send("early"), false, "CONNECTING must not send");
  assert.equal(socket.sent.length, 0);

  socket.open();
  assert.equal(h.link.send("live"), true);
  assert.deepEqual(socket.sent, ["live"]);

  socket.drop();
  assert.equal(h.link.send("after close"), false, "a dead socket drops input");
});

test("a replaced socket is fully detached and cannot deliver late events", () => {
  const h = harness();
  const first = h.latest();
  first.open();
  first.drop();
  h.fireLast();
  const second = h.latest();
  second.open();

  assert.equal(first.listenerCount("message"), 0, "listeners must be removed");
  first.emit("message", { data: "stale" });
  second.emit("message", { data: "current" });

  assert.deepEqual(h.messages, ["current"]);
});

test("state transitions are reported once each, in order", () => {
  const h = harness();
  h.latest().open();
  h.latest().drop();
  h.fireLast();
  h.latest().open();

  assert.deepEqual(h.states, ["open", "reconnecting", "open"]);
});
