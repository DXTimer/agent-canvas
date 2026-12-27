import { afterEach, expect, setSystemTime, test } from "bun:test";
import type {
  HostRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
  SessionRecord,
} from "@agent-canvas/shared";
import { emptyFleetSnapshot, type FleetSnapshot } from "../data/fleet-snapshot-state";
import { FleetStore } from "../data/store";
import {
  currentMachinesForStore,
  currentProjectsForStore,
  currentSessionsForStore,
  resetSessionInputGroupings,
  SELECTOR_TIME_BUCKET_MS,
} from "./fleet-store-selectors";
import { buildSessionSegments } from "./session-segments";
import type { Status } from "./types";

const NOW = Date.parse("2026-08-25T12:00:00.000Z");

afterEach(() => {
  setSystemTime();
});

const sessionRecord = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "session-1",
  hostId: "host-1",
  contextId: "ctx-1",
  runtimeAdapter: "claude-code",
  status: "running",
  title: "Work",
  prompt: "go",
  createdAt: new Date(NOW).toISOString(),
  updatedAt: new Date(NOW).toISOString(),
  // Attached is direct liveness evidence, so this session reads "progress" while
  // its activity is fresh and "idle" once the clock passes STALE_MS.
  runtimeAttachment: { state: "attached", recoverable: true },
  ...overrides,
});

const hostRecord = (overrides: Partial<HostRecord> = {}): HostRecord => ({
  id: "host-1",
  name: "studio",
  address: "127.0.0.1:4900",
  daemonVersion: "1.0.0",
  capabilities: [],
  lastSeen: new Date(NOW).toISOString(),
  status: "online",
  reachableVia: "tailscale",
  ...overrides,
});

const projectRecord = (overrides: Partial<ProjectRecord> = {}): ProjectRecord => ({
  id: "project-1",
  name: "agent-canvas",
  defaultBranch: "main",
  createdAt: new Date(NOW).toISOString(),
  ...overrides,
});

const deploymentRecord = (
  overrides: Partial<ProjectDeploymentRecord> = {},
): ProjectDeploymentRecord => ({
  id: "deployment-1",
  projectId: "project-1",
  hostId: "host-1",
  contextId: "ctx-1",
  path: "/repo",
  branch: "main",
  commit: "abc1234",
  dirty: false,
  worktrees: 0,
  syncedAt: new Date(NOW).toISOString(),
  ...overrides,
});

function populatedSnapshot(): FleetSnapshot {
  return {
    ...emptyFleetSnapshot,
    // host-1 is local, so deriveMachineStatus pins it "live" and the sessions on
    // it isolate the STALE_MS transition. host-2 is remote, so its own status is
    // clock-derived from lastSeen.
    hosts: [hostRecord({ reachableVia: "local" }), hostRecord({ id: "host-2", name: "remote" })],
    projects: [projectRecord()],
    deployments: [deploymentRecord()],
    sessions: [
      sessionRecord({ id: "session-1", title: "Alpha" }),
      sessionRecord({ id: "session-2", title: "Beta" }),
    ],
  };
}

function storeWith(snapshot: FleetSnapshot, loaded = true): FleetStore {
  const store = new FleetStore();
  store.snapshot = snapshot;
  store.loaded = loaded;
  return store;
}

test("repeated calls against one snapshot reuse the derived arrays", () => {
  setSystemTime(new Date(NOW));
  const store = storeWith(populatedSnapshot());

  // Three call sites hit these selectors on every store tick (syncFromStore,
  // buildFleetControlRenderModel, syncCanvasFromStore). They must share.
  expect(currentSessionsForStore(store)).toBe(currentSessionsForStore(store));
  expect(currentMachinesForStore(store)).toBe(currentMachinesForStore(store));
  expect(currentProjectsForStore(store)).toBe(currentProjectsForStore(store));
  expect(currentSessionsForStore(store)).toHaveLength(2);
});

test("a replaced snapshot rebuilds even when the contents are equal", () => {
  setSystemTime(new Date(NOW));
  const store = storeWith(populatedSnapshot());
  const sessions = currentSessionsForStore(store);
  const machines = currentMachinesForStore(store);
  const projects = currentProjectsForStore(store);

  // FleetStore always assigns a fresh snapshot object rather than mutating in
  // place, so object identity is an exact "the data changed" signal.
  store.snapshot = populatedSnapshot();

  expect(currentSessionsForStore(store)).not.toBe(sessions);
  expect(currentMachinesForStore(store)).not.toBe(machines);
  expect(currentProjectsForStore(store)).not.toBe(projects);
  expect(currentSessionsForStore(store)).toEqual(sessions);
});

test("loading flipping to true rebuilds against the same snapshot", () => {
  setSystemTime(new Date(NOW));
  const store = storeWith(populatedSnapshot(), false);
  expect(currentSessionsForStore(store)).toEqual([]);

  store.loaded = true;

  expect(currentSessionsForStore(store)).toHaveLength(2);
});

test("the time bucket rolls over so clock-derived state keeps moving", () => {
  // THIS IS THE POINT OF THE CACHE KEY. These view-models are derived from the
  // clock as well as from the snapshot: deriveSessionBucket flips a quiet
  // session from "progress" to "idle" once referenceTime - activityTime passes
  // STALE_MS (90s), and deriveMachineStatus moves a host live -> flaky (15s) ->
  // offline (30s), all with no store delta involved. A cache keyed only on
  // snapshot identity (or on a version counter) would freeze those transitions
  // until the next unrelated delta happened to arrive, which in a quiet fleet
  // may be never. Do not "simplify" the time bucket away.
  setSystemTime(new Date(NOW));
  const store = storeWith(populatedSnapshot());
  const fresh = currentSessionsForStore(store);
  expect(fresh.map((session) => session.status)).toEqual(["progress", "progress"]);
  expect(currentMachinesForStore(store).map((machine) => machine.status)).toEqual(["live", "live"]);

  // Inside one bucket the entry is still shared.
  setSystemTime(new Date(NOW + SELECTOR_TIME_BUCKET_MS - 1));
  expect(currentSessionsForStore(store)).toBe(fresh);

  // Past STALE_MS the very same snapshot must derive a different answer.
  setSystemTime(new Date(NOW + 120_000));
  const stale = currentSessionsForStore(store);
  expect(stale).not.toBe(fresh);
  expect(stale.map((session) => session.status)).toEqual(["idle", "idle"]);

  // Same for the machine list: the remote host has not been heard from since
  // NOW, so it must fall off on its own.
  expect(currentMachinesForStore(store).map((machine) => machine.status)).toEqual([
    "live",
    "offline",
  ]);
});

const STATUS_META: Record<Status, { glyph: string; color: string }> = {
  input: { glyph: "!", color: "#e3a008" },
  review: { glyph: "✓", color: "#3fb950" },
  progress: { glyph: "•", color: "#4493f8" },
  idle: { glyph: "·", color: "#7aa7e0" },
  stopped: { glyph: "×", color: "#8b8b95" },
  done: { glyph: "✓", color: "#3fb950" },
  down: { glyph: "!", color: "#f85149" },
  unknown: { glyph: "?", color: "#8b8b95" },
};

test("buildSessionSegments does not mutate the shared session array", () => {
  setSystemTime(new Date(NOW));
  const store = storeWith(populatedSnapshot());
  const sessions = currentSessionsForStore(store);
  const before = sessions.map((session) => `${session.id}:${session.status}`);

  const segments = buildSessionSegments({
    sessions,
    query: "",
    hosts: store.snapshot.hosts,
    sessionRelocations: [],
    selectedId: "session-1",
    selectedIds: ["session-1"],
    expandedGroups: {},
    detailMode: "session",
    colors: {
      amber: "#e3a008",
      green: "#3fb950",
      blue: "#4493f8",
      gray: "#8b8b95",
      red: "#f85149",
    },
    statusMeta: STATUS_META,
    toolColor: { claude: "#c96442" },
    glyphStyleFor: () => "",
    selectSession: () => {},
    toggleGroup: () => {},
    togglePin: () => {},
  });
  expect(segments.projectGroups.length).toBeGreaterThan(0);

  // Sharing one array across callers is only sound while nothing writes to it.
  expect(sessions.map((session) => `${session.id}:${session.status}`)).toEqual(before);
  expect(currentSessionsForStore(store)).toBe(sessions);
});

test("an in-place snapshot mutation is NOT picked up — the snapshot must be replaced", () => {
  setSystemTime(new Date(NOW));
  // Documents the cache's contract rather than a bug: the key is snapshot object
  // identity, so mutating a sub-array in place is invisible until the time bucket
  // rolls. The real store always replaces the snapshot immutably, so production never
  // hits this — but a test (or future code) that pushes into snapshot.contexts would
  // silently read stale view-models, which is exactly what happened before this test
  // existed. Pinning it makes the requirement discoverable at the point of failure.
  const store = storeWith(populatedSnapshot());
  const first = currentSessionsForStore(store);

  (store.snapshot.sessions as unknown[]).push({ ...(store.snapshot.sessions[0] ?? {}) });
  expect(currentSessionsForStore(store)).toBe(first);

  store.snapshot = { ...store.snapshot };
  expect(currentSessionsForStore(store)).not.toBe(first);
});

// ── per-session core memo ────────────────────────────────────────────────────
// The outer cache is keyed on snapshot identity and the store assigns a fresh
// snapshot per delta, so during streaming it never hits and the list is always
// rebuilt. These pin what the memo underneath it must guarantee: the rebuild
// reuses the expensive half, and the cheap half still tracks the clock.

test("a rebuild against unchanged inputs reuses each session's derived data", () => {
  setSystemTime(new Date(NOW));
  resetSessionInputGroupings();
  const snapshot = populatedSnapshot();
  const store = storeWith(snapshot);
  const before = currentSessionsForStore(store);

  // What every unrelated delta does: a new snapshot object carrying the same
  // slice arrays. The list is rebuilt; the derived data must not be.
  store.snapshot = { ...snapshot };
  const after = currentSessionsForStore(store);

  expect(after).not.toBe(before);
  expect(after[0]?.lines).toBe(before[0]?.lines);
  expect(after[1]?.lines).toBe(before[1]?.lines);
  expect(after[0]?.pullRequests).toBe(before[0]?.pullRequests);
});

test("a host that goes silent still flips its sessions down, off the reused core", () => {
  setSystemTime(new Date(NOW));
  resetSessionInputGroupings();
  // host-2 is remote, so its status is clock-derived from lastSeen rather than
  // pinned live the way the local host is. The shared fixture puts every session
  // on host-1, so this one needs its own.
  const base = populatedSnapshot();
  const snapshot = {
    ...base,
    sessions: [...base.sessions, sessionRecord({ id: "session-remote", hostId: "host-2" })],
  };
  const store = storeWith(snapshot);
  const remoteBefore = currentSessionsForStore(store).filter(
    (session) => session.hostId === "host-2",
  );
  expect(remoteBefore.length).toBeGreaterThan(0);
  expect(remoteBefore.every((session) => session.status === "down")).toBe(false);

  // No snapshot change at all — only the clock moves past HOST_OFFLINE_MS. The
  // memo must still hit (inputs identical) while the overlay recomputes.
  setSystemTime(new Date(NOW + 60_000));
  const remoteAfter = currentSessionsForStore(store).filter(
    (session) => session.hostId === "host-2",
  );

  expect(remoteAfter.every((session) => session.status === "down")).toBe(true);
});
