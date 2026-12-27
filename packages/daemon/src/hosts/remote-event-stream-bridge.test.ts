import type { ServerResponse } from "node:http";
import { expect, test } from "bun:test";
import type { HostRecord, RuntimeEvent, RuntimeEventFilter, SseDelta } from "@agent-canvas/shared";
import {
  RUNTIME_EVENT_FILTER_ALL,
  RUNTIME_EVENT_FILTER_NONE,
  runtimeEventFilterForSessions,
} from "@agent-canvas/shared";
import type { TrustRecord } from "../auth/trust";
import { bridgeRemoteEventStream, handleRemoteSseFrame } from "./remote-event-stream-bridge";

const host: HostRecord = {
  id: "remote-1",
  name: "Remote",
  address: "http://remote.test",
  daemonVersion: "1.0.0",
  capabilities: [
    { id: "coding.runtime-events.v2", label: "Canonical events", available: true, values: ["2"] },
  ],
  lastSeen: "2026-07-13T00:00:00.000Z",
  status: "online",
};

const event: RuntimeEvent = {
  sessionId: "session-1",
  providerInstanceId: "claude-sdk",
  providerKind: "claude-code",
  timestamp: "2026-07-13T00:00:00.000Z",
  type: "message_chunk",
  role: "assistant",
  text: "remote output",
};

test("an older host is update-required without dialing a legacy runtime stream", async () => {
  const writes: string[] = [];
  let signed = false;
  const stop = bridgeRemoteEventStream(
    {
      writableEnded: false,
      write: (chunk: string) => {
        writes.push(chunk);
        return true;
      },
    } as unknown as ServerResponse,
    { ...host, capabilities: [] },
    {
      runtimeEventFilter: RUNTIME_EVENT_FILTER_ALL,
      getTrustRecord: () => undefined,
      persistHost: () => {
        throw new Error("Compatibility must not alter liveness");
      },
      signedRequestHeaders: () => {
        signed = true;
        return new Headers();
      },
    },
  );
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(signed).toBe(false);
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0]!.slice(6)).host.runtimeEventsCompatibility.state).toBe(
      "update_required",
    );
  } finally {
    stop();
  }
});

test("remote event bridge forwards sequenced runtime_event deltas", () => {
  const writes: string[] = [];
  const response = {
    writableEnded: false,
    write: (chunk: string) => writes.push(chunk),
  } as unknown as ServerResponse;
  const delta: SseDelta = { kind: "runtime_event", event, sequence: 7 };

  handleRemoteSseFrame({
    response,
    registeredHost: host,
    frame: `data: ${JSON.stringify(delta)}`,
    getTrustRecord: () => undefined,
  });

  expect(writes).toEqual([`data: ${JSON.stringify(delta)}\n\n`]);
});

test("remote event bridge forwards session deletion deltas", () => {
  const writes: string[] = [];
  const response = {
    writableEnded: false,
    write: (chunk: string) => writes.push(chunk),
  } as unknown as ServerResponse;
  const delta: SseDelta = { kind: "session_deleted", sessionId: "session-1" };

  handleRemoteSseFrame({
    response,
    registeredHost: host,
    frame: `data: ${JSON.stringify(delta)}`,
    getTrustRecord: () => undefined,
  });

  expect(writes).toEqual([`data: ${JSON.stringify(delta)}\n\n`]);
});

// P3b: the two tests above pass no `filter` at all and still expect every
// delta through — that is the back-compat contract, asserted by omission.

test("a sessions filter drops a bridged runtime_event for an unsubscribed session", () => {
  const writes: string[] = [];
  const response = {
    writableEnded: false,
    write: (chunk: string) => writes.push(chunk),
  } as unknown as ServerResponse;
  const delta: SseDelta = { kind: "runtime_event", event, sequence: 7 };

  handleRemoteSseFrame({
    response,
    registeredHost: host,
    frame: `data: ${JSON.stringify(delta)}`,
    getTrustRecord: () => undefined,
    filter: runtimeEventFilterForSessions(["session-2"]),
  });

  expect(writes).toEqual([]);
});

test("a sessions filter keeps a bridged runtime_event for a subscribed session", () => {
  const writes: string[] = [];
  const response = {
    writableEnded: false,
    write: (chunk: string) => writes.push(chunk),
  } as unknown as ServerResponse;
  const delta: SseDelta = { kind: "runtime_event", event, sequence: 7 };

  handleRemoteSseFrame({
    response,
    registeredHost: host,
    frame: `data: ${JSON.stringify(delta)}`,
    getTrustRecord: () => undefined,
    filter: runtimeEventFilterForSessions(["session-1", "session-9"]),
  });

  expect(writes).toEqual([`data: ${JSON.stringify(delta)}\n\n`]);
});

// The whole point of filtering the frame here rather than trusting the
// upstream query param: an older remote daemon does not know the param and
// keeps streaming everything.
test("a none filter still forwards non-runtime_event deltas from an older remote daemon", () => {
  const writes: string[] = [];
  const response = {
    writableEnded: false,
    write: (chunk: string) => writes.push(chunk),
  } as unknown as ServerResponse;
  const runtime: SseDelta = { kind: "runtime_event", event, sequence: 7 };
  const deletion: SseDelta = { kind: "session_deleted", sessionId: "session-1" };

  for (const delta of [runtime, deletion]) {
    handleRemoteSseFrame({
      response,
      registeredHost: host,
      frame: `data: ${JSON.stringify(delta)}`,
      getTrustRecord: () => undefined,
      filter: RUNTIME_EVENT_FILTER_NONE,
    });
  }

  expect(writes).toEqual([`data: ${JSON.stringify(deletion)}\n\n`]);
});

test("a bridged host_status carries the live registered freshness, not the captured one", () => {
  // The flap this fixes: `controllerReachableHost` overwrites the remote's
  // self-view with the controller's, `lastSeen` included, and the record this
  // bridge was opened with never advances. Thirty seconds into a downstream
  // connection every bridged frame re-asserted a `lastSeen` older than
  // HOST_OFFLINE_MS, so the browser read the host as offline — and every
  // session on it as DOWN — until the local heartbeat's own host_status
  // arrived moments later and put it back. Down and up, every heartbeat.
  const writes: string[] = [];
  const response = {
    writableEnded: false,
    write: (chunk: string) => writes.push(chunk),
  } as unknown as ServerResponse;
  const captured = pairedRemote(); // pairing.lastSeen = CONTACT
  const fresh: HostRecord = {
    ...captured,
    lastSeen: "2026-08-21T08:05:00.000Z",
    pairing: { ...captured.pairing!, lastSeen: "2026-08-21T08:05:00.000Z" },
  };
  const delta: SseDelta = {
    kind: "host_status",
    host: { ...captured, lastSeen: "2026-08-21T08:05:00.000Z" },
  };

  handleRemoteSseFrame({
    response,
    registeredHost: captured,
    currentHost: () => fresh,
    frame: `data: ${JSON.stringify(delta)}`,
    getTrustRecord: () => bridgeTrust,
  });

  expect(writes.length).toBe(1);
  const forwarded = JSON.parse(writes[0].slice("data: ".length)) as { host: HostRecord };
  expect(forwarded.host.lastSeen).toBe("2026-08-21T08:05:00.000Z");
  expect(forwarded.host.pairing?.lastSeen).toBe("2026-08-21T08:05:00.000Z");
});

test("a bridged host_status for a DEREGISTERED host is dropped, not forwarded from the snapshot", () => {
  // `currentHost` is the registration authority: supplied-and-empty means the
  // host was removed or unpaired. Falling back to the captured record here
  // would tell the client a host it just dropped is alive and paired, and it
  // would re-upsert the row on the next delta.
  const writes: string[] = [];
  const response = {
    writableEnded: false,
    write: (chunk: string) => writes.push(chunk),
  } as unknown as ServerResponse;
  const captured = pairedRemote();
  const delta: SseDelta = { kind: "host_status", host: captured };

  const outcome = handleRemoteSseFrame({
    response,
    registeredHost: captured,
    currentHost: () => undefined,
    frame: `data: ${JSON.stringify(delta)}`,
    getTrustRecord: () => bridgeTrust,
  });

  expect(writes, "nothing about a removed host reaches the client").toEqual([]);
  expect(outcome, "and the caller is told to end the bridge").toBe("unregistered");
});

test("a caller with no registry to consult still gets the captured record", () => {
  // Omitting `currentHost` is not "the host is gone" — it is "there is nothing
  // to ask", the shape every caller had before the callback existed.
  const writes: string[] = [];
  const response = {
    writableEnded: false,
    write: (chunk: string) => writes.push(chunk),
  } as unknown as ServerResponse;
  const captured = pairedRemote();
  const delta: SseDelta = { kind: "host_status", host: { ...captured, address: "http://direct" } };

  handleRemoteSseFrame({
    response,
    registeredHost: captured,
    frame: `data: ${JSON.stringify(delta)}`,
    getTrustRecord: () => bridgeTrust,
  });

  const forwarded = JSON.parse(writes[0].slice("data: ".length)) as { host: HostRecord };
  expect(forwarded.host.address, "the controller's address still wins").toBe(host.address);
  expect(forwarded.host.pairing?.lastSeen).toBe(CONTACT);
});

test("an unfiltered bridge requests only the peer local stream to prevent recursive fleet fan-out", () => {
  expect(bridgeUpstreamUrl(RUNTIME_EVENT_FILTER_ALL)).toBe(
    "http://remote.test/api/events/stream?scope=local",
  );
});

test("a filtered bridge forwards the subscription upstream so the remote daemon can filter too", () => {
  expect(bridgeUpstreamUrl(runtimeEventFilterForSessions(["session-1", "session-2"]))).toBe(
    "http://remote.test/api/events/stream?runtime_events=session-1%2Csession-2&scope=local",
  );
  expect(bridgeUpstreamUrl(RUNTIME_EVENT_FILTER_NONE)).toBe(
    "http://remote.test/api/events/stream?runtime_events=none&scope=local",
  );
});

/** Capture the URL `bridgeRemoteEventStream` requests for a given filter. */
function bridgeUpstreamUrl(filter: RuntimeEventFilter): string {
  const realFetch = globalThis.fetch;
  let requested = "";
  globalThis.fetch = ((input: string) => {
    requested = String(input);
    return Promise.resolve({
      ok: false,
      status: 503,
      statusText: "Service Unavailable",
      body: null,
    } as unknown as Response);
  }) as typeof globalThis.fetch;
  try {
    const abort = bridgeRemoteEventStream(
      { writableEnded: false, write: () => true } as unknown as ServerResponse,
      host,
      {
        getTrustRecord: () => undefined,
        persistHost: () => {},
        runtimeEventFilter: filter,
        signedRequestHeaders: () => new Headers(),
      },
    );
    abort();
    return requested;
  } finally {
    globalThis.fetch = realFetch;
  }
}

/**
 * Drive the bridge to its failure path and return what it persisted.
 *
 * A dropped upstream stream is the twitchiest liveness signal in the fleet, so
 * what it writes about the host matters as much as the forwarding above.
 */
async function persistedAfterUpstreamFailure(options: {
  hostRecord: HostRecord;
  now: string;
  trust?: TrustRecord;
}): Promise<HostRecord | undefined> {
  const realFetch = globalThis.fetch;
  let persisted: HostRecord | undefined;
  // The bridge retries now, so the double must keep rejecting for as long as it
  // is installed, and the bridge must be torn down before `fetch` is restored.
  globalThis.fetch = (() =>
    Promise.reject(new Error("connection reset"))) as unknown as typeof globalThis.fetch;
  const stop = bridgeRemoteEventStream(
    { writableEnded: false, write: () => true } as unknown as ServerResponse,
    options.hostRecord,
    {
      getTrustRecord: () => options.trust,
      persistHost: (h) => {
        persisted = h;
      },
      runtimeEventFilter: RUNTIME_EVENT_FILTER_ALL,
      now: () => options.now,
      signedRequestHeaders: () => new Headers(),
      // Never fires, so the assertion observes exactly the first failure.
      schedule: () => () => undefined,
    },
  );
  try {
    // Let the bridge's async IIFE reach its catch block.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return persisted;
  } finally {
    stop();
    globalThis.fetch = realFetch;
  }
}

const CONTACT = "2026-08-21T08:00:00.000Z";

function pairedRemote(): HostRecord {
  return {
    ...host,
    lastSeen: CONTACT,
    pairing: { state: "paired", lastSeen: CONTACT, address: host.address },
  };
}

const bridgeTrust: TrustRecord = {
  hostId: host.id,
  updatedAt: CONTACT,
  publicKey: "trust-key",
  pairedAt: "2026-08-01T00:00:00.000Z",
  approvedRoots: ["/trust/root"],
  allowedRuntimeAdapters: ["claude-code"],
  terminalPermission: true,
  readOnly: false,
  allowedSourceSensitivities: ["public", "internal"],
};

test("a dropped upstream stream does not demote a host that was just seen", async () => {
  const persisted = await persistedAfterUpstreamFailure({
    hostRecord: pairedRemote(),
    now: "2026-08-21T08:00:10.000Z", // +10s, inside HOST_OFFLINE_MS
    trust: bridgeTrust,
  });

  expect(persisted?.status).toBe("online");
  expect(persisted?.pairing?.state).toBe("paired");
  expect(persisted?.pairing?.lastSeen).toBe(CONTACT);
});

test("a dropped upstream stream keeps trust metadata on the host record", async () => {
  // The hand-rolled pairing object this path used to write kept only
  // state/lastSeen/address, silently dropping the fields `pairedRemoteHosts`
  // reads to decide whether an errored host is still worth retrying.
  for (const now of ["2026-08-21T08:00:10.000Z", "2026-08-21T08:00:31.000Z"]) {
    const persisted = await persistedAfterUpstreamFailure({
      hostRecord: pairedRemote(),
      now,
      trust: bridgeTrust,
    });

    expect(persisted?.pairing).toMatchObject({
      publicKey: "trust-key",
      pairedAt: "2026-08-01T00:00:00.000Z",
      approvedRoots: ["/trust/root"],
      allowedRuntimeAdapters: ["claude-code"],
      terminalPermission: true,
      readOnly: false,
    });
  }
});

test("a host genuinely out of contact still goes offline when the stream drops", async () => {
  const persisted = await persistedAfterUpstreamFailure({
    hostRecord: pairedRemote(),
    now: "2026-08-21T08:00:31.000Z", // +31s, outside HOST_OFFLINE_MS
    trust: bridgeTrust,
  });

  expect(persisted?.status).toBe("offline");
  expect(persisted?.pairing?.state).toBe("error");
});

/**
 * A controllable upstream: the test decides when frames arrive, when the body
 * ends, and when the stall timer fires.
 *
 * The bridge used to be a one-shot — one fetch, one read loop, and on any
 * failure nothing ever reopened it. That was invisible from the browser,
 * because the LOCAL heartbeat keeps emitting `host_status` for the same host on
 * the local bus, so the downstream stream looks healthy while this host's
 * session deltas are gone for the life of the tab.
 */
function controllableUpstream() {
  const opens: number[] = [];
  let push: ((chunk: string) => void) | undefined;
  let finish: (() => void) | undefined;
  const timers: { fn: () => void; delayMs: number; cancelled: boolean }[] = [];

  /** Set to make every subsequent dial fail, the way a powered-off host does. */
  let refuse = false;

  const fetchDouble = (() => {
    opens.push(Date.now());
    if (refuse) return Promise.reject(new Error("connection refused"));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (chunk) => controller.enqueue(new TextEncoder().encode(chunk));
        finish = () => controller.close();
      },
    });
    return Promise.resolve({ ok: true, body } as unknown as Response);
  }) as unknown as typeof globalThis.fetch;

  return {
    fetchDouble,
    openCount: () => opens.length,
    refuse: (value: boolean) => {
      refuse = value;
    },
    push: (chunk: string) => push?.(chunk),
    finish: () => finish?.(),
    // Timer seam shared by the stall watchdog and the reopen backoff.
    schedule: (fn: () => void, delayMs: number) => {
      const entry = { fn, delayMs, cancelled: false };
      timers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    /** Fire the newest live timer — the stall timer while reading, the backoff between. */
    fireNewest: () => {
      for (let index = timers.length - 1; index >= 0; index -= 1) {
        if (!timers[index].cancelled) {
          timers[index].cancelled = true;
          timers[index].fn();
          return true;
        }
      }
      return false;
    },
  };
}

async function settle(times = 6) {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function runBridge(upstream: ReturnType<typeof controllableUpstream>) {
  const writes: string[] = [];
  const persists: HostRecord[] = [];
  const stop = bridgeRemoteEventStream(
    {
      writableEnded: false,
      write: (chunk: string) => {
        writes.push(chunk);
        return true;
      },
    } as unknown as ServerResponse,
    pairedRemote(),
    {
      getTrustRecord: () => bridgeTrust,
      persistHost: (h) => persists.push(h),
      runtimeEventFilter: RUNTIME_EVENT_FILTER_ALL,
      now: () => "2026-08-21T08:00:10.000Z",
      signedRequestHeaders: () => new Headers(),
      stallMs: 1_000,
      schedule: upstream.schedule,
    },
  );
  return { writes, persists, stop };
}

test("a silent upstream is treated as dead and the bridge reopens", async () => {
  const realFetch = globalThis.fetch;
  const upstream = controllableUpstream();
  globalThis.fetch = upstream.fetchDouble;
  const bridge = runBridge(upstream);
  try {
    await settle();
    expect(upstream.openCount()).toBe(1);

    // Nothing arrives; the stall timer fires. Without it the bridge parks on
    // reader.read() forever against a silently dead upstream.
    upstream.fireNewest();
    await settle();
    expect(bridge.persists.length, "the failure is reported once").toBe(1);

    // Then the reopen backoff.
    upstream.fireNewest();
    await settle();
    expect(upstream.openCount(), "the bridge must reopen itself").toBe(2);
  } finally {
    bridge.stop();
    globalThis.fetch = realFetch;
  }
});

test("a reopened bridge tells the client its deltas had a gap", async () => {
  const realFetch = globalThis.fetch;
  const upstream = controllableUpstream();
  globalThis.fetch = upstream.fetchDouble;
  const bridge = runBridge(upstream);
  try {
    await settle();
    upstream.fireNewest(); // stall
    await settle();
    upstream.fireNewest(); // backoff
    await settle();

    // The downstream connection never dropped, so nothing else can tell the
    // client that this host's deltas were missing.
    const resync = bridge.writes.find((write) => write.includes('"resync"'));
    expect(resync, "a reopen must announce itself").toBeTruthy();
    expect(resync).toMatch(/"hostId":"remote-1"/);
  } finally {
    bridge.stop();
    globalThis.fetch = realFetch;
  }
});

test("a delivering upstream is never cancelled as stalled", async () => {
  const realFetch = globalThis.fetch;
  const upstream = controllableUpstream();
  globalThis.fetch = upstream.fetchDouble;
  const bridge = runBridge(upstream);
  try {
    await settle();
    for (let beat = 0; beat < 3; beat += 1) {
      upstream.push(`data: ${JSON.stringify({ kind: "session_deleted", sessionId: "s1" })}\n\n`);
      await settle();
    }

    expect(upstream.openCount(), "a healthy upstream is not reopened").toBe(1);
    expect(bridge.persists.length, "and is never reported as failed").toBe(0);
    expect(
      bridge.writes.filter((write) => write.includes("session_deleted")).length,
      "every frame is forwarded",
    ).toBe(3);
  } finally {
    bridge.stop();
    globalThis.fetch = realFetch;
  }
});

test("tearing down the bridge stops the reopen loop", async () => {
  const realFetch = globalThis.fetch;
  const upstream = controllableUpstream();
  globalThis.fetch = upstream.fetchDouble;
  const bridge = runBridge(upstream);
  try {
    await settle();
    expect(upstream.openCount()).toBe(1);

    bridge.stop();
    upstream.fireNewest();
    await settle();
    upstream.fireNewest();
    await settle();

    expect(upstream.openCount(), "an aborted bridge must not reconnect").toBe(1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the bridge signs its upstream request", async () => {
  // A remote daemon rejects an unsigned non-loopback request with 401, so an
  // unsigned bridge never connects at all — it fails forever, silently, while
  // the local heartbeat keeps reporting the host healthy.
  const realFetch = globalThis.fetch;
  const seen: { url: string; headers: unknown }[] = [];
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    seen.push({ url: String(url), headers: init?.headers });
    return Promise.reject(new Error("stop here"));
  }) as unknown as typeof globalThis.fetch;
  const stop = bridgeRemoteEventStream(
    { writableEnded: false, write: () => true } as unknown as ServerResponse,
    pairedRemote(),
    {
      getTrustRecord: () => bridgeTrust,
      persistHost: () => undefined,
      runtimeEventFilter: RUNTIME_EVENT_FILTER_ALL,
      signedRequestHeaders: (target) =>
        new Headers({ "x-agent-canvas-host-id": `signed:${target}` }),
      schedule: () => () => undefined,
    },
  );
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen.length).toBe(1);
    const headers = seen[0].headers as Headers;
    expect(headers.get("x-agent-canvas-host-id")).toBe(`signed:${seen[0].url}`);
  } finally {
    stop();
    globalThis.fetch = realFetch;
  }
});

test("a removed host is never written back by a failing bridge", async () => {
  // `persistHost` is an upsert, so persisting the captured snapshot here
  // RESURRECTS the row the user deleted — with its pairing metadata intact, so
  // the heartbeat picks it straight back up and retries it forever.
  const realFetch = globalThis.fetch;
  const persisted: HostRecord[] = [];
  let fetches = 0;
  let closed = 0;
  globalThis.fetch = (() => {
    fetches += 1;
    return Promise.reject(new Error("connection reset"));
  }) as unknown as typeof globalThis.fetch;

  const stop = bridgeRemoteEventStream(
    { writableEnded: false, write: () => true } as unknown as ServerResponse,
    pairedRemote(),
    {
      getTrustRecord: () => bridgeTrust,
      persistHost: (h) => persisted.push(h),
      runtimeEventFilter: RUNTIME_EVENT_FILTER_ALL,
      signedRequestHeaders: () => new Headers(),
      now: () => "2026-08-21T08:00:10.000Z",
      currentHost: () => undefined,
      onClosed: () => {
        closed += 1;
      },
      schedule: () => () => undefined,
    },
  );
  try {
    await settle();
    expect(persisted, "a removed host must never be persisted").toEqual([]);
    expect(fetches, "and must not even be dialed").toBe(0);
    expect(closed, "the owner is told the bridge ended itself").toBe(1);
  } finally {
    stop();
    globalThis.fetch = realFetch;
  }
});

test("a reopened bridge dials the host's CURRENT address", async () => {
  // `updateHost` and a tailscale re-IP both move the address. A bridge that
  // kept dialing the one it captured would retry a dead endpoint for the whole
  // life of the downstream connection, with nothing to say so.
  const realFetch = globalThis.fetch;
  const dialed: string[] = [];
  globalThis.fetch = ((url: string) => {
    dialed.push(String(url));
    return Promise.reject(new Error("connection reset"));
  }) as unknown as typeof globalThis.fetch;
  const moved: HostRecord = { ...pairedRemote(), address: "http://moved.test" };
  const timers: (() => void)[] = [];

  const stop = bridgeRemoteEventStream(
    { writableEnded: false, write: () => true } as unknown as ServerResponse,
    pairedRemote(), // captured at http://remote.test
    {
      getTrustRecord: () => bridgeTrust,
      persistHost: () => undefined,
      runtimeEventFilter: RUNTIME_EVENT_FILTER_ALL,
      signedRequestHeaders: () => new Headers(),
      now: () => "2026-08-21T08:00:10.000Z",
      currentHost: () => moved,
      schedule: (fn) => {
        timers.push(fn);
        return () => undefined;
      },
    },
  );
  try {
    await settle();
    timers.shift()?.(); // the reopen backoff
    await settle();
    expect(dialed.length).toBeGreaterThan(1);
    expect(dialed.every((url) => url.startsWith("http://moved.test"))).toBe(true);
  } finally {
    stop();
    globalThis.fetch = realFetch;
  }
});

test("onClosed fires exactly once when the bridge is torn down", async () => {
  const realFetch = globalThis.fetch;
  let closed = 0;
  globalThis.fetch = (() =>
    Promise.reject(new Error("connection reset"))) as unknown as typeof globalThis.fetch;
  const stop = bridgeRemoteEventStream(
    { writableEnded: false, write: () => true } as unknown as ServerResponse,
    pairedRemote(),
    {
      getTrustRecord: () => bridgeTrust,
      persistHost: () => undefined,
      runtimeEventFilter: RUNTIME_EVENT_FILTER_ALL,
      signedRequestHeaders: () => new Headers(),
      now: () => "2026-08-21T08:00:10.000Z",
      currentHost: () => pairedRemote(),
      onClosed: () => {
        closed += 1;
      },
      schedule: () => () => undefined,
    },
  );
  await settle();
  stop();
  await settle();
  globalThis.fetch = realFetch;
  expect(closed).toBe(1);
});

test("a failure is graded against the current host record, not the captured one", async () => {
  // The bridge outlives the record it was opened with by the whole life of a
  // downstream connection. Grading against that frozen copy compares "now" to a
  // pairing.lastSeen that stopped advancing when the bridge opened, so a healthy
  // host eventually reads as out of contact purely because the copy is old.
  const realFetch = globalThis.fetch;
  const persisted: HostRecord[] = [];
  globalThis.fetch = (() => Promise.reject(new Error("401"))) as unknown as typeof globalThis.fetch;

  const stale = pairedRemote(); // pairing.lastSeen = CONTACT
  const fresh: HostRecord = {
    ...stale,
    lastSeen: "2026-08-21T08:05:00.000Z",
    pairing: { ...stale.pairing!, lastSeen: "2026-08-21T08:05:00.000Z" },
  };

  const stop = bridgeRemoteEventStream(
    { writableEnded: false, write: () => true } as unknown as ServerResponse,
    stale,
    {
      getTrustRecord: () => bridgeTrust,
      persistHost: (h) => persisted.push(h),
      runtimeEventFilter: RUNTIME_EVENT_FILTER_ALL,
      signedRequestHeaders: () => new Headers(),
      // Five minutes past the captured record, ten seconds past the live one.
      now: () => "2026-08-21T08:05:10.000Z",
      currentHost: () => fresh,
      schedule: () => () => undefined,
    },
  );
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(persisted.length).toBe(1);
    expect(persisted[0].status).toBe("online");
    expect(persisted[0].pairing?.state).toBe("paired");
  } finally {
    stop();
    globalThis.fetch = realFetch;
  }
});

// The announcement used to precede the retry, so it fired on every backoff
// whether or not anything reconnected. One powered-off host then drove a
// `resync` downstream every thirty seconds for as long as the tab stayed open,
// and the control store turns each one into a whole-snapshot reload.
test("a bridge that cannot reconnect stays quiet instead of announcing reopens", async () => {
  const realFetch = globalThis.fetch;
  const upstream = controllableUpstream();
  globalThis.fetch = upstream.fetchDouble;
  const bridge = runBridge(upstream);
  try {
    await settle();
    upstream.refuse(true);

    // Four failed dials: the first ends the live read, three more are retries.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      upstream.fireNewest();
      await settle();
    }

    expect(upstream.openCount()).toBeGreaterThan(1);
    expect(
      bridge.writes.filter((write) => write.includes('"resync"')),
      "a host that never came back has nothing to resynchronise to",
    ).toEqual([]);
  } finally {
    bridge.stop();
    globalThis.fetch = realFetch;
  }
});
