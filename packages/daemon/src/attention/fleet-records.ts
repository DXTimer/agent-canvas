import type { AttentionItemRecord, FleetReadMeta, HostRecord } from "@agent-canvas/shared";
import { fanOutToFleet } from "../hosts/fleet-fan-out";
import { uniqById } from "../system/collections";
import { sortAttentionInbox } from "./records";

type FleetAttentionRecordsOptions = {
  localAttention: AttentionItemRecord[];
  remoteHosts: HostRecord[];
  fetchRemoteAttention: (host: HostRecord) => Promise<AttentionItemRecord[]>;
  markHostFetchFailed: (host: HostRecord) => void;
};

export async function fleetAttentionRecords({
  localAttention,
  remoteHosts,
  fetchRemoteAttention,
  markHostFetchFailed,
}: FleetAttentionRecordsOptions): Promise<{ records: AttentionItemRecord[] } & FleetReadMeta> {
  const { results, partial, failures } = await fanOutToFleet({
    remoteHosts,
    fetch: fetchRemoteAttention,
    onHostFailure: markHostFetchFailed,
  });
  const remoteAttention = results.flatMap(({ value }) => value);
  return {
    records: sortAttentionInbox(uniqById(localAttention.concat(remoteAttention))),
    partial,
    failures,
  };
}
