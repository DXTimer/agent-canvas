import type { HostRecord, HostTrustSettings } from "@agent-canvas/shared";
import { stableId } from "../system/ids";

type HostRegistrationRecordOptions = {
  remote: HostRecord | null;
  address: string;
  requestedAddress: string;
  timestamp: string;
  trust: HostTrustSettings;
};

export function hostForRegistration({
  remote,
  address,
  requestedAddress,
  timestamp,
  trust,
}: HostRegistrationRecordOptions): HostRecord {
  return remote
    ? {
        ...remote,
        pairing: {
          ...remote.pairing,
          state: "unpaired",
          lastSeen: timestamp,
          address,
          publicKey: remote.pairing?.publicKey,
          pairedAt: trust.pairedAt,
          approvedRoots: trust.approvedRoots,
          allowedRuntimeAdapters: trust.allowedRuntimeAdapters,
          terminalPermission: trust.terminalPermission,
          readOnly: trust.readOnly,
          allowedSourceSensitivities: trust.allowedSourceSensitivities,
        },
      }
    : ({
        id: stableId(`remote:${address}`),
        name: requestedAddress.trim(),
        address,
        daemonVersion: "unknown",
        capabilities: [],
        lastSeen: timestamp,
        status: "offline",
        reachableVia: "ssh",
        pairing: {
          state: "unpaired",
          lastSeen: timestamp,
          address,
          pairedAt: trust.pairedAt,
          approvedRoots: trust.approvedRoots,
          allowedRuntimeAdapters: trust.allowedRuntimeAdapters,
          terminalPermission: trust.terminalPermission,
          readOnly: trust.readOnly,
          allowedSourceSensitivities: trust.allowedSourceSensitivities,
        },
        resources: {
          cpuPercent: 0,
          memoryPercent: 0,
          diskAvailableGb: 0,
          activeSessions: 0,
          load: 0,
        },
      } satisfies HostRecord);
}
