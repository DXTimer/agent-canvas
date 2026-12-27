import type { FleetReadMeta, HostRecord, LibrarySnapshotResponse } from "@agent-canvas/shared";
import { fanOutToFleet } from "../hosts/fleet-fan-out";
import { machineForHost } from "./local-snapshot";
import { mergeLibrarySnapshots } from "./snapshot-merge";

/** Placeholder for a host that did not answer: it stays in the machine list, marked offline. */
function offlineSnapshot(host: HostRecord): LibrarySnapshotResponse {
  return {
    machines: [machineForHost({ ...host, status: "offline" })],
    managedSkills: [],
    skills: [],
    mcps: [],
    setups: [],
    presets: [],
    plugins: [],
  };
}

export async function fleetLibrarySnapshot({
  localSnapshot,
  remoteHosts,
  fetchRemoteSnapshot,
}: {
  localSnapshot: () => LibrarySnapshotResponse;
  remoteHosts: HostRecord[];
  fetchRemoteSnapshot: (host: HostRecord) => Promise<LibrarySnapshotResponse>;
}): Promise<LibrarySnapshotResponse & FleetReadMeta> {
  const { results, partial, failures } = await fanOutToFleet({
    remoteHosts,
    fetch: fetchRemoteSnapshot,
  });
  const snapshotByHost = new Map<HostRecord, LibrarySnapshotResponse>(
    results.map(({ host, value }) => [host, value]),
  );
  // Host order, with the synthetic offline placeholder standing in for every
  // host that failed — an unreachable machine must not vanish from the list.
  const remoteSnapshots = remoteHosts.map(
    (host) => snapshotByHost.get(host) ?? offlineSnapshot(host),
  );
  return {
    ...mergeLibrarySnapshots([localSnapshot(), ...remoteSnapshots]),
    partial,
    failures,
  };
}
