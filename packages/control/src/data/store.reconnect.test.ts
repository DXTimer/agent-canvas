import { expect, test } from "bun:test";
import type { SessionRecord } from "@agent-canvas/shared";
import { emptyFleetSnapshot } from "./fleet-snapshot-state";
import { FleetStore } from "./store";

const at = "2026-10-18T00:00:00.000Z";
const record = (id: string, sequence = 1): SessionRecord => ({
  id, hostId: "host", contextId: "ctx", runtimeAdapter: "claude-code",
  title: id, prompt: "", status: "running", createdAt: at, updatedAt: at,
  placement: { ownerHostId: "host", epoch: 0 },
  runtimeSummary: {
    sequence, lastActivityAt: at, activeTools: {}, activeChildren: { task: at },
    activeAgentCount: 1, activeBackgroundCommandCount: 1,
  },
});

class Stream {
  static instances: Stream[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(readonly url: string) { Stream.instances.push(this); }
  close() { this.readyState = 2; }
}

test("reopen recovers unopened cached rows outside bootstrap once, fences races, and does not poll", async () => {
  const originalFetch = globalThis.fetch;
  const originalStream = globalThis.EventSource;
  const store = new FleetStore();
  store.loaded = true;
  store.snapshot = { ...emptyFleetSnapshot, sessions: [record("recent"), ...Array.from({ length: 250 }, (_, i) => record(`old-${i}`))] };
  const urls: string[] = [];
  let resolveBootstrap!: (response: Response) => void;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });
  let batches = 0;
  const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input), "http://localhost");
    urls.push(url.pathname + url.search);
    if (url.pathname === "/api/bootstrap") return new Promise<Response>((resolve) => { resolveBootstrap = resolve; });
    if (url.pathname === "/api/sessions/page") {
      const ids = JSON.parse(url.searchParams.get("sessionIds")!) as string[];
      expect(ids.length).toBeLessThanOrEqual(100);
      batches++;
      if (ids.includes("old-1")) {
        // A live completion wins over the older HTTP checkpoint at the same session timestamp.
        store.applyDelta({ kind: "session_activity", sessionId: "old-1", hostId: "host", placementEpoch: 0, summary: { ...record("old-1", 3).runtimeSummary!, activeChildren: {}, activeAgentCount: 0, activeBackgroundCommandCount: 0 } });
      }
      return json({ sessions: ids.map((id) => ({ ...record(id, 2), status: "stopped", runtimeSummary: { ...record(id, 2).runtimeSummary!, activeChildren: {}, activeAgentCount: 0, activeBackgroundCommandCount: 0 } })), partial: false, failures: [] });
    }
    if (url.pathname.includes("relocation")) return json({ operations: [] });
    throw new Error(`Unexpected read: ${url.pathname}`);
  }) as typeof fetch;
  Stream.instances = [];
  globalThis.EventSource = Stream as unknown as typeof EventSource;
  const unsubscribe = store.subscribe(() => {
    if (!store.loading && store.snapshot.sessions.find((s) => s.id === "old-249")?.status === "stopped") resolveDone();
  });
  try {
    store.connect();
    const stream = Stream.instances[0]!;
    expect(stream.url).toContain("runtime_events=none");
    stream.onopen!();
    stream.onerror!(new Event("error"));
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(urls).toEqual([]); // No failed whole-fleet fetch while the daemon is offline.
    stream.onopen!();
    stream.onopen!(); // Coalesce repeated opens into the existing recovery window.
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(urls.filter((url) => url.startsWith("/api/bootstrap"))).toHaveLength(1);
    resolveBootstrap(json({ ...emptyFleetSnapshot, sessions: [record("recent", 2)], partial: false, failures: [], freshness: [] }));
    await done;
    expect(batches).toBe(3);
    expect(store.snapshot.sessions.find((s) => s.id === "old-249")?.runtimeSummary?.activeAgentCount).toBe(0);
    expect(store.snapshot.sessions.find((s) => s.id === "old-249")?.status).toBe("stopped");
    expect(store.snapshot.sessions.find((s) => s.id === "old-1")?.runtimeSummary?.sequence).toBe(3);
    store.applyDelta({ kind: "session_status", session: record("old-249") });
    expect(store.snapshot.sessions.find((s) => s.id === "old-249")?.status).toBe("stopped");
    expect(store.snapshot.runtimeEvents).toEqual({});
    expect(store.snapshot.runtimeEventEntries).toEqual({});
    const reads = urls.length;
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(urls).toHaveLength(reads);
    expect(urls.some((url) => url.includes("runtime-events"))).toBe(false);
    expect(Stream.instances).toHaveLength(1);
  } finally {
    unsubscribe();
    store.disconnect();
    globalThis.fetch = originalFetch;
    globalThis.EventSource = originalStream;
  }
});
