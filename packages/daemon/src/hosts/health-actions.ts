import type { HostRecord, TestConnectionResponse } from "@agent-canvas/shared";
import type { TrustRecord } from "../auth/trust";
import {
  hostAfterFailedHeartbeat as hostAfterFailedHeartbeatWithTrust,
  hostAfterSuccessfulHeartbeat,
} from "./heartbeat";
import { remoteHostRecord, testHostAddress } from "./remote-discovery";

export function createHostHealthActions({
  currentHostId,
  offlineMs,
  listHosts,
  persistHost,
  getTrustRecord,
  upsertHost,
  emitHostStatus,
  now,
}: {
  currentHostId: string;
  offlineMs: number;
  listHosts: () => HostRecord[];
  persistHost: (host: HostRecord) => void;
  getTrustRecord: (hostId: string) => TrustRecord | undefined;
  upsertHost: () => HostRecord;
  emitHostStatus: (host: HostRecord) => void;
  now: () => string;
}) {
  let heartbeatRunning = false;

  const hostAfterFailedHeartbeat = (hostToRetry: HostRecord, timestamp: string): HostRecord =>
    hostAfterFailedHeartbeatWithTrust(
      hostToRetry,
      timestamp,
      getTrustRecord(hostToRetry.id),
      offlineMs,
    );

  const retryHost = async (hostToRetry: HostRecord): Promise<TestConnectionResponse> => {
    let result = await testHostAddress(hostToRetry.address);
    const timestamp = now();
    const remote = result.ok ? await remoteHostRecord(hostToRetry.address) : null;
    if (remote && remote.id !== hostToRetry.id) {
      result = {
        ok: false,
        detail: `Daemon at ${hostToRetry.address} identified as ${remote.name} (${remote.id}), expected ${hostToRetry.name} (${hostToRetry.id}).`,
      };
      persistHost(hostAfterFailedHeartbeat(hostToRetry, timestamp));
      return result;
    }
    const existingTrust = getTrustRecord(hostToRetry.id);
    persistHost(
      remote
        ? hostAfterSuccessfulHeartbeat(hostToRetry, remote, timestamp, existingTrust)
        : hostAfterFailedHeartbeat(hostToRetry, timestamp),
    );
    return result;
  };

  const heartbeatSelf = () => {
    emitHostStatus(upsertHost());
  };

  const heartbeatRemotes = async () => {
    if (heartbeatRunning) return;
    heartbeatRunning = true;
    try {
      const remotes = listHosts().filter(
        (host) =>
          host.id !== currentHostId &&
          host.pairing?.state !== "unpaired" &&
          host.pairing?.state !== "pairing",
      );
      for (const host of remotes) {
        await retryHost(host);
      }
    } finally {
      heartbeatRunning = false;
    }
  };

  return { hostAfterFailedHeartbeat, retryHost, heartbeatSelf, heartbeatRemotes };
}
