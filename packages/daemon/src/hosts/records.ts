import type {
  DaemonReleaseMetadata,
  HostCapability,
  HostRecord,
  HostResources,
} from "@agent-canvas/shared";
import { normalizeDaemonAddress } from "./address";

export function hostRecordFromRow(row: Record<string, unknown>): HostRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    address: String(row.address),
    daemonVersion: String(row.daemon_version),
    capabilities: JSON.parse(String(row.capabilities_json || "[]")) as HostCapability[],
    lastSeen: String(row.last_seen),
    status: row.status === "offline" ? "offline" : "online",
    reachableVia: (row.reachable_via as HostRecord["reachableVia"]) ?? undefined,
    resources: row.resources_json
      ? (JSON.parse(String(row.resources_json)) as HostResources)
      : undefined,
    pairing: row.pairing_json
      ? (JSON.parse(String(row.pairing_json)) as HostRecord["pairing"])
      : undefined,
    release: row.release_json
      ? (JSON.parse(String(row.release_json)) as DaemonReleaseMetadata)
      : undefined,
  };
}

export function hostDaemonAddress(host: HostRecord) {
  return normalizeDaemonAddress(host.pairing?.address ?? host.address);
}
