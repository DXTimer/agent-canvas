import { strict as assert } from "node:assert";
import test from "node:test";
import type {
  RuntimeEvent,
  SequencedRuntimeEvent,
  SessionRecord,
  SnapshotResponse,
} from "@agent-canvas/shared";
import {
  emptyFleetSnapshot,
  normalizeFleetSnapshot,
  seedRuntimeEventsSnapshot,
  type FleetSnapshot,
} from "./fleet-snapshot-state";

const evt = (overrides: Partial<RuntimeEvent> = {}): RuntimeEvent =>
  ({
    sessionId: "session-1",
    providerInstanceId: "claude-code",
    providerKind: "claude-code",
    timestamp: "2026-07-05T00:00:00.000Z",
    type: "message_chunk",
    role: "assistant",
    text: "x",
    ...overrides,
  }) as RuntimeEvent;

const textOf = (event: RuntimeEvent) => (event.type === "message_chunk" ? event.text : "");
const sequenced = (sequence: number, event: RuntimeEvent): SequencedRuntimeEvent => ({
  sequence,
  event,
});

const sessionRecord = (id: string): SessionRecord => ({
  id,
  hostId: "host-1",
  contextId: "ctx-1",
  runtimeAdapter: "claude-code",
  status: "running",
  title: "Work",
  prompt: "go",
  createdAt: "2026-07-05T00:00:00.000Z",
  updatedAt: "2026-07-05T00:00:00.000Z",
});

const snapshotWith = (
  sessions: SessionRecord[],
  runtimeEventEntries: Record<string, SequencedRuntimeEvent[]> = {},
): FleetSnapshot => ({
  ...emptyFleetSnapshot,
  sessions,
  runtimeEventEntries,
  runtimeEvents: Object.fromEntries(
    Object.entries(runtimeEventEntries).map(([sessionId, entries]) => [
      sessionId,
      entries.map((item) => item.event),
    ]),
  ),
});

test("normalizeFleetSnapshot carries the RuntimeEvent buffer forward for present sessions", () => {
  const snapshot: SnapshotResponse = {
    contexts: [],
    sessions: [sessionRecord("session-1")],
    events: [],
    canvasNodes: [],
  };
  const previous = { "session-1": [evt({ text: "a" }), evt({ text: "b" })] };

  const next = normalizeFleetSnapshot(snapshot, previous);

  assert.deepEqual(next.runtimeEvents["session-1"].map(textOf), ["a", "b"]);
});

test("normalizeFleetSnapshot drops the buffer for sessions absent from the reload", () => {
  const snapshot: SnapshotResponse = {
    contexts: [],
    sessions: [sessionRecord("session-1")],
    events: [],
    canvasNodes: [],
  };
  const previous = {
    "session-1": [evt({ text: "a" })],
    "gone-session": [evt({ sessionId: "gone-session", text: "z" })],
  };

  const next = normalizeFleetSnapshot(snapshot, previous);

  assert.deepEqual(next.runtimeEvents["session-1"].map(textOf), ["a"]);
  assert.equal(next.runtimeEvents["gone-session"], undefined);
});

test("normalizeFleetSnapshot defaults to an empty buffer when no previous is passed", () => {
  const snapshot: SnapshotResponse = {
    contexts: [],
    sessions: [sessionRecord("session-1")],
    events: [],
    canvasNodes: [],
  };
  assert.deepEqual(normalizeFleetSnapshot(snapshot).runtimeEvents, {});
});

test("seedRuntimeEventsSnapshot seeds a session with the full backfill", () => {
  const backfill = [
    sequenced(1, evt({ text: "a" })),
    sequenced(2, evt({ text: "b" })),
    sequenced(3, evt({ text: "c" })),
  ];
  const next = seedRuntimeEventsSnapshot(
    snapshotWith([sessionRecord("session-1")]),
    "session-1",
    backfill,
    3,
    true,
  );
  assert.deepEqual(next.runtimeEvents["session-1"].map(textOf), ["a", "b", "c"]);
});

test("seedRuntimeEventsSnapshot merges backfill + live without loss or duplication", () => {
  // Live buffer already holds b, c (arrived over SSE before backfill returned);
  // backfill holds a, b, c (server had all three). d arrived live after backfill.
  const live = [
    sequenced(2, evt({ text: "b" })),
    sequenced(3, evt({ text: "c" })),
    sequenced(4, evt({ text: "d" })),
  ];
  const backfill = [
    sequenced(1, evt({ text: "a" })),
    sequenced(2, evt({ text: "b" })),
    sequenced(3, evt({ text: "c" })),
  ];
  const start = snapshotWith([sessionRecord("session-1")], { "session-1": live });

  const next = seedRuntimeEventsSnapshot(start, "session-1", backfill, 3, true);

  // Backfill is authoritative; only the newer live-only event (d) is appended,
  // and the overlapping b/c are not duplicated.
  assert.deepEqual(next.runtimeEvents["session-1"].map(textOf), ["a", "b", "c", "d"]);
});

test("seedRuntimeEventsSnapshot keeps live events newer than an empty backfill", () => {
  // Empty daemon buffer (e.g. events only started streaming after the fetch);
  // the live events must survive the seed rather than be replaced away.
  const live = [sequenced(1, evt({ text: "live-1" })), sequenced(2, evt({ text: "live-2" }))];
  const start = snapshotWith([sessionRecord("session-1")], { "session-1": live });

  const next = seedRuntimeEventsSnapshot(start, "session-1", [], 0, true);

  assert.deepEqual(next.runtimeEvents["session-1"].map(textOf), ["live-1", "live-2"]);
});

test("seedRuntimeEventsSnapshot leaves other sessions' buffers untouched", () => {
  const start = snapshotWith([sessionRecord("session-1"), sessionRecord("session-2")], {
    "session-2": [sequenced(1, evt({ sessionId: "session-2", text: "keep" }))],
  });

  const next = seedRuntimeEventsSnapshot(
    start,
    "session-1",
    [sequenced(1, evt({ text: "a" }))],
    1,
    true,
  );

  assert.deepEqual(next.runtimeEvents["session-1"].map(textOf), ["a"]);
  assert.deepEqual(next.runtimeEvents["session-2"].map(textOf), ["keep"]);
});

test("sequence merge preserves distinct events with identical payloads", () => {
  const duplicate = evt({ text: "same" });
  const next = seedRuntimeEventsSnapshot(
    snapshotWith([sessionRecord("session-1")], {
      "session-1": [sequenced(2, duplicate)],
    }),
    "session-1",
    [sequenced(1, duplicate), sequenced(2, duplicate)],
    2,
    true,
  );

  assert.deepEqual(next.runtimeEvents["session-1"].map(textOf), ["same", "same"]);
});
