import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { SessionRecord } from "@agent-canvas/shared";
import {
  deltaMatchesRuntimeEventFilter,
  RUNTIME_EVENT_FILTER_NONE,
  reduceRuntimeObservation,
  summarizeSessionForBucket,
} from "@agent-canvas/shared";
import { FleetStore } from "../data/store";
import { emptyFleetSnapshot } from "../data/fleet-snapshot-state";
import { currentSessionsForStore, memoStats } from "./fleet-store-selectors";
import { buildSessionListProjection } from "./session-selection";

afterEach(() => setSystemTime());

test("activity deltas update immediately inside one clock bucket and reuse unrelated session cores", () => {
  const at = new Date().toISOString();
  const make = (id: string): SessionRecord => ({
    id,
    hostId: "host",
    contextId: "ctx",
    runtimeAdapter: "claude-code",
    title: id,
    prompt: "",
    status: "running",
    createdAt: at,
    updatedAt: at,
    runtimeAttachment: { state: "attached", recoverable: true },
    runtimeSummary: {
      sequence: 1,
      lastActivityAt: at,
      lastRootTurnStartedAt: at,
      activeTools: {},
      activeChildren: {},
    },
  });
  const store = new FleetStore();
  store.loaded = true;
  store.snapshot = { ...emptyFleetSnapshot, sessions: [make("a"), make("b")] };
  const before = currentSessionsForStore(store);
  const misses = memoStats.misses,
    hits = memoStats.hits;
  store.applyDelta({
    kind: "session_activity",
    sessionId: "a",
    hostId: "host",
    placementEpoch: 0,
    summary: {
      ...store.snapshot.sessions[0]!.runtimeSummary!,
      sequence: 2,
      lastRootTurnFinishedAt: at,
      activeChildren: { command: at },
      activeAgentCount: 0,
      activeBackgroundCommandCount: 1,
    },
  });
  const after = currentSessionsForStore(store);
  expect(after.find((row) => row.id === "a")?.activity).toMatchObject({
    main: false,
    agents: 0,
    commands: 1,
  });
  expect(after.find((row) => row.id === "a")?.status).toBe("progress");
  expect(after.find((row) => row.id === "b")?.activity).toBe(
    before.find((row) => row.id === "b")?.activity,
  );
  expect(memoStats.misses - misses).toBe(1);
  expect(memoStats.hits - hits).toBe(1);
  store.disconnect();
});

test("paused independent work is retained without being counted as running in event-only snapshots", () => {
  const at = "2026-10-01T00:00:01.000Z";
  const session: SessionRecord = {
    id: "paused",
    hostId: "host",
    contextId: "ctx",
    runtimeAdapter: "claude-code",
    title: "Paused work",
    prompt: "",
    status: "running",
    createdAt: at,
    updatedAt: at,
  };
  const summary = summarizeSessionForBucket(
    session,
    [],
    [],
    [
      {
        sessionId: session.id,
        type: "child_work_status",
        workId: "command",
        workKind: "background",
        status: "paused",
        timestamp: at,
      },
    ],
  );
  expect(summary.hasActiveExecutionEvidence).toBe(true);
  expect(summary.activity).toEqual({ main: false, agents: 0, commands: 0, bounded: false });
});

test("unopened Frequent and grouped sessions retire proven old waits immediately without rebuilding quiet histories", () => {
  const promptAt = "2026-10-18T00:00:00.000Z";
  const waitAt = "2026-10-18T00:00:01.000Z";
  const finalAt = "2026-10-18T00:00:02.000Z";
  const newerWaitAt = "2026-10-18T00:00:03.000Z";
  setSystemTime(new Date("2026-10-18T00:00:04.000Z"));
  const ids = ["frequent-old", "grouped-old", "frequent-newer", "grouped-question"];
  const make = (id: string): SessionRecord => ({
    id,
    hostId: "host",
    contextId: "ctx",
    placement: { ownerHostId: "host", epoch: 0 },
    runtimeAdapter: "claude-code",
    adapterSessionId: `original-${id}`,
    title: id,
    prompt: "",
    status: "running",
    createdAt: promptAt,
    updatedAt: finalAt,
    runtimeAttachment: { state: "attached", recoverable: true },
    runtimeSummary: {
      sequence: 10,
      lastActivityAt: finalAt,
      lastRootTurnStartedAt: promptAt,
      lastRootTurnFinishedAt: finalAt,
      activeTools: {},
      activeChildren: { command: finalAt },
      activeAgentCount: 0,
      activeBackgroundCommandCount: 1,
      ...(id === "grouped-question" ? { pendingAttentionIds: ["real-question"] } : {}),
    },
    runtimeState: reduceRuntimeObservation(undefined, {
      type: "runtime_observation",
      source: "claude-hooks",
      timestamp: id === "frequent-newer" ? newerWaitAt : waitAt,
      threadId: `original-${id}`,
      attention: { id: "permission", kind: "approval", state: "waiting" },
    }),
  });
  const store = new FleetStore();
  store.loaded = true;
  store.snapshot = {
    ...emptyFleetSnapshot,
    sessions: [
      ...ids.map(make),
      ...Array.from({ length: 196 }, (_, i) => {
        const session = make(`quiet-${i}`);
        return { ...session, runtimeState: undefined };
      }),
    ],
    attention: [
      {
        id: "real-question",
        sessionId: "grouped-question",
        hostId: "host",
        type: "question",
        severity: "normal",
        title: "Choose a target",
        body: "",
        suggestedActions: [],
        createdAt: waitAt,
        state: "open",
      },
    ],
  };
  try {
    const before = currentSessionsForStore(store);
    expect(before.filter((row) => row.status === "input")).toHaveLength(4);
    const misses = memoStats.misses;
    const hits = memoStats.hits;
    for (const id of ids) {
      const session = store.snapshot.sessions.find((row) => row.id === id)!;
      // The daemon publishes the committed observation's checkpoint as a status
      // delta. It reaches the list even with no transcript subscription; there
      // is no need to send a second fleet-wide copy of the native runtime event.
      const delta = {
        kind: "session_status" as const,
        session: {
          ...session,
          runtimeState: reduceRuntimeObservation(session.runtimeState, {
            type: "runtime_observation",
            source: "claude-hooks",
            timestamp: finalAt,
            threadId: `original-${id}`,
            rootWaitsResolved: true,
          }),
          runtimeSummary: { ...session.runtimeSummary!, sequence: 11 },
        },
      };
      expect(deltaMatchesRuntimeEventFilter(delta, RUNTIME_EVENT_FILTER_NONE)).toBe(true);
      store.applyDelta(delta);
    }
    const after = currentSessionsForStore(store);
    expect(memoStats.misses - misses).toBe(4);
    expect(memoStats.hits - hits).toBe(196);
    const projection = (frequentSessionIds: string[]) =>
      buildSessionListProjection({
        sessions: after,
        query: "",
        frequentSessionIds,
      });
    const project = projection(["frequent-old", "frequent-newer"]);
    const frequentOld = project.frequentSessions.find((row) => row.id === "frequent-old")!;
    const groupedOld = project.projectGroups
      .flatMap((group) => group.statuses.flatMap((status) => status.sessions))
      .find((row) => row.id === "grouped-old")!;
    expect(frequentOld.status).toBe("progress");
    expect(groupedOld.status).toBe("progress");
    expect(frequentOld.activity).toMatchObject({ main: false, agents: 0, commands: 1 });
    expect(groupedOld.activity).toEqual(frequentOld.activity);
    expect(after.find((row) => row.id === "frequent-newer")?.status).toBe("input");
    expect(after.find((row) => row.id === "grouped-question")?.status).toBe("input");
    expect(after.find((row) => row.id === "quiet-0")?.activity).toBe(
      before.find((row) => row.id === "quiet-0")?.activity,
    );
    // Moving a row between Frequent and its project cannot change its status evidence.
    expect(projection(["grouped-old"]).frequentSessions[0]).toBe(groupedOld);
    expect(currentSessionsForStore(store)).toBe(after);
  } finally {
    store.disconnect();
  }
});
