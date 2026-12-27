import type { HostRecord, UpdateHostRequest } from "@agent-canvas/shared";
import { normalizeTrustSettings, type TrustRecord } from "../auth/trust";
import { normalizeDaemonAddress } from "./address";

export function updatedHostRecord({
  existing,
  request,
  existingTrust,
  localHostId,
  daemonPublicKey,
  timestamp,
}: {
  existing: HostRecord;
  request: UpdateHostRequest;
  existingTrust?: TrustRecord;
  localHostId: string;
  daemonPublicKey: string;
  timestamp: string;
}) {
  const address = request.address?.trim()
    ? normalizeDaemonAddress(request.address)
    : existing.address;
  const trustSource = existingTrust ?? {
    publicKey: existing.pairing?.publicKey ?? daemonPublicKey,
    pairedAt: existing.pairing?.pairedAt ?? timestamp,
    approvedRoots: existing.pairing?.approvedRoots,
    allowedRuntimeAdapters: existing.pairing?.allowedRuntimeAdapters,
    terminalPermission: existing.pairing?.terminalPermission,
    readOnly: existing.pairing?.readOnly,
    allowedSourceSensitivities: existing.pairing?.allowedSourceSensitivities,
  };
  const trust = normalizeTrustSettings(trustSource.publicKey, {
    pairedAt: trustSource.pairedAt,
    approvedRoots: trustSource.approvedRoots,
    allowedRuntimeAdapters: trustSource.allowedRuntimeAdapters,
    terminalPermission: trustSource.terminalPermission,
    readOnly: trustSource.readOnly,
    allowedSourceSensitivities: trustSource.allowedSourceSensitivities,
    ...request.trust,
  });
  const host: HostRecord = {
    ...existing,
    address,
    pairing: {
      state:
        existing.pairing?.state === "unpaired" || existing.pairing?.state === "pairing"
          ? existing.pairing.state
          : "paired",
      lastSeen: existing.pairing?.lastSeen ?? existing.lastSeen,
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
  return {
    host,
    trust,
    shouldPersistTrust:
      existing.id === localHostId || !!existingTrust || existing.pairing?.state === "paired",
  };
}
