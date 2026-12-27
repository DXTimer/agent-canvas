import { strict as assert } from "node:assert";
import test from "node:test";
import type { RuntimeEvent, SessionRecord, SnapshotResponse } from "@agent-canvas/shared";
import { RUNTIME_EVENT_CAP } from "./fleet-snapshot-state";
import { FleetStore, RUNTIME_EVENT_SESSION_CACHE_LIMIT } from "./store";

const runtimeEvent = (overrides: Partial<RuntimeEvent> = {}): RuntimeEvent =>
  ({
    sessionId: "session-1",
    providerInstanceId: "claude-code",
    providerKind: "claude-code",
    timestamp: "2026-07-05T00:00:00.000Z",
    type: "message_chunk",
    role: "assistant",
    text: "hi",
    ...overrides,
  }) as RuntimeEvent;

const sessionRecord = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "session-1",
  hostId: "host-1",
  contextId: "ctx-1",
  runtimeAdapter: "claude-code",
  status: "running",
  title: "Work",
  prompt: "go",
  createdAt: "2026-07-05T00:00:00.000Z",
  updatedAt: "2026-07-05T00:00:00.000Z",
  ...overrides,
});

const snapshotWith = (sessions: SessionRecord[]): SnapshotResponse => ({
  contexts: [],
  sessions,
  events: [],
  canvasNodes: [],
});

test("FleetStore appends runtime_event deltas into the per-session buffer", () => {
  const store = new FleetStore();
  store.applyDelta({ kind: "runtime_event", event: runtimeEvent({ text: "a" }), sequence: 1 });
  store.applyDelta({ kind: "runtime_event", event: runtimeEvent({ text: "b" }), sequence: 2 });
  store.applyDelta({
    kind: "runtime_event",
    event: runtimeEvent({ sessionId: "session-2", text: "c" }),
    sequence: 1,
  });

  assert.equal(store.snapshot.runtimeEvents["session-1"].length, 2);
  assert.deepEqual(
    store.snapshot.runtimeEvents["session-1"].map((event) =>
      event.type === "message_chunk" ? event.text : "",
    ),
    ["a", "b"],
  );
  assert.equal(store.snapshot.runtimeEvents["session-2"].length, 1);
});

test("FleetStore caps the per-session runtime_event buffer and drops oldest", () => {
  const store = new FleetStore();
  const total = RUNTIME_EVENT_CAP + 25;
  for (let index = 0; index < total; index += 1) {
    store.applyDelta({
      kind: "runtime_event",
      event: runtimeEvent({ text: String(index) }),
      sequence: index + 1,
    });
  }

  const buffer = store.snapshot.runtimeEvents["session-1"];
  assert.equal(buffer.length, RUNTIME_EVENT_CAP);
  // Oldest (indices 0..24) dropped; newest retained in order.
  const first = buffer[0];
  const last = buffer[buffer.length - 1];
  assert.equal(first.type === "message_chunk" ? first.text : "", String(total - RUNTIME_EVENT_CAP));
  assert.equal(last.type === "message_chunk" ? last.text : "", String(total - 1));
});

test("FleetStore keeps runtimeEvents across a session_status delta (regression)", () => {
  const store = new FleetStore();
  store.applyDelta({ kind: "runtime_event", event: runtimeEvent({ text: "a" }), sequence: 1 });
  store.applyDelta({ kind: "runtime_event", event: runtimeEvent({ text: "b" }), sequence: 2 });

  // A status change for the SAME session must not wipe its rich timeline buffer.
  store.applyDelta({
    kind: "session_status",
    session: sessionRecord({ status: "needs_attention" }),
  });

  assert.equal(store.snapshot.runtimeEvents["session-1"].length, 2);
  assert.deepEqual(
    store.snapshot.runtimeEvents["session-1"].map((event) =>
      event.type === "message_chunk" ? event.text : "",
    ),
    ["a", "b"],
  );
});

test("unopened session activity uses committed checkpoints and rejects stale placement or sequence", () => {
  const store = new FleetStore();
  store.reconcileSnapshot(snapshotWith([sessionRecord({ placement: { ownerHostId: "host-1", epoch: 2 } })]));
  const summary = { sequence: 10, runtimeGenerationId: "g", lastActivityAt: "2026-10-02T00:00:00Z", lastRootMessage: "Committed output", activeTools: {}, activeChildren: {} };
  store.applyDelta({ kind: "session_activity", sessionId: "session-1", hostId: "host-1", placementEpoch: 2, summary });
  assert.deepEqual(store.snapshot.sessions[0].runtimeSummary, summary);
  assert.equal(store.snapshot.runtimeEvents["session-1"], undefined);
  store.applyDelta({ kind: "session_activity", sessionId: "session-1", hostId: "host-1", placementEpoch: 1, summary: { ...summary, sequence: 20, lastRootMessage: "Old owner" } });
  store.applyDelta({ kind: "session_activity", sessionId: "session-1", hostId: "host-1", placementEpoch: 2, summary: { ...summary, sequence: 9, lastRootMessage: "Old checkpoint" } });
  assert.deepEqual(store.snapshot.sessions[0].runtimeSummary, summary);
});

test("hosts without canonical v2 advertise an explicit update requirement", () => {
  const store = new FleetStore();
  store.applyDelta({ kind: "host_status", host: { id: "old", name: "Old daemon", address: "http://old.test", daemonVersion: "1", status: "online", lastSeen: "now", capabilities: [] } });
  assert.equal(store.snapshot.hosts[0].runtimeEventsCompatibility?.state, "update_required");
  store.applyDelta({ kind: "host_status", host: { ...store.snapshot.hosts[0], capabilities: [{ id: "coding.runtime-events.v2", label: "Runtime events", available: true, values: ["2"] }] } });
  assert.equal(store.snapshot.hosts[0].runtimeEventsCompatibility, undefined);
});

test("FleetStore ignores a stale-owner status delta after a placement commit", () => {
  const store = new FleetStore();
  store.applyDelta({
    kind: "session_status",
    session: sessionRecord({
      hostId: "target-host",
      placement: { ownerHostId: "target-host", epoch: 4 },
      updatedAt: "2026-07-05T00:01:00.000Z",
    }),
  });
  store.applyDelta({
    kind: "session_status",
    session: sessionRecord({
      hostId: "source-host",
      placement: { ownerHostId: "source-host", epoch: 3 },
      updatedAt: "2026-07-05T00:02:00.000Z",
    }),
  });

  assert.equal(store.snapshot.sessions.length, 1);
  assert.equal(store.snapshot.sessions[0].hostId, "target-host");
  assert.equal(store.snapshot.sessions[0].placement?.epoch, 4);
});

test("reconcileSnapshot preserves runtimeEvents for present sessions and drops removed ones", () => {
  const store = new FleetStore();
  store.applyDelta({ kind: "runtime_event", event: runtimeEvent({ text: "a" }), sequence: 1 });
  store.applyDelta({
    kind: "runtime_event",
    event: runtimeEvent({ sessionId: "session-2", text: "z" }),
    sequence: 1,
  });

  // A full snapshot refetch (follow-up send, SSE reconnect, etc.) that still lists
  // session-1 must keep its buffer; session-2 is gone (deleted) so it drops.
  store.reconcileSnapshot(snapshotWith([sessionRecord({ id: "session-1" })]));

  assert.deepEqual(
    store.snapshot.runtimeEvents["session-1"].map((event) =>
      event.type === "message_chunk" ? event.text : "",
    ),
    ["a"],
  );
  assert.equal(store.snapshot.runtimeEvents["session-2"], undefined);
});

test("SSE reconnect replays after the cursor and keeps a live event that races the fetch", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  let requestedUrl = "";
  let resolveReplay!: (response: Response) => void;
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCount += 1;
    requestedUrl = String(input);
    if (fetchCount === 1) {
      return new Response(
        JSON.stringify({
          events: [{ sequence: 1, event: runtimeEvent({ text: "first" }) }],
          lastSequence: 1,
          reset: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Promise<Response>((resolve) => {
      resolveReplay = resolve;
    });
  }) as typeof fetch;

  try {
    const store = new FleetStore();
    await store.seedRuntimeEvents("session-1");
    // The cursor is only sound once the LIVE filter carries this session's full
    // runtime-event stream. Until then the buffer is sparse — fleet-status events
    // are exempt from the filter, so an unsubscribed session accumulates turn and
    // tool events while its message_chunks are dropped — and seeding from
    // `at(-1).sequence` would ask for events after the newest sparse entry,
    // silently skipping the entire earlier transcript. Mark it covered here so
    // this test exercises the incremental path it is about.
    store.markRuntimeEventCoverageForTest("session-1");
    store.handleEventStreamOpen();
    store.handleEventStreamOpen();

    assert.equal(requestedUrl, "/api/sessions/session-1/runtime-events?afterSequence=1");
    // This live event arrives after replay started but before its response. It
    // intentionally has the same payload as the replayed event at sequence 2.
    store.applyDelta({
      kind: "runtime_event",
      event: runtimeEvent({ text: "same" }),
      sequence: 3,
    });
    resolveReplay(
      new Response(
        JSON.stringify({
          events: [{ sequence: 2, event: runtimeEvent({ text: "same" }) }],
          lastSequence: 2,
          reset: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepEqual(
      store.snapshot.runtimeEventEntries["session-1"].map((item) => item.sequence),
      [1, 2, 3],
    );
    assert.deepEqual(
      store.snapshot.runtimeEvents["session-1"].map((event) =>
        event.type === "message_chunk" ? event.text : "",
      ),
      ["first", "same", "same"],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// --- Emit coalescing (render-storm containment) -------------------------------

const normalizedEvent = (id: string, timestamp: string) => ({
  id,
  sessionId: "session-1",
  type: "progress" as const,
  level: "info" as const,
  summary: id,
  timestamp,
});

test("FleetStore coalesces streaming notifications into one leading wake-up per window", () => {
  const store = new FleetStore();
  let wakeUps = 0;
  store.subscribe(() => {
    wakeUps += 1;
  });

  for (let index = 0; index < 200; index += 1) {
    store.applyDelta({
      kind: "runtime_event",
      event: runtimeEvent({ text: `chunk-${index}` }),
      sequence: index + 1,
    });
  }

  // One leading-edge wake-up covers the whole burst; the rest are collapsed into
  // a trailing flush that has not fired yet.
  assert.equal(wakeUps, 1);
  // Every delta still reached the snapshot, in order — coalescing collapses
  // NOTIFICATIONS, never state.
  assert.equal(store.snapshot.runtimeEvents["session-1"].length, 200);
  assert.equal(store.version, 200);

  store.flushEmit();
  assert.equal(wakeUps, 2);
  // A flush with nothing pending is a no-op.
  store.flushEmit();
  assert.equal(wakeUps, 2);
  store.disconnect();
});

test("FleetStore flushes interactive changes without waiting for the window", () => {
  const store = new FleetStore();
  store.applyDelta({ kind: "runtime_event", event: runtimeEvent(), sequence: 1 });
  let wakeUps = 0;
  store.subscribe(() => {
    wakeUps += 1;
  });

  // A coalescing window is already open (streaming), so a plain delta is deferred…
  store.applyDelta({ kind: "runtime_event", event: runtimeEvent(), sequence: 2 });
  assert.equal(wakeUps, 0);

  // …but an optimistic, user-initiated resolution is not.
  store.reconcileSnapshot(snapshotWith([sessionRecord({ id: "session-1" })]));
  assert.equal(wakeUps, 1);
  store.disconnect();
});

test("FleetStore caps the projected event log and keeps the newest records", () => {
  const store = new FleetStore();
  for (let index = 0; index < 2_600; index += 1) {
    store.applyDelta({
      kind: "event",
      event: normalizedEvent(
        `event-${index}`,
        new Date(Date.UTC(2026, 6, 5) + index * 1_000).toISOString(),
      ),
    });
  }

  assert.ok(store.snapshot.events.length <= 2_000 + 256);
  const ids = new Set(store.snapshot.events.map((event) => event.id));
  assert.ok(ids.has("event-2599"));
  assert.ok(!ids.has("event-0"));
  store.disconnect();
});

test("FleetStore coalesces a listener that writes back into the store", async () => {
  const store = new FleetStore();
  let wakeUps = 0;
  let reentered = false;
  store.subscribe(() => {
    wakeUps += 1;
    if (reentered) return;
    reentered = true;
    // A listener reacting by mutating the store must not recurse into another
    // synchronous wake-up; the write rides the next flush instead.
    store.applyDelta({ kind: "runtime_event", event: runtimeEvent({ text: "echo" }), sequence: 2 });
  });

  store.applyDelta({ kind: "runtime_event", event: runtimeEvent({ text: "first" }), sequence: 1 });
  assert.equal(wakeUps, 1);
  assert.equal(store.snapshot.runtimeEvents["session-1"].length, 2);

  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(wakeUps, 2);
  store.disconnect();
});

// --- Interest-driven subscription + make-before-break resubscribe -------------

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onopen: (() => void) | null = null;
  closed = false;

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  close() {
    this.closed = true;
  }

  emitOpen() {
    this.onopen?.();
  }

  emitError() {
    this.onerror?.(new Event("error"));
  }

  emitDelta(delta: unknown) {
    this.onmessage?.({ data: JSON.stringify(delta) });
  }
}

/**
 * Install the EventSource + fetch doubles. `fetch` stands in for the runtime-event
 * backfill seedRuntimeEvents issues; it records the URLs so replay can be asserted.
 */
function withFakeStream(run: (state: { seedUrls: string[] }) => void | Promise<void>) {
  const originalEventSource = globalThis.EventSource;
  const originalFetch = globalThis.fetch;
  const state = { seedUrls: [] as string[] };
  FakeEventSource.instances = [];
  (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
  globalThis.fetch = (async (input: string | URL | Request) => {
    state.seedUrls.push(String(input));
    return new Response(JSON.stringify({ events: [], lastSequence: 0, reset: false }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const restore = () => {
    (globalThis as { EventSource?: unknown }).EventSource = originalEventSource;
    globalThis.fetch = originalFetch;
  };
  const result = run(state);
  if (result instanceof Promise) return result.finally(restore);
  restore();
  return undefined;
}

test("the stream subscribes to none while this client tracks no timeline", () =>
  withFakeStream(() => {
    const store = new FleetStore();
    store.connect();

    assert.equal(FakeEventSource.instances.length, 1);
    assert.equal(FakeEventSource.instances[0].url, "/api/events/stream?runtime_events=none&runtime_state=read");
    store.disconnect();
  }));

test("selecting sessions resubscribes once with the whole interest set", async () => {
  await withFakeStream(async (state) => {
    const store = new FleetStore();
    store.connect();
    FakeEventSource.instances[0].emitOpen();

    await store.seedRuntimeEvents("session-2");
    await store.seedRuntimeEvents("session-1");
    // Re-selecting a tracked session is not growth: it must not cost a swap.
    await store.seedRuntimeEvents("session-1");
    // Still one connection — the window has not elapsed.
    assert.equal(FakeEventSource.instances.length, 1);

    store.flushResubscribe();
    assert.equal(FakeEventSource.instances.length, 2);
    assert.equal(
      FakeEventSource.instances[1].url,
      "/api/events/stream?runtime_events=session-1%2Csession-2&runtime_state=read",
    );
    // A second flush with nothing pending is a no-op.
    store.flushResubscribe();
    assert.equal(FakeEventSource.instances.length, 2);
    // Each select still backfills over HTTP (unchanged); only the SUBSCRIPTION
    // is swapped, and only once.
    assert.equal(state.seedUrls.length, 3);
    store.disconnect();
  });
});

test("browsing sessions bounds full transcripts and releases old tool payloads", async () => {
  await withFakeStream(async (state) => {
    const store = new FleetStore();
    store.connect();
    FakeEventSource.instances[0].emitOpen();
    await store.seedRuntimeEvents("session-1");
    store.applyDelta({ kind: "runtime_event", event: runtimeEvent(), sequence: 1 });
    store.applyDelta({
      kind: "runtime_event",
      event: runtimeEvent({
        type: "tool_call",
        toolCallId: "tool",
        name: "exec",
        status: "in_progress",
        input: "large input",
        output: "large output",
      }),
      sequence: 2,
    });
    for (let i = 2; i <= RUNTIME_EVENT_SESSION_CACHE_LIMIT + 1; i++)
      await store.seedRuntimeEvents(`session-${i}`);
    const retained = store.snapshot.runtimeEvents["session-1"];
    assert.equal(retained.length, 1);
    assert.equal(retained[0].type, "tool_call");
    assert.equal("output" in retained[0], false);
    assert.equal("input" in retained[0], false);
    assert.deepEqual(
      store.snapshot.runtimeEventEntries["session-1"].map((entry) => entry.event),
      retained,
    );
    // A late frame from the old connection must not refill the evicted buffer.
    store.applyDelta({ kind: "runtime_event", event: runtimeEvent(), sequence: 3 });
    assert.equal(store.snapshot.runtimeEvents["session-1"].length, 1);
    store.flushResubscribe();
    const candidate = FakeEventSource.instances.at(-1)!;
    const interest = new URL(candidate.url, "http://localhost").searchParams
      .get("runtime_events")!
      .split(",");
    assert.equal(interest.length, RUNTIME_EVENT_SESSION_CACHE_LIMIT);
    assert.equal(interest.includes("session-1"), false);
    candidate.emitOpen();
    await Promise.resolve();
    await store.seedRuntimeEvents("session-1");
    assert.equal(state.seedUrls.at(-1)?.includes("afterSequence"), false);
    store.applyDelta({
      kind: "runtime_event",
      event: runtimeEvent({ text: "reopened" }),
      sequence: 4,
    });
    assert.equal(store.snapshot.runtimeEvents["session-1"].at(-1)?.type, "message_chunk");
    store.disconnect();
  });
});

test("unopened sessions retain tool status without retaining tool payloads", () => {
  const store = new FleetStore();
  store.applyDelta({
    kind: "runtime_event",
    sequence: 1,
    event: runtimeEvent({
      type: "tool_call",
      toolCallId: "tool",
      name: "exec",
      status: "completed",
      input: { command: "ls" },
      output: "result",
      outputMode: "snapshot",
    }),
  });
  const event = store.snapshot.runtimeEvents["session-1"][0];
  assert.equal(event.type, "tool_call");
  if (event.type === "tool_call") {
    assert.equal(event.status, "completed");
    assert.equal(event.toolCallId, "tool");
    assert.equal(event.output, undefined);
    assert.equal(event.input, undefined);
  }
  store.disconnect();
});

test("an evicted in-flight replay cannot restore its payloads after a quick reopen", async () => {
  await withFakeStream(async () => {
    const store = new FleetStore();
    const ordinaryFetch = globalThis.fetch;
    let release!: (response: Response) => void;
    let first = true;
    globalThis.fetch = ((input: string | URL | Request) => {
      if (first) {
        first = false;
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
      return ordinaryFetch(input);
    }) as typeof fetch;
    try {
      const stale = store.seedRuntimeEvents("session-1");
      for (let i = 2; i <= RUNTIME_EVENT_SESSION_CACHE_LIMIT + 1; i++)
        await store.seedRuntimeEvents(`session-${i}`);
      await store.seedRuntimeEvents("session-1");
      release(
        Response.json({
          events: [{ sequence: 1, event: runtimeEvent({ text: "stale replay" }) }],
          lastSequence: 1,
          reset: false,
        }),
      );
      await stale;
      assert.deepEqual(store.snapshot.runtimeEvents["session-1"], []);
    } finally {
      globalThis.fetch = ordinaryFetch;
      store.disconnect();
    }
  });
});

test("resubscribe is make-before-break: the old stream stays open until the new one opens", async () => {
  await withFakeStream(async () => {
    const store = new FleetStore();
    store.connect();
    const first = FakeEventSource.instances[0];
    first.emitOpen();
    await store.seedRuntimeEvents("session-1");
    store.flushResubscribe();
    const second = FakeEventSource.instances[1];

    // The replacement is live but unopened: the old connection MUST still be up,
    // otherwise coarse deltas would fall into the gap.
    assert.equal(first.closed, false);
    first.emitDelta({ kind: "host_status", host: { id: "host-1", name: "one" } });
    assert.equal(store.snapshot.hosts.length, 1);

    // Both connections deliver during the overlap; duplicates are absorbed.
    first.emitDelta({ kind: "runtime_event", event: runtimeEvent({ text: "dup" }), sequence: 1 });
    second.emitDelta({ kind: "runtime_event", event: runtimeEvent({ text: "dup" }), sequence: 1 });
    assert.equal(store.snapshot.runtimeEvents["session-1"].length, 1);

    second.emitOpen();
    assert.equal(first.closed, true);
    assert.equal(second.closed, false);

    // The promoted stream is the live one now.
    second.emitDelta({
      kind: "runtime_event",
      event: runtimeEvent({ text: "after" }),
      sequence: 2,
    });
    assert.equal(store.snapshot.runtimeEvents["session-1"].length, 2);
    store.disconnect();
  });
});

test("promoting a resubscribed stream replays the timelines the new filter newly covers", async () => {
  await withFakeStream(async (state) => {
    const store = new FleetStore();
    store.connect();
    // The connection being replaced never opened: promotion is still a reconnect,
    // so the replacement must replay rather than be treated as a first open.
    await store.seedRuntimeEvents("session-1");
    store.flushResubscribe();
    state.seedUrls.length = 0;

    FakeEventSource.instances[1].emitOpen();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // session-1 was NOT covered by the previous filter (the client opened on
    // `none`), so the promotion replays it from its cursor.
    assert.deepEqual(state.seedUrls, ["/api/sessions/session-1/runtime-events"]);
    store.disconnect();
  });
});

test("promoting a stream does NOT replay timelines the previous filter already covered", async () => {
  // Deliberate behaviour change: promotion used to replay the ENTIRE interest set.
  // Because a swap is armed by every first-time session selection, that made backfill
  // quadratic in sessions visited — the k-th session opened issued k requests. A session
  // the old filter already carried cannot have missed anything, because make-before-break
  // keeps the old connection delivering until the new one is live.
  await withFakeStream(async (state) => {
    const store = new FleetStore();
    store.connect();

    await store.seedRuntimeEvents("session-1");
    store.flushResubscribe();
    FakeEventSource.instances[1].emitOpen();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Now add a second session: the filter grows from {session-1} to {session-1, session-2}.
    state.seedUrls.length = 0;
    await store.seedRuntimeEvents("session-2");
    state.seedUrls.length = 0;
    store.flushResubscribe();
    FakeEventSource.instances[2].emitOpen();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Only the newly covered session replays. session-1 was already carried.
    assert.deepEqual(state.seedUrls, ["/api/sessions/session-2/runtime-events"]);
    store.disconnect();
  });
});

test("a replacement stream that errors before opening keeps the old one and does not leak", async () => {
  await withFakeStream(async () => {
    const store = new FleetStore();
    store.connect();
    const first = FakeEventSource.instances[0];
    first.emitOpen();
    await store.seedRuntimeEvents("session-1");
    store.flushResubscribe();
    const second = FakeEventSource.instances[1];

    second.emitError();
    assert.equal(second.closed, true);
    assert.equal(first.closed, false);
    // The live stream still delivers.
    first.emitDelta({ kind: "runtime_event", event: runtimeEvent({ text: "still" }), sequence: 1 });
    assert.equal(store.snapshot.runtimeEvents["session-1"].length, 1);

    // The failed candidate was cleared, so the retry can open a fresh one.
    store.flushResubscribe();
    assert.equal(FakeEventSource.instances.length, 3);
    assert.equal(FakeEventSource.instances[2].url, "/api/events/stream?runtime_events=session-1&runtime_state=read");
    store.disconnect();
  });
});

test("disconnect tears down both connections when a swap is in flight", async () => {
  await withFakeStream(async () => {
    const store = new FleetStore();
    store.connect();
    FakeEventSource.instances[0].emitOpen();
    await store.seedRuntimeEvents("session-1");
    store.flushResubscribe();

    store.disconnect();

    assert.equal(FakeEventSource.instances.length, 2);
    assert.ok(FakeEventSource.instances.every((source) => source.closed));
  });
});

test("removing a session shrinks the filter lazily, without its own reconnect", async () => {
  await withFakeStream(async () => {
    const store = new FleetStore();
    store.connect();
    FakeEventSource.instances[0].emitOpen();
    await store.seedRuntimeEvents("session-1");
    await store.seedRuntimeEvents("session-2");
    store.flushResubscribe();
    FakeEventSource.instances[1].emitOpen();

    store.removeSessions(["session-2"]);
    // No eager churn: shrinking arms nothing.
    store.flushResubscribe();
    assert.equal(FakeEventSource.instances.length, 2);

    // The smaller set rides along on the next growth-driven swap.
    await store.seedRuntimeEvents("session-3");
    store.flushResubscribe();
    assert.equal(
      FakeEventSource.instances[2].url,
      "/api/events/stream?runtime_events=session-1%2Csession-3&runtime_state=read",
    );
    store.disconnect();
  });
});

test("a sparse buffer replays in full rather than seeding from a misleading cursor", async () => {
  // Regression guard for the bug the fleet-status exemption introduced. An
  // unsubscribed session still buffers turn/tool events, so the buffer is sparse.
  // Seeding from its last sequence made the daemon treat the cursor as in-range
  // and return only newer events, so the whole assistant transcript before it was
  // never fetched and the timeline rendered tool calls with no text.
  await withFakeStream(async (state) => {
    const store = new FleetStore();
    store.connect();
    // A fleet-status event arrives for a session this client never opened.
    store.applyDelta({
      kind: "runtime_event",
      sequence: 98,
      event: { ...runtimeEvent({ text: "" }), type: "tool_call" } as never,
    });
    state.seedUrls.length = 0;

    await store.seedRuntimeEvents("session-1");

    // No afterSequence: the sparse 98 must not be used as a cursor.
    assert.deepEqual(state.seedUrls, ["/api/sessions/session-1/runtime-events"]);
    store.disconnect();
  });
});

/**
 * Relocation substitute, client half.
 *
 * The filter is host-agnostic by construction — it carries session ids only — so a session
 * moving hosts must not disturb the subscription, and its timeline must keep accumulating
 * across the move. Asserting it here covers the client leg of what
 * verify:session-relocation-two-daemon would prove, without needing two live daemons.
 */
test("a subscribed session changing hosts neither rearms the filter nor breaks its timeline", async () => {
  await withFakeStream(async (state) => {
    const store = new FleetStore();
    store.connect();
    await store.seedRuntimeEvents("session-1");
    store.flushResubscribe();
    FakeEventSource.instances[1].emitOpen();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const streamsBefore = FakeEventSource.instances.length;
    state.seedUrls.length = 0;
    store.applyDelta({
      kind: "runtime_event",
      event: runtimeEvent({ text: "before move" }),
      sequence: 10,
    });

    // The session relocates to another host.
    store.applyDelta({
      kind: "session_relocation",
      operation: { id: "op-1", sessionId: "session-1", phase: "completed" } as never,
    });

    // Events keep arriving for the same session id, now produced on the new host and
    // reaching this client through a different bridge.
    store.applyDelta({
      kind: "runtime_event",
      event: runtimeEvent({ text: "after move" }),
      sequence: 11,
    });
    store.flushResubscribe();

    // Host-agnostic filter: no new connection was opened and no backfill was re-issued.
    assert.equal(FakeEventSource.instances.length, streamsBefore);
    assert.deepEqual(state.seedUrls, []);
    // One continuous timeline across the move.
    const timeline = store.snapshot.runtimeEvents["session-1"];
    assert.equal(timeline.length, 2);
    const latest = timeline.at(-1);
    assert.equal(latest?.type, "message_chunk");
    assert.equal(latest?.type === "message_chunk" ? latest.text : undefined, "after move");
    store.disconnect();
  });
});

test("the pre-connect (empty) filter key covers nothing, so the first replay is full", async () => {
  // The store-side coverage check delegates to the shared parser, which FAILS OPEN
  // (an empty wire value means `all`). The empty `streamFilterKey` must NOT inherit
  // that: it is the pre-connect state, where no connection carries anything. Reading
  // it as `all` would mark a session dense before it was ever subscribed and seed the
  // next replay from a cursor that skips the whole transcript before it.
  await withFakeStream(async (state) => {
    const store = new FleetStore();

    // No connect(): streamFilterKey is still "".
    await store.seedRuntimeEvents("session-1");
    // Sparse fleet-status traffic lands in the buffer with a high sequence.
    store.applyDelta({
      kind: "runtime_event",
      sequence: 42,
      event: { ...runtimeEvent({ text: "" }), type: "tool_call" } as never,
    });
    state.seedUrls.length = 0;

    await store.seedRuntimeEvents("session-1");

    // Still sparse: no afterSequence, so the replay is full rather than cursor-based.
    assert.deepEqual(state.seedUrls, ["/api/sessions/session-1/runtime-events"]);
  });
});

test("a rearm while a swap is in flight preserves the backoff level instead of advancing it", async () => {
  // Nothing failed on this path — `resubscribe` merely found a candidate already in
  // flight and wants to try again. Routing it back through `scheduleResubscribe(failed)`
  // incremented the failure counter, inflating the delay one step per collision.
  await withFakeStream(async () => {
    const store = new FleetStore();
    store.connect();
    FakeEventSource.instances[0].emitOpen();

    await store.seedRuntimeEvents("session-1");
    store.flushResubscribe();
    // Candidate #1 is open-in-flight (never emitted open).
    assert.equal(FakeEventSource.instances.length, 2);

    // Growth arms the window again while that candidate is still pending.
    await store.seedRuntimeEvents("session-2");

    // Stand the client on an established backoff level. Reaching this state through
    // the public API alone is not possible today (growth resets the counter), but the
    // arithmetic on the in-flight path has to be right regardless.
    const internals = store as unknown as { resubscribeFailures: number };
    internals.resubscribeFailures = 3;

    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((handler: () => void, delay?: number) => {
      delays.push(delay ?? 0);
      return realSetTimeout(handler, 1_000_000);
    }) as typeof globalThis.setTimeout;
    try {
      store.flushResubscribe();
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }

    // No third connection: the in-flight candidate stands.
    assert.equal(FakeEventSource.instances.length, 2);
    // Counter untouched, so the delay is 2^3 windows — not 2^4.
    assert.equal(internals.resubscribeFailures, 3);
    assert.deepEqual(delays, [8_000]);
    store.disconnect();
  });
});
