import type { ServerResponse } from "node:http";
import type { HostRecord, RuntimeEventFilter } from "@agent-canvas/shared";
import {
  deltaMatchesRuntimeEventFilter,
  runtimeEventsCompatibility,
  HOST_OFFLINE_MS,
  RUNTIME_EVENT_FILTER_ALL,
  runtimeEventFilterQuery,
} from "@agent-canvas/shared";
import { apiPath, EVENTS_ROUTES } from "@agent-canvas/shared/api-routes";
import type { TrustRecord } from "../auth/trust";
import { isSseDelta, writeSse } from "../http";
import { hostAfterFailedHeartbeat } from "./heartbeat";
import { controllerReachableHost } from "./reachable-host";

type RemoteEventStreamBridgeCallbacks = {
  getTrustRecord: (hostId: string) => TrustRecord | undefined;
  persistHost: (host: HostRecord) => void;
  /**
   * The subscription the *downstream* controller connection asked for. It is
   * sent upstream as `?runtime_events=...` AND re-checked locally on every
   * bridged frame; see `handleRemoteSseFrame`.
   */
  runtimeEventFilter: RuntimeEventFilter;
  /** Injectable clock, so the offline-grace window is testable at a chosen instant. */
  now?: () => string;
  /** How long an open upstream may deliver nothing before it counts as dead.
   *  Defaults to HOST_OFFLINE_MS, the same floor the browser watchdog uses. */
  stallMs?: number;
  /** Timer seam, so the stall and the reopen backoff are testable without sleeping. */
  schedule?: (fn: () => void, delayMs: number) => () => void;
  /**
   * Signs the upstream request. Required: a remote daemon rejects an unsigned
   * non-loopback request with 401, so a bridge without this never connects at
   * all — it just fails, forever, silently.
   */
  signedRequestHeaders: (targetUrl: string, init?: RequestInit) => Headers;
  /**
   * The host record as it stands NOW, and the bridge's REGISTRATION AUTHORITY.
   *
   * The `host` this bridge was opened with is a snapshot, and the bridge outlives
   * it by the whole life of a downstream connection. Grading a failure against
   * that frozen copy compares "now" to a `pairing.lastSeen` that stopped
   * advancing when the bridge opened, so every failure eventually reads as
   * out-of-contact no matter how healthy the host is. The forwarding path needs
   * it for the same reason, and so does the upstream URL: an address that
   * changed under a live bridge leaves it dialing the old one forever.
   *
   * When this callback is SUPPLIED, `undefined` means the host is no longer
   * registered — deleted or unpaired — and the bridge terminates. It must not
   * fall back to the captured snapshot there: `persistHost` is an upsert
   * (hosts/store.ts), so writing the snapshot back RESURRECTS the row, trust
   * metadata and all, and the heartbeat then retries a host the user removed,
   * forever. Omitting the callback keeps the pre-existing snapshot-only
   * behavior for callers that have no registry to consult.
   */
  currentHost?: (hostId: string) => HostRecord | undefined;
  /**
   * Fired exactly once when the read loop exits for good, however it exits.
   *
   * A bridge can now end itself (the host was removed), so the owner of the
   * per-connection bridge map cannot assume an entry lives until teardown; a
   * stale entry would stop the same host from ever re-bridging if it came back.
   */
  onClosed?: () => void;
};

/**
 * Translate one SSE frame read from a remote daemon onto the local controller
 * connection.
 *
 * `filter` is applied HERE, not only on the upstream request URL, and that is
 * deliberate: frames bridged from a remote host are written straight to the
 * downstream response and never pass through the local `eventBus` listener in
 * `events/http-routes.ts`, so the listener's predicate cannot see them. The
 * upstream `?runtime_events=` param is an optimization (it keeps the remote
 * daemon from putting bytes on the wire at all); this local check is what
 * makes the guarantee hold. In a mixed-version fleet an older remote daemon
 * simply ignores the unknown query param and streams every session's runtime
 * events — filtering the frames again on arrival is the only thing that keeps
 * such a connection honest. Both sides fail open to `all`, so the two layers
 * agree whenever the remote does understand the param.
 *
 * Defaults to `RUNTIME_EVENT_FILTER_ALL`, matching the fail-open rule the rest
 * of the filter grammar follows: an unfiltered bridge behaves exactly as it
 * did before the filter existed.
 */
export function handleRemoteSseFrame({
  response,
  registeredHost,
  currentHost,
  frame,
  getTrustRecord,
  filter = RUNTIME_EVENT_FILTER_ALL,
}: {
  response: ServerResponse;
  /** The record this bridge was opened with: the host's identity, and the
   *  fallback when the live lookup finds nothing. */
  registeredHost: HostRecord;
  /**
   * The registered record as it stands NOW.
   *
   * Resolved lazily, and only for a `host_status` frame: every other frame is
   * high volume and needs nothing from it. See the freshness note on
   * `controllerReachableHost` below for why the live record is required here.
   */
  currentHost?: (hostId: string) => HostRecord | undefined;
  frame: string;
  getTrustRecord: RemoteEventStreamBridgeCallbacks["getTrustRecord"];
  filter?: RuntimeEventFilter;
}): "unregistered" | undefined {
  const payload = frame
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trimStart())
    .join("\n")
    .trim();
  if (!payload) return;

  try {
    const delta = JSON.parse(payload) as unknown;
    if (!isSseDelta(delta) || delta.kind === "hello" || response.writableEnded) return;
    if (!deltaMatchesRuntimeEventFilter(delta, filter)) return;
    if (delta.kind === "host_status") {
      if (delta.host.id !== registeredHost.id) return;
      // `controllerReachableHost` replaces the remote's self-view of its
      // reachability with THIS controller's — address, status, reachableVia and
      // both `lastSeen` fields all come from the registered record. Handing it
      // the captured snapshot froze `lastSeen` at the instant the downstream
      // connection opened, so every bridged frame re-asserted a timestamp that
      // never advanced. Thirty seconds into any connection that reads as
      // out-of-contact (`deriveMachineStatus`), the local heartbeat's own
      // `host_status` puts it back moments later, and the host — with every
      // session on it — flaps DOWN and back on the heartbeat cycle, forever.
      const registered = liveHostRecord(registeredHost, currentHost);
      // The host is gone from the registry. Forwarding the frame would tell the
      // client a removed host is alive and let it re-upsert the row it just
      // dropped; the caller ends the bridge instead.
      if (!registered) return "unregistered";
      writeSse(response, {
        ...delta,
        host: controllerReachableHost(delta.host, registered, getTrustRecord(registered.id)),
      });
    } else {
      writeSse(response, delta);
    }
  } catch {
    // Ignore malformed remote frames; a later snapshot reconciliation can recover.
  }
  return undefined;
}

/**
 * The registered record, or `undefined` when the host is no longer registered.
 *
 * The one place that reads the registration authority, so the "provided and
 * empty means GONE, absent means no registry to ask" rule cannot be spelled
 * two different ways on the three paths that need it.
 */
function liveHostRecord(
  captured: HostRecord,
  currentHost: ((hostId: string) => HostRecord | undefined) | undefined,
): HostRecord | undefined {
  return currentHost ? currentHost(captured.id) : captured;
}

/** Backoff for reopening a bridge, matching the terminal link's shape. */
const BRIDGE_BASE_DELAY_MS = 1_000;
const BRIDGE_MAX_DELAY_MS = 30_000;

/**
 * Mirror a remote daemon's event stream onto this controller connection, for as
 * long as the controller connection lives.
 *
 * This used to be a one-shot: one `fetch`, one read loop, and on any failure the
 * loop exited and nothing ever reopened it. That was invisible in a way the
 * other stall bugs were not — the LOCAL heartbeat keeps persisting this host and
 * emitting `host_status` on the local bus, so the browser's own stream looks
 * perfectly healthy and its watchdog never fires, while every *session* delta
 * from this host is gone for the life of the tab.
 *
 * Note this is not the liveness authority for the host: `retryHost` polls with
 * its own timeout and is what walks a genuinely unreachable host to offline. The
 * bridge only reports what it observes, through the same graced helper.
 */
export function bridgeRemoteEventStream(
  response: ServerResponse,
  host: HostRecord,
  callbacks: RemoteEventStreamBridgeCallbacks,
) {
  const controller = new AbortController();
  const filter = callbacks.runtimeEventFilter;
  const now = callbacks.now ?? (() => new Date().toISOString());
  const stallMs = callbacks.stallMs ?? HOST_OFFLINE_MS;
  const schedule =
    callbacks.schedule ??
    ((fn: () => void, delayMs: number) => {
      const timer = setTimeout(fn, delayMs);
      timer.unref?.();
      return () => clearTimeout(timer);
    });
  // One upstream supplies only its local events. Asking peers to fan out again
  // recurses indefinitely when two daemons are paired with each other.
  const upstreamPath = apiPath(EVENTS_ROUTES.eventsStream, undefined, {
    ...runtimeEventFilterQuery(filter),
    scope: "local",
  });

  const alive = () => !controller.signal.aborted && !response.writableEnded;

  /**
   * Read one upstream connection until it ends, stalls, or fails.
   *
   * The remote's own `heartbeatSelf` puts a `host_status` on this stream every
   * heartbeat, and it survives the id check in `handleRemoteSseFrame`, so the
   * same "silence is a dead link" rule the browser watchdog uses applies here.
   * Without it a silently dead upstream parks on `reader.read()` forever.
   */
  /** The upstream ended at least once, so the next successful dial is a reopen. */
  let linkBroken = false;

  const readOnce = async () => {
    // The address is resolved per attempt, not captured once: `updateHost` and a
    // tailscale re-IP both move it, and a bridge that kept dialing the address
    // it opened with would retry the wrong endpoint for the life of the
    // downstream connection while every other path had long since moved on.
    const latest = liveHostRecord(host, callbacks.currentHost);
    if (!latest) return "unregistered" as const;
    const compatibility = runtimeEventsCompatibility(latest);
    if (compatibility) {
      writeSse(response, {
        kind: "host_status",
        host: { ...latest, runtimeEventsCompatibility: compatibility },
      });
      return "update_required" as const;
    }
    const target = `${latest.address}${upstreamPath}`;
    const stream = await fetch(target, {
      signal: controller.signal,
      headers: callbacks.signedRequestHeaders(target, { method: "GET" }),
    });
    if (!stream.ok || !stream.body) throw new Error(`${stream.status} ${stream.statusText}`);

    // We are genuinely back. Everything this host produced during the gap is
    // lost, and the downstream client cannot tell, because its own connection
    // never dropped. Say so here, on a connection that actually opened, and not
    // before an attempt that may fail: a host that stays down would otherwise
    // announce a reopen on every backoff, and the control store turns each one
    // into a whole-snapshot reload, in every tab, for as long as it is down.
    if (linkBroken) {
      linkBroken = false;
      writeSse(response, { kind: "resync", hostId: host.id });
    }

    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (alive()) {
        let cancelStall: (() => void) | undefined;
        const stalled = new Promise<"stalled">((resolve) => {
          cancelStall = schedule(() => resolve("stalled"), stallMs);
        });
        let result: Awaited<ReturnType<typeof reader.read>> | "stalled";
        try {
          result = await Promise.race([reader.read(), stalled]);
        } finally {
          cancelStall?.();
        }
        if (result === "stalled") throw new Error("upstream event stream stalled");
        if (result.done) return undefined;
        buffer += decoder
          .decode(result.value, { stream: true })
          .replace(/\r\n/g, "\n")
          .replace(/\r/g, "\n");
        let separator = buffer.indexOf("\n\n");
        while (separator !== -1) {
          const outcome = handleRemoteSseFrame({
            response,
            registeredHost: host,
            currentHost: callbacks.currentHost,
            frame: buffer.slice(0, separator),
            getTrustRecord: callbacks.getTrustRecord,
            filter,
          });
          if (outcome === "unregistered") return outcome;
          buffer = buffer.slice(separator + 2);
          separator = buffer.indexOf("\n\n");
        }
      }
      return undefined;
    } finally {
      // Releases the upstream socket on a stall; without this the abandoned
      // read would keep the connection and its buffer alive.
      await reader.cancel().catch(() => undefined);
    }
  };

  /** Wait `delayMs`, or return early if the bridge is torn down meanwhile. */
  const wait = (delayMs: number) =>
    new Promise<void>((resolve) => {
      const onAbort = () => {
        cancelTimer();
        resolve();
      };
      // Removed on both paths: a long-lived bridge reconnects many times, and
      // a listener left behind per attempt would accumulate on the signal.
      const settle = () => {
        controller.signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const cancelTimer = schedule(settle, delayMs);
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });

  void (async () => {
    let attempt = 0;
    try {
      while (alive()) {
        try {
          // The host left the registry mid-stream: stop, and never write it back.
          const result = await readOnce();
          if (result === "unregistered" || result === "update_required") return;
          // A clean end still means the upstream is gone; reopen like any other.
          attempt = 0;
        } catch {
          if (!alive()) return;
          // A dropped bridge is the twitchiest signal we have about a remote
          // host: a momentary tailscale hiccup ends the read while the daemon
          // behind it is still serving. Defer to the one helper that decides
          // what failed contact means — it holds the host online/paired until it
          // has genuinely been out of touch, and carries the trust metadata
          // (publicKey, pairedAt, approvedRoots, …) that `pairedRemoteHosts`
          // needs in order to keep retrying it.
          // Against the CURRENT record, never the one this bridge captured —
          // and not at all once the host is gone from the registry, because
          // `persistHost` is an upsert and would put the removed row back.
          const latest = liveHostRecord(host, callbacks.currentHost);
          if (!latest) return;
          callbacks.persistHost(
            hostAfterFailedHeartbeat(
              latest,
              now(),
              callbacks.getTrustRecord(host.id),
              HOST_OFFLINE_MS,
            ),
          );
          attempt += 1;
        }
        // However that attempt ended, the upstream link is down and the
        // downstream client has a gap it cannot see. The announcement waits
        // until we are actually reconnected; see the fetch above.
        linkBroken = true;
        if (!alive()) return;
        await wait(
          Math.min(BRIDGE_BASE_DELAY_MS * 2 ** Math.max(attempt - 1, 0), BRIDGE_MAX_DELAY_MS),
        );
        if (!alive()) return;
      }
    } finally {
      // Every exit runs through here — torn down, response ended, or the host
      // deregistered — so the owner's bridge map can drop this entry whichever
      // way the loop ended.
      callbacks.onClosed?.();
    }
  })();
  return () => controller.abort();
}
