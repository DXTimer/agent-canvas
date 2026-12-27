import { HOST_OFFLINE_MS, type HostRecord } from "@agent-canvas/shared";
import type { TrustRecord } from "../auth/trust";
import { hostAfterFailedHeartbeat } from "./heartbeat";

/**
 * Is this host a member of the fleet this daemon talks to?
 *
 * The per-record half of `pairedRemoteHosts`, exported because the same
 * question gets asked about a SINGLE host arriving on the event bus — the
 * events stream reconciles its bridges from `host_status` deltas and must not
 * re-derive membership from a second, drifting definition. `pairedRemoteHosts`
 * is this function over `listHosts()`; there is no other rule.
 *
 * `trust` is a thunk: reading it is a SQLite hit, and only an errored host with
 * no `pairedAt` of its own needs it.
 */
export function isFleetRemoteHost(
  host: HostRecord,
  options: {
    localHostId: string;
    trust: () => TrustRecord | undefined;
    /** Keep hosts we have lost contact with but are still trusted to retry. */
    includeErrored?: boolean;
  },
): boolean {
  if (host.id === options.localHostId) return false;
  // Trust evidence is required in BOTH branches, so the answer does not depend
  // on the caller having normalized the record first.
  //
  // `listHosts` runs `normalizeStoredHostTrust`, which downgrades a `paired`
  // remote carrying no `publicKey` and no trust row to `unpaired`. Records off
  // the event bus have had no such pass: `emitHostStatus` publishes what it was
  // handed, and `hostAfterFailedHeartbeat` re-emits a still-`paired` record
  // whose `publicKey` is undefined. Trusting the state word alone therefore
  // said yes, on the delta path only, to a host every signed request will 401
  // on, and the bridge would retry it for the life of the connection.
  const trusted = () => Boolean(host.pairing?.publicKey) || options.trust() !== undefined;
  if (host.pairing?.state === "paired") return trusted();
  if (options.includeErrored === false) return false;
  return host.pairing?.state === "error" && Boolean(host.pairing.pairedAt || trusted());
}

export type FleetAccessDeps = {
  localHostId: string;
  listHosts: () => HostRecord[];
  getTrustRecord: (hostId: string) => TrustRecord | undefined;
  persistHost: (host: HostRecord) => void;
  now?: () => string;
};

/**
 * The two fleet-membership primitives previously defined inline in `index.ts`
 * (verbatim behavior, extracted so every fan-out module shares one definition).
 */
export function createFleetAccess(deps: FleetAccessDeps): {
  /** index.ts:1723-1731 semantics: paired, OR error-with-pairedAt/trust (so failed hosts are retried).
   *  Pass { includeErrored: false } to get the strict filter used today by backup and library broadcast. */
  pairedRemoteHosts(options?: { includeErrored?: boolean }): HostRecord[];
  /** Record that a fan-out request to this host failed. Demotes to offline/error
   *  only once the host has been out of contact for HOST_OFFLINE_MS; a failure
   *  inside that window leaves it online/paired. */
  markHostFetchFailed(host: HostRecord): void;
} {
  const { localHostId, listHosts, getTrustRecord, persistHost } = deps;
  const now = deps.now ?? (() => new Date().toISOString());

  function pairedRemoteHosts(options?: { includeErrored?: boolean }): HostRecord[] {
    const includeErrored = options?.includeErrored ?? true;
    return listHosts().filter((host) =>
      isFleetRemoteHost(host, {
        localHostId,
        // Resolved lazily by the predicate: the trust read is a SQLite hit and
        // only an errored host without `pairedAt` needs it.
        trust: () => getTrustRecord(host.id),
        includeErrored,
      }),
    );
  }

  /**
   * A single failed fan-out is not evidence that a host is gone: a tailscale
   * peer drops the occasional request while the daemon behind it is serving
   * everything else. Demoting on the first failure made every session on that
   * host render DOWN — ahead of NEEDS INPUT in the bucket order — and cleared
   * again on the next heartbeat, so remote sessions flapped.
   *
   * `hostAfterFailedHeartbeat` is the one place that decides what a failure to
   * reach a host means. It keeps the host online/paired until `pairing.lastSeen`
   * (the last SUCCESSFUL contact, preserved across failures) is older than the
   * offline threshold, and preserves the trust metadata either way.
   */
  function markHostFetchFailed(host: HostRecord): void {
    // Grade against the CURRENT record. Callers hold a host captured before a
    // fan-out (and, for long-lived callers, much earlier); the grace window is
    // measured from `pairing.lastSeen`, so a stale copy reports a host as out
    // of contact purely because the copy is old.
    const latest = listHosts().find((candidate) => candidate.id === host.id) ?? host;
    persistHost(hostAfterFailedHeartbeat(latest, now(), getTrustRecord(host.id), HOST_OFFLINE_MS));
  }

  return { pairedRemoteHosts, markHostFetchFailed };
}
