import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, test } from "bun:test";
import type { HostRecord, RuntimeEvent, RuntimeEventFilter, SseDelta } from "@agent-canvas/shared";
import { runtimeEventFilterForSessions } from "@agent-canvas/shared";
import { isFleetRemoteHost } from "../hosts/fleet-access";
import { handleRemoteSseFrame } from "../hosts/remote-event-stream-bridge";
import { handleEventsHttpRoute } from "./http-routes";

type Actions = Parameters<typeof handleEventsHttpRoute>[0]["actions"];

const pairedHost: HostRecord = {
  id: "remote-1",
  name: "Remote",
  address: "http://remote.test",
  daemonVersion: "1.0.0",
  capabilities: [],
  lastSeen: "2026-07-13T00:00:00.000Z",
  status: "online",
  // A real paired remote always carries trust evidence: `normalizeStoredHostTrust`
  // downgrades one without it to `unpaired`, so `listHosts` can never produce the
  // bare shape.
  pairing: {
    state: "paired",
    lastSeen: "2026-07-13T00:00:00.000Z",
    address: "http://remote.test",
    publicKey: "pk",
  },
};

function runtimeEvent(sessionId: string): RuntimeEvent {
  return {
    sessionId,
    providerInstanceId: "claude-sdk",
    providerKind: "claude-code",
    timestamp: "2026-07-13T00:00:00.000Z",
    type: "message_chunk",
    role: "assistant",
    text: `output for ${sessionId}`,
  };
}

const eventOne: SseDelta = { kind: "runtime_event", event: runtimeEvent("session-1"), sequence: 1 };
const eventTwo: SseDelta = { kind: "runtime_event", event: runtimeEvent("session-2"), sequence: 2 };
const deletion: SseDelta = { kind: "session_deleted", sessionId: "session-3" };

/**
 * Open a stream connection at `path` and emit the three deltas above on the bus.
 *
 * `hosts` is the registry as it stands at connect time. Membership itself is
 * decided by the REAL predicate (`isFleetRemoteHost`), not a stub, so these
 * tests cannot pass while the daemon and the events stream disagree about who
 * is in the fleet.
 */
async function openStream(
  path: string,
  hosts: HostRecord[] = [pairedHost],
  closeSynchronously: string[] = [],
  headers: Record<string, string> = {},
) {
  const writes: string[] = [];
  const request = new EventEmitter() as unknown as IncomingMessage;
  (request as { method?: string }).method = "GET";
  request.headers = headers;
  const response = Object.assign(new EventEmitter(), {
    writableEnded: false,
    writeHead: () => response,
    write: (chunk: string) => writes.push(chunk),
  }) as unknown as ServerResponse;
  const eventBus = new EventEmitter();
  const bridged: { host: HostRecord; filter: RuntimeEventFilter }[] = [];
  const closed: string[] = [];
  /** Lets a test make a bridge end ITSELF, the way a deregistered host does. */
  const selfClose = new Map<string, () => void>();
  /** Host ids whose bridge reports itself closed synchronously, before it returns. */
  const closeImmediately = new Set<string>(closeSynchronously);
  const actions = {
    eventBus,
    now: () => "2026-07-13T00:00:00.000Z",
    localHostId: "local-1",
    listHosts: () => hosts,
    bridgeRemoteEventStream: (
      _response: ServerResponse,
      host: HostRecord,
      filter: RuntimeEventFilter,
      onClosed?: () => void,
    ) => {
      bridged.push({ host, filter });
      if (onClosed) selfClose.set(host.id, onClosed);
      // The real bridge's read loop is guarded by `alive()`, so on an
      // already-ended response its whole body runs to the `finally` that fires
      // `onClosed` WITHOUT awaiting — inside this call, before the caller has
      // recorded the entry.
      if (closeImmediately.has(host.id)) onClosed?.();
      return () => closed.push(host.id);
    },
    isFleetRemoteHost: (host: HostRecord) =>
      isFleetRemoteHost(host, {
        localHostId: "local-1",
        trust: () => undefined,
        includeErrored: true,
      }),
  } as unknown as Actions;

  const handled = await handleEventsHttpRoute({
    request,
    response,
    url: new URL(`http://127.0.0.1${path}`),
    actions,
  });
  for (const delta of [eventOne, eventTwo, deletion]) eventBus.emit("delta", delta);
  return {
    handled,
    writes,
    eventBus,
    bridged,
    closed,
    selfClose,
    closeImmediately,
    request,
    response,
  };
}

const erroredHost: HostRecord = {
  ...pairedHost,
  id: "remote-2",
  status: "offline",
  pairing: {
    state: "error",
    lastSeen: "2026-07-13T00:00:00.000Z",
    address: "http://remote.test",
    pairedAt: "2026-07-01T00:00:00.000Z",
  },
};

const unpairedHost: HostRecord = {
  ...pairedHost,
  id: "remote-3",
  pairing: {
    state: "unpaired",
    lastSeen: "2026-07-13T00:00:00.000Z",
    address: "http://remote.test",
  },
};

function hostStatus(host: HostRecord): SseDelta {
  return { kind: "host_status", host };
}

function sse(delta: SseDelta) {
  return `data: ${JSON.stringify(delta)}\n\n`;
}

const hello = `data: ${JSON.stringify({ kind: "hello", timestamp: "2026-07-13T00:00:00.000Z" })}\n\n`;

// Back-compat is the contract: a client that knows nothing about the filter
// must receive exactly the bytes it received before the filter existed.
test("a stream opened without the filter param is byte-identical to the pre-filter stream", async () => {
  const stream = await openStream("/api/events/stream");
  expect(stream.handled).toBe(true);
  expect(stream.writes).toEqual([hello, sse(eventOne), sse(eventTwo), sse(deletion)]);
  expect(stream.bridged.map((entry) => entry.filter)).toEqual([{ mode: "all" }]);
});

test("a session-filtered stream drops runtime events for unsubscribed sessions", async () => {
  const stream = await openStream("/api/events/stream?runtime_events=session-1");
  expect(stream.writes).toEqual([hello, sse(eventOne), sse(deletion)]);
});

test("a none-filtered stream drops every runtime event but keeps control deltas", async () => {
  const stream = await openStream("/api/events/stream?runtime_events=none");
  expect(stream.writes).toEqual([hello, sse(deletion)]);
});

test("an unparseable filter value fails open to the full stream", async () => {
  const stream = await openStream("/api/events/stream?runtime_events=%20%20");
  expect(stream.writes).toEqual([hello, sse(eventOne), sse(eventTwo), sse(deletion)]);
});

test("the connection's filter is threaded into every remote host bridge", async () => {
  const stream = await openStream("/api/events/stream?runtime_events=session-1,session-2");
  expect(stream.bridged).toHaveLength(1);
  expect(stream.bridged[0]?.host.id).toBe("remote-1");
  expect(stream.bridged[0]?.filter).toEqual({
    mode: "sessions",
    sessionIds: new Set(["session-1", "session-2"]),
  });
});

// The gap these cover: the bridge set used to be computed once, at connect
// time, and never revisited. A host that was errored right then got no bridge
// for the life of the tab — and nothing said so, because the LOCAL heartbeat
// keeps emitting host_status for it on the same stream, so the client sees a
// healthy fleet with one host's session deltas silently missing.
test("a host that is errored but still trusted is bridged at connect", async () => {
  const stream = await openStream("/api/events/stream", [pairedHost, erroredHost]);
  expect(stream.bridged.map((entry) => entry.host.id)).toEqual(["remote-1", "remote-2"]);
});

test("an unpaired host is never bridged", async () => {
  const stream = await openStream("/api/events/stream", [unpairedHost]);
  expect(stream.bridged).toEqual([]);
});

test("a host that pairs after the connection opened is bridged without a reload", async () => {
  const stream = await openStream("/api/events/stream", [pairedHost]);
  expect(stream.bridged).toHaveLength(1);

  stream.eventBus.emit("delta", hostStatus({ ...pairedHost, id: "remote-9" }));
  expect(stream.bridged.map((entry) => entry.host.id)).toEqual(["remote-1", "remote-9"]);
});

test("repeated host_status heartbeats do not open a second bridge", async () => {
  const stream = await openStream("/api/events/stream", [pairedHost]);
  for (let beat = 0; beat < 3; beat += 1) stream.eventBus.emit("delta", hostStatus(pairedHost));
  expect(stream.bridged).toHaveLength(1);
});

test("a host that unpairs mid-connection is torn down, and re-pairing re-bridges it", async () => {
  // Otherwise the bridge keeps 401-ing against a host that revoked us, for as
  // long as the tab stays open.
  const stream = await openStream("/api/events/stream", [pairedHost]);
  stream.eventBus.emit("delta", hostStatus({ ...pairedHost, pairing: unpairedHost.pairing }));
  expect(stream.closed).toEqual(["remote-1"]);

  stream.eventBus.emit("delta", hostStatus(pairedHost));
  expect(stream.bridged.map((entry) => entry.host.id)).toEqual(["remote-1", "remote-1"]);
});

test("a bridge that ends itself leaves the set, so the same host can re-bridge", async () => {
  // A bridge terminates when its host leaves the registry. A stale map entry
  // would then block that id from ever bridging again on this connection.
  const stream = await openStream("/api/events/stream", [pairedHost]);
  stream.selfClose.get("remote-1")?.();

  stream.eventBus.emit("delta", hostStatus(pairedHost));
  expect(stream.bridged).toHaveLength(2);
});

test("the local host's own heartbeat never opens a bridge to itself", async () => {
  const stream = await openStream("/api/events/stream", []);
  stream.eventBus.emit("delta", hostStatus({ ...pairedHost, id: "local-1" }));
  expect(stream.bridged).toEqual([]);
});

test("a filtered stream still reconciles bridges the filter would drop", async () => {
  // Membership is not a runtime-event concern: a `none` subscription must not
  // blind this connection to who joined the fleet.
  const stream = await openStream("/api/events/stream?runtime_events=none", [pairedHost]);
  stream.eventBus.emit("delta", hostStatus({ ...pairedHost, id: "remote-9" }));
  expect(stream.bridged.map((entry) => entry.host.id)).toEqual(["remote-1", "remote-9"]);
});

test("closing the response tears down bridges opened AFTER the connection, not just the initial set", async () => {
  const stream = await openStream("/api/events/stream", [pairedHost]);
  stream.eventBus.emit("delta", hostStatus({ ...pairedHost, id: "remote-9" }));
  stream.response.emit("close");
  expect(stream.closed).toEqual(["remote-1", "remote-9"]);
});

test("closing the response detaches the filtering listener from the bus", async () => {
  const stream = await openStream("/api/events/stream?runtime_events=session-1");
  const before = stream.writes.length;
  stream.response.emit("close");
  stream.eventBus.emit("delta", eventOne);
  expect(stream.writes).toHaveLength(before);
});

/**
 * Relocation substitute.
 *
 * `verify:session-relocation-two-daemon` is the only thing that exercises a real session
 * moving hosts, and it needs the Codex CLI. The invariant it would prove is compositional
 * and testable here: the filter is keyed by sessionId, never by host, and the SAME filter
 * object is handed to the local bus listener and to every bridge. So a session changing
 * hosts changes which PATH its deltas arrive on, never whether the predicate matches.
 *
 * This asserts that origin-independence directly: the same subscribed session is delivered
 * whether its events come off the local bus or off a bridged frame attributed to either
 * host, and an unsubscribed session is dropped on every one of those origins.
 */
test("a filtered stream delivers a subscribed session's events from any origin", () => {
  const writes: string[] = [];
  const response = {
    on: () => response,
    off: () => response,
    writableEnded: false,
    write: (chunk: string) => writes.push(chunk),
  } as unknown as ServerResponse;
  const filter = runtimeEventFilterForSessions(["session-1"]);
  const frameFor = (delta: SseDelta) => `data: ${JSON.stringify(delta)}`;

  // Host A carries the session, then it relocates and host B carries it.
  const hostA: HostRecord = { ...pairedHost, id: "remote-a", name: "A" };
  const hostB: HostRecord = { ...pairedHost, id: "remote-b", name: "B" };

  for (const host of [hostA, hostB]) {
    handleRemoteSseFrame({
      response,
      registeredHost: host,
      frame: frameFor(eventOne),
      getTrustRecord: () => undefined,
      filter,
    });
    // Same origin, unsubscribed session: must be dropped regardless of which host it is on.
    handleRemoteSseFrame({
      response,
      registeredHost: host,
      frame: frameFor(eventTwo),
      getTrustRecord: () => undefined,
      filter,
    });
  }

  // session-1 arrives twice (once per host); session-2 never arrives.
  expect(writes).toEqual([sse(eventOne), sse(eventOne)]);
});

test("a bridged frame for an unsubscribed session is dropped even if the remote ignored the param", () => {
  // The upstream query param is an optimisation. This local check is the guarantee: an older
  // remote daemon that does not understand ?runtime_events keeps streaming everything, and the
  // bridge must not pass that through to a filtered downstream client.
  const writes: string[] = [];
  const response = {
    on: () => response,
    off: () => response,
    writableEnded: false,
    write: (chunk: string) => writes.push(chunk),
  } as unknown as ServerResponse;
  handleRemoteSseFrame({
    response,
    registeredHost: pairedHost,
    frame: `data: ${JSON.stringify(eventTwo)}`,
    getTrustRecord: () => undefined,
    filter: runtimeEventFilterForSessions(["session-1"]),
  });
  expect(writes).toEqual([]);
});

// A bridge whose read loop never runs — the response had already ended — reaches
// its `finally` synchronously, so `onClosed` fires before the caller has
// recorded the entry. Deleting an entry that does not exist yet and then writing
// it left a dead one behind, and `bridges.has` refused that host a bridge for
// the rest of the connection.
test("a bridge that closes before it returns does not leave a dead entry behind", async () => {
  const stream = await openStream("/api/events/stream", [], ["remote-1"]);

  stream.eventBus.emit("delta", hostStatus(pairedHost));
  expect(stream.bridged.map((entry) => entry.host.id)).toEqual(["remote-1"]);

  // The slot must be free again, so the next heartbeat can re-bridge it.
  stream.eventBus.emit("delta", hostStatus(pairedHost));
  expect(stream.bridged.map((entry) => entry.host.id)).toEqual(["remote-1", "remote-1"]);
});

// `closeBridge` aborts and returns before the loop it aborted runs its
// `finally`, so the OLD bridge's callback arrives after the replacement is in
// the map. Deleting by id there orphaned the replacement: teardown could no
// longer reach it, and the next heartbeat stacked a third bridge on top.
test("a superseded bridge's late close does not evict its replacement", async () => {
  const stream = await openStream("/api/events/stream");
  const staleClose = stream.selfClose.get("remote-1");

  stream.eventBus.emit("delta", hostStatus({ ...pairedHost, pairing: unpairedHost.pairing }));
  stream.eventBus.emit("delta", hostStatus(pairedHost));
  expect(stream.bridged).toHaveLength(2);

  // The first bridge's loop finally unwinds, long after it was replaced.
  staleClose?.();

  // The replacement is still tracked, so it is torn down with the connection
  // and no heartbeat can stack another on top of it.
  stream.eventBus.emit("delta", hostStatus(pairedHost));
  expect(stream.bridged).toHaveLength(2);
  stream.response.emit("close");
  expect(stream.closed).toEqual(["remote-1", "remote-1"]);
});

// `emitHostStatus` publishes the record it was handed, un-normalized, and
// `hostAfterFailedHeartbeat` re-emits a still-`paired` record whose `publicKey`
// is undefined. `listHosts` would have downgraded that to `unpaired`, so
// trusting the state word alone bridged, on the delta path only, a host every
// signed request will 401 on.
test("a paired record with no trust evidence is not bridged off the event bus", async () => {
  const stream = await openStream("/api/events/stream", []);

  stream.eventBus.emit(
    "delta",
    hostStatus({
      ...pairedHost,
      pairing: {
        state: "paired",
        lastSeen: "2026-07-13T00:00:00.000Z",
        address: "http://remote.test",
      },
    }),
  );

  expect(stream.bridged).toEqual([]);
});

test("local-scope and signed peer SSE never recursively bridge, including later membership deltas", async () => {
  for (const [path, headers] of [
    ["/api/events/stream?scope=local", {}],
    ["/api/events/stream", { "x-agent-canvas-host-id": "paired-controller" }],
    [
      "/api/events/stream?scope=fleet&runtime_events=session-1",
      { "x-agent-canvas-host-id": "paired-controller" },
    ],
  ] as const) {
    const stream = await openStream(path, [pairedHost], [], headers);
    expect(stream.bridged).toEqual([]);
    expect(stream.writes).toContain(sse(eventOne));
    stream.eventBus.emit("delta", hostStatus(erroredHost));
    expect(stream.bridged).toEqual([]);
    stream.response.emit("close");
    expect(stream.eventBus.listenerCount("delta")).toBe(0);
  }
});

test("completed incoming request does not close a live SSE response", async () => {
  const stream = await openStream("/api/events/stream");
  stream.request.emit("close");
  expect(stream.eventBus.listenerCount("delta")).toBe(1);
  expect(stream.closed).toEqual([]);
  stream.eventBus.emit("delta", deletion);
  expect(stream.writes.at(-1)).toBe(sse(deletion));
  stream.response.emit("close");
  stream.response.emit("close");
  expect(stream.eventBus.listenerCount("delta")).toBe(0);
  expect(stream.closed).toEqual([pairedHost.id]);
});
