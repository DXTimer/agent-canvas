import { afterEach, expect, test } from "bun:test";
import type { SessionRecord } from "@agent-canvas/shared";
import { FleetStore } from "./store";
import { limitSessionCache, mergeBootstrapSnapshot } from "./fleet-snapshot-state";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const record = (id: string): SessionRecord => ({
  id,
  hostId: "local",
  contextId: "context",
  runtimeAdapter: "codex-cli",
  status: "stopped",
  title: id,
  prompt: "",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
});

test("restoration is a deduplicated six-ID request independent of the history cursor", async () => {
  const store = new FleetStore();
  store.sessionPageCursor = "history-cursor";
  const calls: URL[] = [];
  globalThis.fetch = (async (input) => {
    const url = new URL(String(input), "http://localhost");
    calls.push(url);
    return new Response(
      JSON.stringify({
        sessions: [record("old"), record("unrequested")],
        partial: true,
        failures: [],
        nextCursor: "lookup-cursor",
      }),
    );
  }) as typeof fetch;
  try {
    const ids = ["old", "b", "c", "d", "e", "f", "g"];
    await Promise.all([store.hydrateFrequentSessions(ids), store.hydrateFrequentSessions(ids)]);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0].searchParams.get("sessionIds")!)).toEqual(ids.slice(0, 6));
    expect(calls[0].searchParams.has("cursor")).toBe(false);
    expect(store.sessionPageCursor).toBe("history-cursor");
    expect(store.snapshot.sessions.map((s) => s.id)).toEqual(["old"]);
  } finally {
    store.disconnect();
  }
});

test("deletion wins a late identity lookup and an unloaded tombstone still notifies listeners", async () => {
  const store = new FleetStore();
  let changes = 0;
  store.subscribe(() => changes++);
  let resolve!: (response: Response) => void;
  globalThis.fetch = (() =>
    new Promise<Response>((done) => {
      resolve = done;
    })) as unknown as typeof fetch;
  try {
    const pending = store.hydrateFrequentSessions(["deleted"]);
    store.removeSessions(["deleted"]);
    expect(changes).toBeGreaterThan(0);
    resolve(
      new Response(JSON.stringify({ sessions: [record("deleted")], partial: false, failures: [] })),
    );
    await pending;
    expect(store.snapshot.sessions).toEqual([]);
    expect(store.isSessionDeleted("deleted")).toBe(true);
  } finally {
    store.disconnect();
  }
});

test("cache eviction and bootstrap refresh protect the selected/Frequent set within 1000 records", () => {
  const records = Array.from({ length: 1_005 }, (_, i) => record(`s-${i}`));
  const retained = new Set(["s-1004", "s-1003"]);
  const bounded = limitSessionCache(records, retained);
  expect(bounded).toHaveLength(1_000);
  expect(bounded.some((s) => s.id === "s-1004")).toBe(true);
  expect(bounded.some((s) => s.id === "s-1003")).toBe(true);
  const store = new FleetStore();
  store.snapshot.sessions = records;
  const incoming = {
    ...store.snapshot,
    freshness: [],
    partial: false,
    failures: [],
  } as unknown as Parameters<typeof mergeBootstrapSnapshot>[0];
  expect(
    mergeBootstrapSnapshot(incoming, store.snapshot, retained).sessions.some(
      (s) => s.id === "s-1004",
    ),
  ).toBe(true);
});
