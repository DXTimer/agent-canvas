import { expect, test } from "bun:test";
import type { FleetSnapshot } from "../data/store";
import { syncedCanvasModelFromSnapshot, type CanvasSyncState } from "./canvas-store-sync";
import type { Session } from "./types";

const statusMeta = {
  input: { glyph: "i", color: "#111" },
  review: { glyph: "r", color: "#222" },
  progress: { glyph: "p", color: "#333" },
  idle: { glyph: "o", color: "#444" },
  stopped: { glyph: "s", color: "#555" },
  done: { glyph: "✓", color: "#666" },
  down: { glyph: "d", color: "#777" },
  unknown: { glyph: "?", color: "#888" },
};

function session(overrides: Partial<Session> & { id: string }): Session {
  return {
    hostId: "host-1",
    contextId: "context-1",
    name: "Fix login",
    desc: "auth flow",
    status: "idle",
    host: "mini",
    project: "agent-canvas",
    branch: "main",
    tool: "claude",
    time: "now",
    forked: false,
    lines: [],
    ...overrides,
  };
}

function sessionNode(id: string, sessionId: string) {
  return {
    id,
    canvasId: "canvas-1",
    nodeType: "session" as const,
    referencedRecordId: sessionId,
    x: 10,
    y: 20,
    width: 252,
    height: 132,
    content: { title: "persisted title" },
  };
}

function snapshotWith(nodes: ReturnType<typeof sessionNode>[]): FleetSnapshot {
  return {
    canvasNodes: nodes,
    canvasLinks: [],
    canvasFrames: [],
  } as unknown as FleetSnapshot;
}

function sync(
  snapshot: FleetSnapshot,
  sessions: Session[],
  currentSyncState: CanvasSyncState | null,
) {
  return syncedCanvasModelFromSnapshot({
    canvasId: "canvas-1",
    snapshot,
    sessions,
    statusMeta,
    currentSyncState,
  });
}

test("an unchanged snapshot and session list does not rebuild the canvas model", () => {
  const snapshot = snapshotWith([sessionNode("presentation-1", "session-1")]);
  const sessions = [session({ id: "session-1" })];

  const first = sync(snapshot, sessions, null);
  expect(first).not.toBeNull();

  // Same snapshot slices, freshly-built session view models (as
  // `currentSessions()` returns on every store emit) carrying identical fields.
  expect(sync(snapshot, [session({ id: "session-1" })], first!.syncState)).toBeNull();
});

test("a session status change alone rebuilds the canvas model", () => {
  const snapshot = snapshotWith([sessionNode("presentation-1", "session-1")]);

  const first = sync(snapshot, [session({ id: "session-1", status: "idle" })], null);
  expect(first).not.toBeNull();
  expect(first!.nodes[0]).toMatchObject({ glyph: "o", glyphColor: "#444", animGlyph: false });

  // Identical canvas records — only the session's status moved.
  const second = sync(
    snapshot,
    [session({ id: "session-1", status: "progress" })],
    first!.syncState,
  );
  expect(second).not.toBeNull();
  expect(second!.nodes[0]).toMatchObject({ glyph: "p", glyphColor: "#333", animGlyph: true });
});

test("every session field the session card reads is part of the change signal", () => {
  const snapshot = snapshotWith([sessionNode("presentation-1", "session-1")]);
  const base = { id: "session-1" };

  for (const [field, value, expected] of [
    ["name", "Renamed", { title: "Renamed" }],
    ["desc", "new desc", { sub: "new desc · mini" }],
    ["host", "studio", { sub: "auth flow · studio" }],
    ["tool", "codex", { tool: "codex" }],
  ] as const) {
    const first = sync(snapshot, [session(base)], null);
    expect(first).not.toBeNull();

    const changed = sync(snapshot, [session({ ...base, [field]: value })], first!.syncState);
    expect(changed, `${field} change must rebuild the model`).not.toBeNull();
    expect(changed!.nodes[0]).toMatchObject(expected);
  }
});

test("a session appearing for a referenced id rebuilds the canvas model", () => {
  const snapshot = snapshotWith([sessionNode("presentation-1", "session-1")]);

  const first = sync(snapshot, [], null);
  expect(first).not.toBeNull();
  expect(first!.nodes[0]).toMatchObject({ title: "persisted title", glyph: "?" });

  const second = sync(snapshot, [session({ id: "session-1" })], first!.syncState);
  expect(second).not.toBeNull();
  expect(second!.nodes[0]).toMatchObject({ title: "Fix login", glyph: "o" });
});

test("a replaced canvas node slice rebuilds the canvas model", () => {
  const sessions = [session({ id: "session-1" })];
  const first = sync(snapshotWith([sessionNode("presentation-1", "session-1")]), sessions, null);
  expect(first).not.toBeNull();

  const moved = { ...sessionNode("presentation-1", "session-1"), x: 400 };
  const second = sync(snapshotWith([moved]), sessions, first!.syncState);
  expect(second).not.toBeNull();
  expect(second!.nodePos["presentation-1"]).toEqual({ x: 400, y: 20 });
});

test("a sync state from another canvas is never reused", () => {
  const snapshot = snapshotWith([sessionNode("presentation-1", "session-1")]);
  const sessions = [session({ id: "session-1" })];
  const first = sync(snapshot, sessions, null);
  expect(first).not.toBeNull();

  const other = syncedCanvasModelFromSnapshot({
    canvasId: "canvas-2",
    snapshot,
    sessions,
    statusMeta,
    currentSyncState: first!.syncState,
  });
  expect(other).not.toBeNull();
  expect(other!.nodes).toEqual([]);
});
