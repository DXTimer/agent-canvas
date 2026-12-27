import type { FilesystemContextRecord, FleetReadMeta, HostRecord } from "@agent-canvas/shared";
import { fanOutToFleet } from "../hosts/fleet-fan-out";
import { uniqById } from "../system/collections";
import { sortContexts } from "./records";

type FleetContextRecordsOptions = {
  localContexts: FilesystemContextRecord[];
  remoteHosts: HostRecord[];
  fetchRemoteContexts: (host: HostRecord) => Promise<FilesystemContextRecord[]>;
  markHostFetchFailed: (host: HostRecord) => void;
};

export async function fleetContextRecords({
  localContexts,
  remoteHosts,
  fetchRemoteContexts,
  markHostFetchFailed,
}: FleetContextRecordsOptions): Promise<{ records: FilesystemContextRecord[] } & FleetReadMeta> {
  const { results, partial, failures } = await fanOutToFleet({
    remoteHosts,
    fetch: fetchRemoteContexts,
    onHostFailure: markHostFetchFailed,
  });
  const remoteContexts = results.flatMap(({ value }) => value);
  return {
    records: sortContexts(uniqById(localContexts.concat(remoteContexts))),
    partial,
    failures,
  };
}
