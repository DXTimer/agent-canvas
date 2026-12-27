import { strict as assert } from "node:assert";
import test from "node:test";

import {
  DEFAULT_RIGHT_PANEL_WIDTH,
  MIN_RIGHT_PANEL_WIDTH,
  availableRightPanelTabs,
  clampRightPanelWidth,
  maxRightPanelWidth,
  readRightPanelState,
  resolveActiveTab,
  sanitizeRightPanelState,
  stateWithOpenRightPanelTab,
  writeRightPanelState,
} from "./right-panel-store";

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

const VIEWPORT = 2000; // max panel width => floor(2000 * 0.6) = 1200

test("clampRightPanelWidth keeps widths within [MIN, ratio*viewport] and rounds", () => {
  assert.equal(clampRightPanelWidth(100, VIEWPORT), MIN_RIGHT_PANEL_WIDTH);
  assert.equal(clampRightPanelWidth(9999, VIEWPORT), 1200);
  assert.equal(clampRightPanelWidth(380.6, VIEWPORT), 381);
  // Non-finite input falls back to the default width (then clamped).
  assert.equal(clampRightPanelWidth(Number.NaN, VIEWPORT), DEFAULT_RIGHT_PANEL_WIDTH);
});

test("maxRightPanelWidth never drops below the minimum on narrow viewports", () => {
  assert.equal(maxRightPanelWidth(200), MIN_RIGHT_PANEL_WIDTH);
  assert.equal(maxRightPanelWidth(2000), 1200);
});

test("sanitizeRightPanelState defaults to closed/plan and clamps malformed input", () => {
  assert.deepEqual(sanitizeRightPanelState(undefined, VIEWPORT), {
    open: false,
    activeTab: "plan",
    width: DEFAULT_RIGHT_PANEL_WIDTH,
  });
  assert.deepEqual(sanitizeRightPanelState("garbage", VIEWPORT), {
    open: false,
    activeTab: "plan",
    width: DEFAULT_RIGHT_PANEL_WIDTH,
  });
  assert.deepEqual(
    sanitizeRightPanelState({ open: "yes", activeTab: "nope", width: 9999 }, VIEWPORT),
    {
      open: false, // non-boolean open => default closed
      activeTab: "plan", // unknown tab => default plan
      width: 1200, // clamped down to the viewport max
    },
  );
  assert.deepEqual(
    sanitizeRightPanelState({ open: true, activeTab: "files", width: 500 }, VIEWPORT),
    {
      open: true,
      activeTab: "files",
      width: 500,
    },
  );
});

test("readRightPanelState defaults to closed for an unknown session", () => {
  const storage = memoryStorage();
  assert.deepEqual(readRightPanelState("session-unknown", storage, VIEWPORT), {
    open: false,
    activeTab: "plan",
    width: DEFAULT_RIGHT_PANEL_WIDTH,
  });
});

test("opening a specific tab opens the panel and selects it atomically", () => {
  const closed = { open: false, activeTab: "plan" as const, width: 420 };
  assert.deepEqual(stateWithOpenRightPanelTab(closed, "pull-requests"), {
    open: true,
    activeTab: "pull-requests",
    width: 420,
  });

  const alreadyOpen = { open: true, activeTab: "pull-requests" as const, width: 420 };
  assert.equal(stateWithOpenRightPanelTab(alreadyOpen, "pull-requests"), alreadyOpen);
});

test("open + active-tab + width round-trip through the store per session", () => {
  const storage = memoryStorage();

  writeRightPanelState("session-a", { open: true, activeTab: "files", width: 520 }, storage);
  assert.deepEqual(readRightPanelState("session-a", storage, VIEWPORT), {
    open: true,
    activeTab: "files",
    width: 520,
  });

  // A second session is independent and still defaults to closed.
  assert.deepEqual(readRightPanelState("session-b", storage, VIEWPORT), {
    open: false,
    activeTab: "plan",
    width: DEFAULT_RIGHT_PANEL_WIDTH,
  });

  // Writing session-b does not disturb session-a.
  writeRightPanelState("session-b", { open: true, activeTab: "terminal", width: 640 }, storage);
  assert.deepEqual(readRightPanelState("session-a", storage, VIEWPORT), {
    open: true,
    activeTab: "files",
    width: 520,
  });
  assert.deepEqual(readRightPanelState("session-b", storage, VIEWPORT), {
    open: true,
    activeTab: "terminal",
    width: 640,
  });
});

test("write is a no-op for an empty session id and read returns the closed default", () => {
  const storage = memoryStorage();
  writeRightPanelState("", { open: true, activeTab: "files", width: 500 }, storage);
  assert.equal(storage.map.size, 0);
  assert.deepEqual(readRightPanelState("", storage, VIEWPORT), {
    open: false,
    activeTab: "plan",
    width: DEFAULT_RIGHT_PANEL_WIDTH,
  });
});

test("a persisted width wider than the current viewport is clamped on read", () => {
  const storage = memoryStorage();
  writeRightPanelState("session-c", { open: true, activeTab: "plan", width: 1100 }, storage);
  // Re-open on a narrower window: max = floor(1000 * 0.6) = 600.
  assert.deepEqual(readRightPanelState("session-c", storage, 1000), {
    open: true,
    activeTab: "plan",
    width: 600,
  });
});

test("availableRightPanelTabs keeps PRs, diff and env always and hides terminal without a PTY", () => {
  // No terminal (mock / no-PTY session): plan + files + diff + PRs + env apply,
  // in order — diff sits after files and is always offered (it renders its own
  // notGit / empty state), and env likewise renders "no preview environment"
  // for the majority of sessions that have none.
  assert.deepEqual(availableRightPanelTabs(false), [
    "plan",
    "files",
    "diff",
    "pull-requests",
    "env",
  ]);
  // Terminal session (claude/codex): the terminal tab is offered last.
  assert.deepEqual(availableRightPanelTabs(true), [
    "plan",
    "files",
    "diff",
    "pull-requests",
    "env",
    "terminal",
  ]);
});

test("resolveActiveTab coerces an unavailable persisted tab to the first available", () => {
  // A persisted "terminal" tab on a non-terminal session falls back to plan.
  assert.equal(resolveActiveTab("terminal", false), "plan");
  // Available tabs pass through unchanged (diff is available for every session).
  assert.equal(resolveActiveTab("files", false), "files");
  assert.equal(resolveActiveTab("diff", false), "diff");
  assert.equal(resolveActiveTab("pull-requests", false), "pull-requests");
  // env applies to every session, terminal or not.
  assert.equal(resolveActiveTab("env", false), "env");
  assert.equal(resolveActiveTab("env", true), "env");
  assert.equal(resolveActiveTab("diff", true), "diff");
  assert.equal(resolveActiveTab("terminal", true), "terminal");
  assert.equal(resolveActiveTab("plan", true), "plan");
});

test("the diff tab persists and round-trips through the store", () => {
  const storage = memoryStorage();
  writeRightPanelState("session-diff", { open: true, activeTab: "diff", width: 460 }, storage);
  assert.deepEqual(readRightPanelState("session-diff", storage, VIEWPORT), {
    open: true,
    activeTab: "diff",
    width: 460,
  });
});
