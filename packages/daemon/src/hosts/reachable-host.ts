import type { HostRecord } from "@agent-canvas/shared";
import type { TrustRecord } from "../auth/trust";

export function controllerReachableHost(
  remoteHost: HostRecord,
  registeredHost?: HostRecord,
  trust?: TrustRecord,
): HostRecord {
  if (!registeredHost) return remoteHost;
  return {
    ...remoteHost,
    address: registeredHost.address,
    status: registeredHost.status,
    lastSeen: registeredHost.lastSeen,
    reachableVia: registeredHost.reachableVia,
    pairing: {
      state: registeredHost.pairing?.state ?? "paired",
      lastSeen: registeredHost.pairing?.lastSeen ?? registeredHost.lastSeen,
      address: registeredHost.address,
      publicKey:
        trust?.publicKey ?? registeredHost.pairing?.publicKey ?? remoteHost.pairing?.publicKey,
      pairedAt: trust?.pairedAt ?? registeredHost.pairing?.pairedAt ?? remoteHost.pairing?.pairedAt,
      approvedRoots:
        trust?.approvedRoots ??
        registeredHost.pairing?.approvedRoots ??
        remoteHost.pairing?.approvedRoots,
      allowedRuntimeAdapters:
        trust?.allowedRuntimeAdapters ??
        registeredHost.pairing?.allowedRuntimeAdapters ??
        remoteHost.pairing?.allowedRuntimeAdapters,
      terminalPermission:
        trust?.terminalPermission ??
        registeredHost.pairing?.terminalPermission ??
        remoteHost.pairing?.terminalPermission,
      readOnly: trust?.readOnly ?? registeredHost.pairing?.readOnly ?? remoteHost.pairing?.readOnly,
      allowedSourceSensitivities:
        trust?.allowedSourceSensitivities ??
        registeredHost.pairing?.allowedSourceSensitivities ??
        remoteHost.pairing?.allowedSourceSensitivities,
    },
  };
}
