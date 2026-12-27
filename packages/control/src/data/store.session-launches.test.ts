import { expect, test } from "bun:test";
import type {
  BootstrapResponse,
  SessionLaunchOperation,
  SnapshotResponse,
} from "@agent-canvas/shared";
import { emptyFleetSnapshot, mergeBootstrapSnapshot } from "./fleet-snapshot-state";
import { FleetStore } from "./store";

function launch(
  phase: SessionLaunchOperation["phase"],
  updatedAt: string,
): SessionLaunchOperation {
  return {
    id: "launch-1",
    idempotencyKey: "launch-key",
    hostId: "host-a",
    repositoryKey: "host-a:project-a",
    reservedSessionId: "session-1",
    phase,
    message: phase,
    attempt: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt,
  };
}

test("a stale HTTP-style launch delta cannot regress newer SSE progress", () => {
  const store = new FleetStore();
  store.applyDelta({
    kind: "session_launch",
    operation: launch("canceled", "2026-01-01T00:00:02.000Z"),
  });
  store.applyDelta({
    kind: "session_launch",
    operation: launch("canceling", "2026-01-01T00:00:01.000Z"),
  });

  expect(store.snapshot.sessionLaunches[0]?.phase).toBe("canceled");

  store.applyDelta({
    kind: "session_launch",
    operation: launch("queued", "2026-01-01T00:00:03.000Z"),
  });
  expect(store.snapshot.sessionLaunches[0]?.phase).toBe("queued");
});

test("a stale bootstrap reload cannot replace a newer live launch delta", () => {
  const previous = {
    ...emptyFleetSnapshot,
    sessionLaunches: [launch("ready", "2026-01-01T00:00:02.000Z")],
  };
  const bootstrap = {
    hosts: [],
    contexts: [],
    projects: [],
    deployments: [],
    sessions: [],
    sessionLaunches: [launch("starting_runtime", "2026-01-01T00:00:01.000Z")],
    events: [],
    attention: [],
    canvases: [],
    providerInstances: [],
  } as unknown as BootstrapResponse;

  const merged = mergeBootstrapSnapshot(bootstrap, previous);

  expect(merged.sessionLaunches[0]?.phase).toBe("ready");
});

test("a stale snapshot reconciliation cannot replace a newer live launch delta", () => {
  const store = new FleetStore();
  store.applyDelta({
    kind: "session_launch",
    operation: launch("ready", "2026-01-01T00:00:02.000Z"),
  });
  const snapshot = {
    contexts: [],
    sessions: [],
    sessionLaunches: [launch("starting_runtime", "2026-01-01T00:00:01.000Z")],
    events: [],
    canvasNodes: [],
  } as unknown as SnapshotResponse;

  store.reconcileSnapshot(snapshot);

  expect(store.snapshot.sessionLaunches[0]?.phase).toBe("ready");
});
