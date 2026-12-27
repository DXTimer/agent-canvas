import { expect, test } from "bun:test";
import type { FleetFailure } from "@agent-canvas/shared";
import { FleetStore } from "./store";
import { emptyFleetSnapshot } from "./fleet-snapshot-state";
import { session } from "./view-model-test-fixtures";

// An unreachable host's rows must not silently vanish from a merged fleet
// response — the store must carry the daemon's partial/failures envelope so
// the UI can say "N of M machines responded" instead of showing nothing.

const failure = (hostId: string): FleetFailure => ({
  hostId,
  address: `${hostId}.local`,
  message: "request timed out",
});

function withMockedFetch(handler: (url: string) => unknown, run: () => Promise<void>) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) =>
    new Response(JSON.stringify(handler(String(input))), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
  return run().finally(() => {
    globalThis.fetch = originalFetch;
  });
}

test("loadDeferredSecrets records partial/failures without leaking them into the merged snapshot", async () => {
  const store = new FleetStore();
  await withMockedFetch(
    () => ({
      sources: [],
      values: {},
      partial: true,
      failures: [failure("host-b")],
    }),
    async () => {
      await store.loadDeferredSecrets();
    },
  );

  expect(store.secretsPartial).toBe(true);
  expect(store.secretsFailures).toEqual([failure("host-b")]);
  // The envelope fields must not leak into the merged secrets snapshot.
  expect(store.snapshot.secrets).not.toHaveProperty("partial");
  expect(store.snapshot.secrets).not.toHaveProperty("failures");
});

test("loadDeferredSecrets defaults to not-partial with no failures on a clean fleet read", async () => {
  const store = new FleetStore();
  await withMockedFetch(
    () => ({ sources: [], values: {}, partial: false, failures: [] }),
    async () => {
      await store.loadDeferredSecrets();
    },
  );

  expect(store.secretsPartial).toBe(false);
  expect(store.secretsFailures).toEqual([]);
});

test("loadMoreSessions records the page's partial/failures", async () => {
  const store = new FleetStore();
  await withMockedFetch(
    () => ({
      sessions: [],
      nextCursor: undefined,
      partial: true,
      failures: [failure("host-c"), failure("host-d")],
    }),
    async () => {
      await store.loadMoreSessions();
    },
  );

  expect(store.sessionPagePartial).toBe(true);
  expect(store.sessionPageFailures).toEqual([failure("host-c"), failure("host-d")]);
});

test("loadBootstrap carries partial/failures/freshness onto the store", async () => {
  const store = new FleetStore();
  await withMockedFetch(
    () => ({
      version: 1,
      scope: "fleet",
      generatedAt: "2026-08-22T00:00:00.000Z",
      partial: true,
      freshness: [{ hostId: "host-e", state: "missing", error: "timed out" }],
      failures: [failure("host-e")],
      truncated: {
        contexts: false,
        projects: false,
        deployments: false,
        sessions: false,
        attention: false,
        canvases: false,
      },
      hosts: [],
      contexts: [],
      projects: [],
      deployments: [],
      sessions: [],
      events: [],
      attention: [],
      canvases: [],
      providerInstances: [],
    }),
    async () => {
      await store.load();
    },
  );

  expect(store.bootstrapPartial).toBe(true);
  expect(store.bootstrapFailures).toEqual([failure("host-e")]);
  expect(store.bootstrapFreshness).toEqual([
    { hostId: "host-e", state: "missing", error: "timed out" },
  ]);
});

test("a diagnostics route loads its exact historical session before publishing the initial snapshot", async () => {
  const store = new FleetStore();
  const old = session({ id: "old-root", status: "stopped", updatedAt: "2020-01-01T00:00:00Z" });
  const recent = session({ id: "recent-unrelated", status: "stopped" });
  const loadedIds: string[][] = [];
  store.subscribe(() => {
    if (store.loaded) loadedIds.push(store.snapshot.sessions.map((entry) => entry.id));
  });
  await withMockedFetch(
    (url) =>
      url === "/api/sessions?runtime_state=read"
        ? [recent, old]
        : {
            ...emptyFleetSnapshot,
            sessions: [recent],
            partial: false,
            failures: [],
            freshness: [],
            operations: [],
          },
    async () => {
      await store.loadInitial("old-root");
      await store.load();
    },
  );
  expect(store.snapshot.sessions.map((entry) => entry.id)).toContain("old-root");
  expect(loadedIds.every((ids) => ids.includes("old-root"))).toBe(true);
});
