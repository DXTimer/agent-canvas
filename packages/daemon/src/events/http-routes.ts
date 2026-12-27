import type { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  HostRecord,
  NormalizedEventRecord,
  RuntimeEventFilter,
  SseDelta,
} from "@agent-canvas/shared";
import {
  deltaMatchesRuntimeEventFilter,
  parseRuntimeEventFilterFromUrl,
} from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import { EVENTS_ROUTES } from "@agent-canvas/shared/api-routes";
import { sendJson, writeSse } from "../http";

type EventsHttpRouteActions = {
  listEvents: (sessionId?: string) => NormalizedEventRecord[];
  fleetEvents: (sessionId?: string) => Promise<NormalizedEventRecord[]>;
  eventBus: EventEmitter;
  now: () => string;
  localHostId: string;
  listHosts: () => HostRecord[];
  bridgeRemoteEventStream: (
    response: ServerResponse,
    host: HostRecord,
    runtimeEventFilter: RuntimeEventFilter,
    onClosed?: () => void,
  ) => () => void;
  /** Is this host one this daemon bridges? The shared fleet-membership
   *  predicate (`hosts/fleet-access.ts`), bound to this daemon's identity and
   *  trust store — NOT a second copy of the rule. */
  isFleetRemoteHost: (host: HostRecord) => boolean;
};

export async function handleEventsHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: EventsHttpRouteActions;
}) {
  if (matchApiRoute(EVENTS_ROUTES.listEvents, request.method ?? "", url.pathname)) {
    const sessionId = url.searchParams.get("sessionId") ?? undefined;
    sendJson(
      response,
      url.searchParams.get("scope") === "local"
        ? actions.listEvents(sessionId)
        : await actions.fleetEvents(sessionId),
    );
    return true;
  }

  if (matchApiRoute(EVENTS_ROUTES.eventsStream, request.method ?? "", url.pathname)) {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "access-control-allow-origin": "*",
    });
    writeSse(response, { kind: "hello", timestamp: actions.now() });
    // Per-connection subscription. Parsing fails open to `all`, so a request
    // without `?runtime_events=` — every client before this existed — gets the
    // byte-identical stream it always got.
    const filter = parseRuntimeEventFilterFromUrl(url);
    // Authentication runs before this handler. A peer consumes this daemon's
    // local events, never another fleet fan-out: reciprocal pairing would
    // otherwise create an unbounded chain of upstream SSE connections. The
    // signed-peer check also protects older senders without a scope parameter.
    const localOnly =
      url.searchParams.get("scope") === "local" ||
      Boolean(String(request.headers?.["x-agent-canvas-host-id"] ?? "").trim());

    /**
     * The remote hosts this connection is currently bridging.
     *
     * This set used to be computed once, here, and never revisited: a host that
     * was errored or unpaired at the instant the browser connected got NO
     * bridge for the life of the tab, and nothing said so — the LOCAL heartbeat
     * keeps emitting `host_status` for it on this same stream, so the client
     * sees a healthy fleet while one host's session deltas are simply absent.
     * A host paired after the tab opened had the same problem until a reload.
     */
    // Boxed rather than a bare function so a bridge that ends can be identified,
    // not merely named. Two bridges for one host exist briefly whenever a host
    // is torn down and reopened, and telling them apart is the whole point.
    type Bridge = { cleanup: () => void };
    const bridges = new Map<string, Bridge>();

    const openBridge = (host: HostRecord) => {
      if (localOnly) return;
      if (bridges.has(host.id)) return;
      // Bridged remote frames bypass the listener below entirely (they are
      // written to `response` from inside the bridge), so the filter has to
      // travel with them; the bridge both forwards it upstream and re-applies
      // it locally.
      //
      // The slot is claimed BEFORE the bridge starts. A bridge can end itself —
      // the host left the registry — and it can also end before it has begun:
      // its read loop is guarded by `alive()`, so on an already-ended response
      // the whole body runs to its `finally` synchronously, inside this very
      // call. A callback that fired before the entry existed would then leave
      // the entry behind it, and `bridges.has` would refuse this host a bridge
      // for the rest of the connection.
      const bridge: Bridge = { cleanup: () => undefined };
      bridges.set(host.id, bridge);
      bridge.cleanup = actions.bridgeRemoteEventStream(response, host, filter, () => {
        // By identity, never by id. `closeBridge` aborts and returns before the
        // loop it aborted has run its `finally`, so a host closed and reopened
        // in quick succession delivers the OLD bridge's callback after the new
        // one is in the map. Deleting by id there would orphan the replacement:
        // teardown could no longer reach it, `alive()` stays true because an
        // aborted downstream connection never sets `writableEnded`, and the
        // next `host_status` would stack a second bridge on top of it.
        if (bridges.get(host.id) === bridge) bridges.delete(host.id);
      });
    };

    const closeBridge = (hostId: string) => {
      const bridge = bridges.get(hostId);
      if (!bridge) return;
      bridges.delete(hostId);
      bridge.cleanup();
    };

    /**
     * Keep the bridge set in step with fleet membership, for the life of the
     * connection.
     *
     * Deliberately reads ONLY the record on the delta: `host_status` is a
     * ten-second heartbeat for every host, and `listHosts()` is a SQLite read
     * plus per-host trust normalization plus a duplicate prune. Paying that per
     * delta per open connection is exactly the hidden read this codebase has
     * been removing from hot paths. A host that is DELETED emits no delta at
     * all, and is handled where the authority actually lives — the bridge ends
     * itself when the registry no longer knows the host.
     */
    const reconcileBridges = (host: HostRecord) => {
      if (actions.isFleetRemoteHost(host)) openBridge(host);
      else closeBridge(host.id);
    };

    const listener = (delta: SseDelta) => {
      // Before the subscription filter: membership is not a runtime-event
      // concern, and a filtered-out delta still carries fleet news.
      if (delta.kind === "host_status" && delta.host.id !== actions.localHostId) {
        reconcileBridges(delta.host);
      }
      if (!deltaMatchesRuntimeEventFilter(delta, filter)) return;
      writeSse(response, delta);
    };
    actions.eventBus.on("delta", listener);
    if (!localOnly)
      for (const host of actions.listHosts().filter(actions.isFleetRemoteHost)) openBridge(host);
    let closed = false;
    const socket = request.socket;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      response.off("close", cleanup);
      socket?.off("close", cleanup);
      actions.eventBus.off("delta", listener);
      for (const bridge of [...bridges.values()]) bridge.cleanup();
      bridges.clear();
    };
    // Signed authentication can consume and close the incoming request before
    // this handler runs. The outgoing stream owns the disconnect lifetime.
    response.on("close", cleanup);
    socket?.on("close", cleanup);
    return true;
  }

  return false;
}
