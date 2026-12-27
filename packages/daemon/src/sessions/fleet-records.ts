import type {
  FleetReadMeta,
  HostRecord,
  NormalizedEventRecord,
  SessionUsageQuery,
  SessionUsageRecord,
  SessionRecord,
} from "@agent-canvas/shared";
import {
  reconcileSessionPlacements,
  sessionHasAuthoritativePlacement,
  sessionPlacement,
} from "@agent-canvas/shared";
import { fanOutToFleet, type FetchSignedJson } from "../hosts/fleet-fan-out";
import { uniqById } from "../system/collections";
import { sortEvents, sortSessions, sortUsage } from "./records";

type FleetSessionRecordsOptions = {
  localSessions: SessionRecord[];
  remoteHosts: HostRecord[];
  fetchSignedJson: FetchSignedJson;
  markHostFetchFailed: (host: HostRecord) => void;
};

export async function fleetSessionRecords({
  localSessions,
  remoteHosts,
  fetchSignedJson,
  markHostFetchFailed,
}: FleetSessionRecordsOptions): Promise<{ records: SessionRecord[] } & FleetReadMeta> {
  const { results, partial, failures } = await fanOutToFleet({
    remoteHosts,
    onHostFailure: markHostFetchFailed,
    fetch: (host) =>
      fetchSignedJson<SessionRecord[]>(host, `${host.address}/api/sessions?scope=local`),
  });
  // Per-host nuance: a remote daemon is only trusted for the sessions it both
  // reports as its own and holds an uncontested placement claim on.
  const remoteSessions = results.flatMap(({ host, value }) =>
    value.filter(
      (session) =>
        session.hostId === host.id &&
        sessionHasAuthoritativePlacement(session) &&
        sessionPlacement(session).ownerHostId === host.id,
    ),
  );
  return {
    records: sortSessions(reconcileSessionPlacements(localSessions.concat(remoteSessions))),
    partial,
    failures,
  };
}

type FleetEventRecordsOptions = {
  localEvents: NormalizedEventRecord[];
  sessionId?: string;
  remoteHosts: HostRecord[];
  fetchSignedJson: FetchSignedJson;
  markHostFetchFailed: (host: HostRecord) => void;
};

export async function fleetEventRecords({
  localEvents,
  sessionId,
  remoteHosts,
  fetchSignedJson,
  markHostFetchFailed,
}: FleetEventRecordsOptions): Promise<{ records: NormalizedEventRecord[] } & FleetReadMeta> {
  const params = new URLSearchParams({ scope: "local" });
  if (sessionId) params.set("sessionId", sessionId);
  const { results, partial, failures } = await fanOutToFleet({
    remoteHosts,
    onHostFailure: markHostFetchFailed,
    fetch: (host) =>
      fetchSignedJson<NormalizedEventRecord[]>(
        host,
        `${host.address}/api/events?${params.toString()}`,
      ),
  });
  const remoteEvents = results.flatMap(({ value }) => value);
  return {
    records: sortEvents(uniqById(localEvents.concat(remoteEvents))),
    partial,
    failures,
  };
}

type FleetUsageRecordsOptions = {
  localUsage: SessionUsageRecord[];
  query?: SessionUsageQuery;
  remoteHosts: HostRecord[];
  fetchSignedJson: FetchSignedJson;
  markHostFetchFailed: (host: HostRecord) => void;
};

export async function fleetUsageRecords({
  localUsage,
  query,
  remoteHosts,
  fetchSignedJson,
  markHostFetchFailed,
}: FleetUsageRecordsOptions): Promise<{ records: SessionUsageRecord[] } & FleetReadMeta> {
  const params = new URLSearchParams({ scope: "local" });
  if (query?.sessionId) params.set("sessionId", query.sessionId);
  if (query?.sessionIds) params.set("sessionIds", JSON.stringify(query.sessionIds));
  if (query?.hostId) params.set("hostId", query.hostId);
  if (query?.adapter) params.set("adapter", query.adapter);
  if (query?.status) params.set("status", query.status);
  if (query?.from) params.set("from", query.from);
  if (query?.to) params.set("to", query.to);

  const { results, partial, failures } = await fanOutToFleet({
    remoteHosts,
    onHostFailure: markHostFetchFailed,
    fetch: (host) =>
      fetchSignedJson<SessionUsageRecord[]>(host, `${host.address}/api/usage?${params.toString()}`),
  });
  const remoteUsage = results.flatMap(({ value }) => value);
  return {
    records: sortUsage(uniqById(localUsage.concat(remoteUsage))),
    partial,
    failures,
  };
}
