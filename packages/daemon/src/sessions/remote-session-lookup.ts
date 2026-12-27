import {
  reconcileSessionPlacements,
  sessionHasAuthoritativePlacement,
  sessionPlacement,
  type HostRecord,
  type SessionRecord,
} from "@agent-canvas/shared";
import { fanOutToFleet } from "../hosts/fleet-fan-out";

export function createRemoteSessionLookup({
  pairedRemoteHosts,
  fetchRemoteSessions,
  markHostFetchFailed,
}: {
  pairedRemoteHosts: () => HostRecord[];
  fetchRemoteSessions: (host: HostRecord) => Promise<SessionRecord[]>;
  markHostFetchFailed: (host: HostRecord) => void;
}) {
  // NOTE: this is a gather-and-reconcile lookup, not a short-circuiting probe —
  // a session can have stale copies on more than one host, so every paired host
  // must be asked before `reconcileSessionPlacements` can pick the authoritative
  // owner. That rules out `findOnFleet` (first-match short-circuit); `fanOutToFleet`
  // preserves the original all-hosts-then-reconcile semantics while parallelizing
  // the fetch (the original loop was sequential) and centralizing failure handling.
  const remoteHostForSession = async (sessionId: string): Promise<HostRecord | null> => {
    const hosts = pairedRemoteHosts();
    const { results } = await fanOutToFleet({
      remoteHosts: hosts,
      fetch: fetchRemoteSessions,
      onHostFailure: markHostFetchFailed,
    });
    const candidates = results.flatMap(({ value }) =>
      value.filter((session) => session.id === sessionId),
    );
    const session = reconcileSessionPlacements(candidates)[0];
    if (!session || !sessionHasAuthoritativePlacement(session)) return null;
    const ownerHostId = sessionPlacement(session).ownerHostId;
    return hosts.find((host) => host.id === ownerHostId) ?? null;
  };

  return { remoteHostForSession };
}
