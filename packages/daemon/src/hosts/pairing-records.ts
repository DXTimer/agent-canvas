import type { HostRecord, HostTrustSettings } from "@agent-canvas/shared";
import { trustPairing } from "../auth/trust";
import { now } from "../system/ids";

export function hostForPairing(
  host: HostRecord,
  address: string,
  trust: HostTrustSettings,
): HostRecord {
  return {
    ...host,
    address,
    status: "online",
    lastSeen: now(),
    pairing: trustPairing(address, trust),
  };
}
