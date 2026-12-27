import { strict as assert } from "node:assert";
import test from "node:test";
import type { SessionRecord, SessionRelocationOperation, SnapshotResponse } from "@agent-canvas/shared";
import { FleetStore } from "./store";

const operation = (overrides: Partial<SessionRelocationOperation> = {}): SessionRelocationOperation => ({
  id: "relocation-1",
  idempotencyKey: "key-1",
  sessionId: "session-1",
  sourceHostId: "source",
  targetHostId: "target",
  basePlacementEpoch: 2,
  targetPlacementEpoch: 3,
  phase: "preflight",
  message: "Staged",
  attempt: 0,
  createdAt: "2026-08-21T00:00:00.000Z",
  updatedAt: "2026-08-21T00:00:00.000Z",
  ...overrides,
});

test("FleetStore accepts streamed progress and rejects a stale relocation snapshot", () => {
  const store = new FleetStore();
  store.applyDelta({ kind: "session_relocation", operation: operation({ phase: "snapshotting", updatedAt: "2026-08-21T00:01:00.000Z" }) });
  store.applyDelta({ kind: "session_relocation", operation: operation({ phase: "preflight", updatedAt: "2026-08-21T00:00:00.000Z" }) });
  assert.equal(store.snapshot.sessionRelocations[0].phase, "snapshotting");
});

test("FleetStore inspect refreshes the durable operation without replacing newer progress", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ operation: operation({ phase: "preflight" }) }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
  try {
    const store = new FleetStore();
    store.applyDelta({
      kind: "session_relocation",
      operation: operation({ phase: "transferring", updatedAt: "2026-08-21T00:01:00.000Z" }),
    });
    await store.inspectSessionRelocation("relocation-1");
    assert.equal(store.snapshot.sessionRelocations[0].phase, "transferring");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("FleetStore preserves live relocation progress across a stale snapshot refresh", () => {
  const store = new FleetStore();
  store.applyDelta({
    kind: "session_relocation",
    operation: operation({ phase: "validating", updatedAt: "2026-08-21T00:01:00.000Z" }),
  });
  const snapshot: SnapshotResponse = {
    contexts: [],
    sessions: [
      {
        id: "session-1",
        hostId: "source",
        placement: { ownerHostId: "source", epoch: 2 },
        contextId: "context-1",
        runtimeAdapter: "codex-cli",
        status: "running",
        title: "Work",
        prompt: "continue",
        createdAt: "2026-08-21T00:00:00.000Z",
        updatedAt: "2026-08-21T00:00:00.000Z",
      } satisfies SessionRecord,
    ],
    events: [],
    canvasNodes: [],
  };
  store.reconcileSnapshot(snapshot);
  assert.equal(store.snapshot.sessionRelocations[0].phase, "validating");
});

test("FleetStore prevents duplicate starts while the first request is in flight", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let resolveResponse!: (response: Response) => void;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    });
  }) as unknown as typeof fetch;
  try {
    const store = new FleetStore();
    const first = store.startSessionRelocation({ idempotencyKey: "key", sessionId: "session-1", targetHostId: "target", expectedPlacementEpoch: 2 });
    const second = store.startSessionRelocation({ idempotencyKey: "key-2", sessionId: "session-1", targetHostId: "target", expectedPlacementEpoch: 2 });
    assert.equal(await second, undefined);
    assert.equal(calls, 1);
    resolveResponse(new Response(JSON.stringify({ operation: operation() }), { status: 202, headers: { "content-type": "application/json" } }));
    await first;
    assert.equal(store.snapshot.sessionRelocations.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("FleetStore applies retry and completion updates at the same timestamp", () => {
  const store = new FleetStore();
  store.applyDelta({ kind: "session_relocation", operation: operation({ phase: "failed", error: "import failed" }) });
  store.applyDelta({ kind: "session_relocation", operation: operation({ phase: "preflight", attempt: 1 }) });
  store.applyDelta({ kind: "session_relocation", operation: operation({ phase: "completed", attempt: 1, committedAt: "2026-08-21T00:02:00.000Z" }) });
  assert.equal(store.snapshot.sessionRelocations[0].phase, "completed");
  assert.equal(store.snapshot.sessionRelocations[0].committedAt, "2026-08-21T00:02:00.000Z");
});
