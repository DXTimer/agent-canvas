import { strict as assert } from "node:assert";
import test from "node:test";

import {
  DEFAULT_DRAWER_HEIGHT,
  MIN_DRAWER_HEIGHT,
  clampDrawerHeight,
  maxDrawerHeight,
  openTerminalDrawer,
  readDrawerState,
  sanitizeDrawerState,
  terminalDrawerVisible,
  terminalToggleVisible,
  writeDrawerState,
} from "./terminal-drawer-store";

// Minimal in-memory Storage stub so the round-trip persistence path can be
// exercised in the node/bun test env (which has no window/localStorage).
function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => (map.has(key) ? (map.get(key) as string) : null),
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    map,
  };
}

const VIEWPORT = 1000; // max drawer height => floor(1000 * 0.75) = 750

test("clampDrawerHeight keeps heights within [MIN, ratio*viewport] and rounds", () => {
  assert.equal(clampDrawerHeight(50, VIEWPORT), MIN_DRAWER_HEIGHT);
  assert.equal(clampDrawerHeight(5000, VIEWPORT), 750);
  assert.equal(clampDrawerHeight(280.6, VIEWPORT), 281);
  // Non-finite input falls back to the default height (then clamped).
  assert.equal(clampDrawerHeight(Number.NaN, VIEWPORT), DEFAULT_DRAWER_HEIGHT);
});

test("maxDrawerHeight never drops below the minimum on tiny viewports", () => {
  assert.equal(maxDrawerHeight(100), MIN_DRAWER_HEIGHT);
  assert.equal(maxDrawerHeight(1000), 750);
});

test("sanitizeDrawerState defaults to closed and clamps malformed input", () => {
  assert.deepEqual(sanitizeDrawerState(undefined, VIEWPORT), {
    open: false,
    height: DEFAULT_DRAWER_HEIGHT,
  });
  assert.deepEqual(sanitizeDrawerState("garbage", VIEWPORT), {
    open: false,
    height: DEFAULT_DRAWER_HEIGHT,
  });
  assert.deepEqual(sanitizeDrawerState({ open: "yes", height: 9999 }, VIEWPORT), {
    open: false, // non-boolean open => default closed
    height: 750, // clamped down to the viewport max
  });
  assert.deepEqual(sanitizeDrawerState({ open: true, height: 320 }, VIEWPORT), {
    open: true,
    height: 320,
  });
});

test("readDrawerState defaults to closed for an unknown session", () => {
  const storage = memoryStorage();
  assert.deepEqual(readDrawerState("session-unknown", storage, VIEWPORT), {
    open: false,
    height: DEFAULT_DRAWER_HEIGHT,
  });
});

test("open + height round-trip through the store per session", () => {
  const storage = memoryStorage();

  writeDrawerState("session-a", { open: true, height: 360 }, storage);
  assert.deepEqual(readDrawerState("session-a", storage, VIEWPORT), {
    open: true,
    height: 360,
  });

  // A second session is independent and still defaults to closed.
  assert.deepEqual(readDrawerState("session-b", storage, VIEWPORT), {
    open: false,
    height: DEFAULT_DRAWER_HEIGHT,
  });

  // Writing session-b does not disturb session-a.
  writeDrawerState("session-b", { open: false, height: 220 }, storage);
  assert.deepEqual(readDrawerState("session-a", storage, VIEWPORT), {
    open: true,
    height: 360,
  });
  assert.deepEqual(readDrawerState("session-b", storage, VIEWPORT), {
    open: false,
    height: 220,
  });
});

test("write is a no-op for an empty session id and read returns the closed default", () => {
  const storage = memoryStorage();
  writeDrawerState("", { open: true, height: 400 }, storage);
  assert.equal(storage.map.size, 0);
  assert.deepEqual(readDrawerState("", storage, VIEWPORT), {
    open: false,
    height: DEFAULT_DRAWER_HEIGHT,
  });
});

test("openTerminalDrawer reveals a session without resetting its saved height", () => {
  const storage = memoryStorage();
  writeDrawerState("session-a", { open: false, height: 420 }, storage);

  openTerminalDrawer("session-a", storage);

  assert.deepEqual(readDrawerState("session-a", storage, VIEWPORT), {
    open: true,
    height: 420,
  });
});

test("a persisted height larger than the current viewport is clamped on read", () => {
  const storage = memoryStorage();
  writeDrawerState("session-c", { open: true, height: 700 }, storage);
  // Re-open on a shorter window: max = floor(400 * 0.75) = 300.
  assert.deepEqual(readDrawerState("session-c", storage, 400), {
    open: true,
    height: 300,
  });
});

test("gating: toggle + drawer only exist for terminal-owning sessions", () => {
  // No terminal (mock / no-PTY session): neither toggle nor drawer render.
  assert.equal(terminalToggleVisible(false), false);
  assert.equal(terminalDrawerVisible(false, true), false);
  assert.equal(terminalDrawerVisible(false, false), false);

  // Terminal session: toggle always available; drawer body follows the open flag.
  assert.equal(terminalToggleVisible(true), true);
  assert.equal(terminalDrawerVisible(true, false), false);
  assert.equal(terminalDrawerVisible(true, true), true);
});
