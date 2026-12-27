import { strict as assert } from "node:assert";
import test from "node:test";
import type { SessionRecord, SnapshotResponse } from "@agent-canvas/shared";
import { FleetStore } from "./store";

const session = (id: string): SessionRecord => ({
  id,
  hostId: "host-1",
  contextId: `context-${id}`,
  runtimeAdapter: "codex-cli",
  status: "stopped",
  title: id,
  prompt: "test",
  createdAt: "2026-07-20T00:00:00.000Z",
  updatedAt: "2026-07-20T00:00:00.000Z",
});

const snapshot = (sessions: SessionRecord[]): SnapshotResponse => ({
  contexts: [],
  sessions,
  events: sessions.map((item) => ({
    id: `event-${item.id}`,
    sessionId: item.id,
    type: "progress",
    level: "info",
    summary: "test",
    timestamp: "2026-07-20T00:00:00.000Z",
  })),
  attention: sessions.map((item) => ({
    id: `attention-${item.id}`,
    hostId: item.hostId,
    sessionId: item.id,
    type: "review_ready",
    severity: "normal",
    title: "test",
    createdAt: "2026-07-20T00:00:00.000Z",
    state: "open",
  })),
  canvasNodes: [],
});

test("session_deleted removes the row and session-scoped client state immediately", () => {
  const store = new FleetStore();
  store.reconcileSnapshot(snapshot([session("one"), session("two")]));
  store.snapshot.runtimeEvents = { one: [], two: [] };
  store.snapshot.runtimeEventEntries = { one: [], two: [] };
  store.snapshot.resolvedRequestIds = { one: ["request-1"], two: ["request-2"] };

  store.applyDelta({ kind: "session_deleted", sessionId: "one" });

  assert.deepEqual(
    store.snapshot.sessions.map((item) => item.id),
    ["two"],
  );
  assert.deepEqual(
    store.snapshot.events.map((item) => item.sessionId),
    ["two"],
  );
  assert.deepEqual(
    store.snapshot.attention.map((item) => item.sessionId),
    ["two"],
  );
  assert.equal(store.snapshot.runtimeEvents.one, undefined);
  assert.equal(store.snapshot.runtimeEventEntries.one, undefined);
  assert.equal(store.snapshot.resolvedRequestIds.one, undefined);
});

test("new stores do not inherit another store's mutable snapshot", () => {
  const first = new FleetStore();
  first.snapshot.sessions.push(session("only-first"));
  first.snapshot.runtimeEvents["only-first"] = [];
  const second = new FleetStore();
  assert.deepEqual(second.snapshot.sessions, []);
  assert.deepEqual(second.snapshot.runtimeEvents, {});
});

test("an older snapshot load cannot restore sessions removed by a newer load", async () => {
  const originalFetch = globalThis.fetch;
  const pending: Array<(response: Response) => void> = [];
  const cacheModes: Array<RequestCache | undefined> = [];
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    cacheModes.push(init?.cache);
    return new Promise<Response>((resolve) => pending.push(resolve));
  }) as typeof fetch;

  try {
    const deletedSessions = Array.from({ length: 8 }, (_, index) =>
      session(`deleted-${index + 1}`),
    );
    const survivor = session("survivor");
    const store = new FleetStore();
    const olderLoad = store.load();
    const newerLoad = store.load();

    pending[1](
      new Response(JSON.stringify(snapshot([survivor])), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await newerLoad;
    pending[0](
      new Response(JSON.stringify(snapshot([...deletedSessions, survivor])), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await olderLoad;
    pending[2](
      new Response(JSON.stringify({ operations: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await Promise.resolve();

    assert.deepEqual(
      store.snapshot.sessions.map((item) => item.id),
      ["survivor"],
    );
    assert.deepEqual(cacheModes, ["no-store", "no-store", "no-store"]);
    assert.equal(store.loading, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a stale reconciliation or late status cannot resurrect eight deleted sessions", () => {
  const deletedSessions = Array.from({ length: 8 }, (_, index) =>
    session(`deleted-${index + 1}`),
  );
  const survivor = session("survivor");
  const staleSnapshot = snapshot([...deletedSessions, survivor]);
  const store = new FleetStore();
  store.reconcileSnapshot(staleSnapshot);

  store.removeSessions(deletedSessions.map((item) => item.id));
  store.reconcileSnapshot(staleSnapshot);
  store.applyDelta({
    kind: "session_status",
    session: { ...deletedSessions[0], status: "stopped" },
  });

  assert.deepEqual(
    store.snapshot.sessions.map((item) => item.id),
    ["survivor"],
  );
});
