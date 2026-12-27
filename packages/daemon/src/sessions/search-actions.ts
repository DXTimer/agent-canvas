import type { HostRecord, SessionSearchResponse } from "@agent-canvas/shared";
import {
  reconcileSessionPlacements,
  sessionHasAuthoritativePlacement,
  sessionPlacement,
} from "@agent-canvas/shared";
import type { FetchSignedJson } from "../hosts/fleet-fan-out";
import { fanOutToFleet } from "../hosts/fleet-fan-out";
import { searchSessions as searchStoredSessions, type SessionStoreDatabase } from "./store";

/**
 * Extracted from `index.ts` (formerly `searchSessions`, ~1782-1859 in the plan's
 * pre-wave numbering, currently 1761-1838). Rebuilt on `fanOutToFleet`.
 *
 * Deliberate behavior changes vs the original hand-rolled version:
 *  - failure order is now deterministic (remoteHosts order) instead of settle order.
 *  - a remote fetch failure now also calls `markHostFetchFailed`, like its
 *    already-extracted siblings (the original did not touch host state on failure).
 */
export function createSessionSearchActions({
  db,
  localHostId,
  pairedRemoteHosts,
  fetchSignedJson,
  markHostFetchFailed,
  authorizedSessionIds,
}: {
  db: SessionStoreDatabase;
  localHostId: string;
  pairedRemoteHosts: () => HostRecord[];
  fetchSignedJson: FetchSignedJson;
  markHostFetchFailed: (host: HostRecord) => void;
  authorizedSessionIds?: () => readonly string[] | undefined;
}) {
  async function searchSessions(request: {
    query: string;
    hostId?: string;
    limit?: number;
    localOnly?: boolean;
    sessionIds?: readonly string[];
  }): Promise<SessionSearchResponse> {
    const limit = request.limit ?? 50;
    const allowedIds = authorizedSessionIds?.() ?? request.sessionIds;
    const includeLocal = !request.hostId || request.hostId === localHostId;
    const local = includeLocal
      ? searchStoredSessions(db, {
          query: request.query,
          hostId: request.hostId,
          limit,
          sessionIds: allowedIds,
        })
      : { sessions: [], matches: [], partial: false, failures: [] };
    const locallyOwnedSessions = local.sessions.filter(
      (session) =>
        sessionHasAuthoritativePlacement(session) &&
        sessionPlacement(session).ownerHostId === localHostId,
    );
    const locallyOwnedIds = new Set(locallyOwnedSessions.map((session) => session.id));
    const ownedLocal = {
      ...local,
      sessions: locallyOwnedSessions,
      matches: local.matches.filter((match) => locallyOwnedIds.has(match.sessionId)),
    };
    if (request.localOnly) return ownedLocal;

    const remoteHosts = pairedRemoteHosts().filter(
      (host) => !request.hostId || host.id === request.hostId,
    );

    const { results, failures: remoteFailures } = await fanOutToFleet({
      remoteHosts,
      fetch: async (host) => {
        const params = new URLSearchParams({
          scope: "local",
          q: request.query,
          limit: String(limit),
        });
        const chunks =
          allowedIds === undefined
            ? [undefined]
            : allowedIds.length
              ? Array.from({ length: Math.ceil(allowedIds.length / 100) }, (_, index) =>
                  allowedIds.slice(index * 100, index * 100 + 100),
                )
              : [[]];
        const responses: SessionSearchResponse[] = [];
        for (const ids of chunks) {
          if (ids !== undefined) params.set("sessionIds", JSON.stringify(ids));
          responses.push(
            await fetchSignedJson<SessionSearchResponse>(
              host,
              `${host.address}/api/sessions/search?${params}`,
            ),
          );
        }
        return {
          sessions: responses.flatMap((result) => result.sessions),
          matches: responses.flatMap((result) => result.matches),
          partial: responses.some((result) => result.partial),
          failures: responses.flatMap((result) => result.failures),
        };
      },
      onHostFailure: markHostFetchFailed,
    });
    const resultByHostId = new Map(results.map(({ host, value }) => [host.id, value]));
    const failureByHostId = new Map(remoteFailures.map((failure) => [failure.hostId, failure]));

    const sessions = [...ownedLocal.sessions];
    const matches = [...ownedLocal.matches];
    const failures = [...ownedLocal.failures];
    for (const host of remoteHosts) {
      const value = resultByHostId.get(host.id);
      if (value) {
        const acceptedSessions = value.sessions.filter(
          (session) =>
            session.hostId === host.id &&
            sessionHasAuthoritativePlacement(session) &&
            sessionPlacement(session).ownerHostId === host.id,
        );
        const acceptedIds = new Set(acceptedSessions.map((session) => session.id));
        sessions.push(...acceptedSessions);
        matches.push(...value.matches.filter((match) => acceptedIds.has(match.sessionId)));
        failures.push(...value.failures);
        continue;
      }
      const failure = failureByHostId.get(host.id);
      if (failure) failures.push(failure);
    }

    const selected = reconcileSessionPlacements(sessions)
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, limit);
    const ids = new Set(selected.map((session) => session.id));
    return {
      sessions: selected,
      matches: matches.filter((match) => ids.has(match.sessionId)),
      partial: failures.length > 0,
      failures,
    };
  }

  return { searchSessions };
}
