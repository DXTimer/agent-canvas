import type { HostRecord } from "@agent-canvas/shared";
import type { TrustRecord } from "../auth/trust";

export function hostAfterSuccessfulHeartbeat(
  hostToRetry: HostRecord,
  remote: HostRecord,
  timestamp: string,
  trust: TrustRecord | undefined,
): HostRecord {
  return {
    ...hostToRetry,
    ...remote,
    status: "online",
    lastSeen: timestamp,
    pairing: {
      state: "paired",
      lastSeen: timestamp,
      address: hostToRetry.address,
      publicKey: trust?.publicKey ?? hostToRetry.pairing?.publicKey,
      pairedAt: trust?.pairedAt ?? hostToRetry.pairing?.pairedAt,
      approvedRoots: trust?.approvedRoots ?? hostToRetry.pairing?.approvedRoots,
      allowedRuntimeAdapters:
        trust?.allowedRuntimeAdapters ?? hostToRetry.pairing?.allowedRuntimeAdapters,
      terminalPermission: trust?.terminalPermission ?? hostToRetry.pairing?.terminalPermission,
      readOnly: trust?.readOnly ?? hostToRetry.pairing?.readOnly,
      allowedSourceSensitivities:
        trust?.allowedSourceSensitivities ?? hostToRetry.pairing?.allowedSourceSensitivities,
    },
  };
}

export function hostAfterFailedHeartbeat(
  hostToRetry: HostRecord,
  timestamp: string,
  trust: TrustRecord | undefined,
  hostOfflineMs: number,
): HostRecord {
  const lastSuccessfulSeen = hostToRetry.pairing?.lastSeen ?? hostToRetry.lastSeen;
  const ageMs = Date.parse(timestamp) - Date.parse(lastSuccessfulSeen);
  const wasPaired = hostToRetry.pairing?.state === "paired";
  const pairingTrust = {
    publicKey: trust?.publicKey ?? hostToRetry.pairing?.publicKey,
    pairedAt: trust?.pairedAt ?? hostToRetry.pairing?.pairedAt,
    approvedRoots: trust?.approvedRoots ?? hostToRetry.pairing?.approvedRoots,
    allowedRuntimeAdapters:
      trust?.allowedRuntimeAdapters ?? hostToRetry.pairing?.allowedRuntimeAdapters,
    terminalPermission: trust?.terminalPermission ?? hostToRetry.pairing?.terminalPermission,
    readOnly: trust?.readOnly ?? hostToRetry.pairing?.readOnly,
    allowedSourceSensitivities:
      trust?.allowedSourceSensitivities ?? hostToRetry.pairing?.allowedSourceSensitivities,
  };
  if (wasPaired && Number.isFinite(ageMs) && ageMs < hostOfflineMs) {
    return {
      ...hostToRetry,
      status: "online",
      pairing: {
        state: "paired",
        lastSeen: lastSuccessfulSeen,
        address: hostToRetry.address,
        ...pairingTrust,
      },
    };
  }
  return {
    ...hostToRetry,
    status: "offline",
    pairing: {
      state: "error",
      lastSeen: lastSuccessfulSeen,
      address: hostToRetry.address,
      ...pairingTrust,
    },
  };
}
