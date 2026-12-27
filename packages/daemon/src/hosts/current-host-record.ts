import type {
  DaemonReleaseMetadata,
  HostRecord,
  HostResources,
  HostTrustSettings,
} from "@agent-canvas/shared";

export function currentHostRecord({
  hostId,
  name,
  address,
  daemonVersion,
  capabilities,
  resources,
  release,
  trust,
  timestamp,
}: {
  hostId: string;
  name: string;
  address: string;
  daemonVersion: string;
  capabilities: HostRecord["capabilities"];
  resources: HostResources;
  release: DaemonReleaseMetadata;
  trust: HostTrustSettings;
  timestamp: string;
}): HostRecord {
  return {
    id: hostId,
    name,
    address,
    daemonVersion,
    capabilities,
    lastSeen: timestamp,
    status: "online",
    reachableVia: "local",
    resources,
    release,
    pairing: {
      state: "paired",
      lastSeen: timestamp,
      address,
      publicKey: trust.publicKey,
      pairedAt: trust.pairedAt,
      approvedRoots: trust.approvedRoots,
      allowedRuntimeAdapters: trust.allowedRuntimeAdapters,
      terminalPermission: trust.terminalPermission,
      readOnly: trust.readOnly,
      allowedSourceSensitivities: trust.allowedSourceSensitivities,
    },
  };
}
