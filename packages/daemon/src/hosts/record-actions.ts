import type { HostRecord, HostTrustSettings, UpdateHostRequest } from "@agent-canvas/shared";
import { mergeStoredPairingTrust, type TrustRecord } from "../auth/trust";
import { httpError } from "../http";
import { hostDaemonAddress } from "./records";
import {
  deleteHost as deleteHostFromStore,
  listHosts as listHostsFromStore,
  readHost as readHostFromStore,
  persistHost as persistHostToStore,
  type HostStoreDatabase,
} from "./store";
import { updatedHostRecord } from "./updated-host-record";

export function createHostRecordActions({
  db,
  localHostId,
  daemonPublicKey,
  currentHost,
  getTrustRecord,
  persistTrustRecord,
  emitHostStatus,
  now,
}: {
  db: HostStoreDatabase;
  localHostId: string;
  daemonPublicKey: string;
  currentHost: () => HostRecord;
  getTrustRecord: (hostId: string) => TrustRecord | undefined;
  persistTrustRecord: (hostId: string, settings: HostTrustSettings) => void;
  emitHostStatus: (host: HostRecord) => void;
  now: () => string;
}) {
  const normalizeStoredHostTrust = (host: HostRecord): HostRecord => {
    // The local host's trust is whatever `localTrustSettings` computed, not the
    // raw `trusted_daemons` row: that row is the operator's request, and the
    // live record is the daemon's answer to it — roots resolved, clamped to any
    // configured ceiling, daemon-owned roots unioned back in. Merging the row
    // over the live record here would show approved roots the path guard does
    // not honor, which is the same displayed-but-not-enforced trust this module
    // already exists to prevent.
    if (host.id === localHostId) return host;
    const trusted = getTrustRecord(host.id);
    if (trusted) return { ...host, pairing: mergeStoredPairingTrust(host, trusted) };
    if (host.id !== localHostId && host.pairing?.state === "paired" && !host.pairing.publicKey) {
      return { ...host, pairing: { ...host.pairing, state: "unpaired" } };
    }
    return host;
  };

  /**
   * One host, read fresh and normalized, without touching the rest of the fleet.
   *
   * Same trust normalization `listHosts` applies, because a caller that skipped
   * it would see a `paired` remote this daemon actually treats as unpaired. It
   * deliberately does NOT run the duplicate-placeholder repair or the
   * live-local-host substitution: both are properties of the whole list, and
   * neither belongs on a per-frame lookup.
   */
  const getHost = (id: string): HostRecord | undefined => {
    if (id === localHostId) return listHosts().find((host) => host.id === localHostId);
    const stored = readHostFromStore(db, id);
    return stored ? normalizeStoredHostTrust(stored) : undefined;
  };

  const upsertHost = () => {
    const host = currentHost();
    persistHostToStore(db, host, "local");
    return host;
  };

  const persistHost = (host: HostRecord) => {
    persistHostToStore(db, host, "tailscale");
    emitHostStatus(host);
  };

  const deleteHostRecord = (id: string) => {
    deleteHostFromStore(db, id);
  };

  const pruneDuplicateHostPlaceholders = (hosts: HostRecord[]) => {
    const pairedRemoteAddresses = new Set(
      hosts
        .filter((host) => host.id !== localHostId && host.pairing?.state === "paired")
        .map(hostDaemonAddress),
    );
    const placeholderIds = hosts
      .filter(
        (host) =>
          host.id !== localHostId &&
          host.pairing?.state !== "paired" &&
          pairedRemoteAddresses.has(hostDaemonAddress(host)),
      )
      .map((host) => host.id);
    for (const id of placeholderIds) deleteHostRecord(id);
    return placeholderIds.length > 0;
  };

  /**
   * Reading the fleet does not write to it.
   *
   * This used to open with `upsertHost()`, so every one of the forty-odd
   * callers — including the terminal WebSocket upgrade and every session start
   * — wrote a full `hosts` row before it could read one. The write census
   * found it the same way it found the orchestration-credential touch: a write
   * hidden inside a read, invisible in the source because the caller is asking
   * a question.
   *
   * Nothing needed it. The row is created before the server serves, and the
   * heartbeat refreshes it every ten seconds, which is what owns the two
   * fields that actually move. The local record is still returned live rather
   * than as stored, so callers see exactly the record the upsert would have
   * returned — the write is all that is gone.
   */
  const listHosts = () => {
    const hosts = listHostsFromStore(db, localHostId).map(normalizeStoredHostTrust);
    const pruned = pruneDuplicateHostPlaceholders(hosts)
      ? listHostsFromStore(db, localHostId).map(normalizeStoredHostTrust)
      : hosts;
    return withLiveLocalHost(pruned);
  };

  /**
   * Substitutes the live local record for the stored one, in memory.
   *
   * `currentHost()` is the same call the upsert used to make, minus the
   * persist, and it is cheap now that the release metadata behind it is
   * computed once per process rather than by spawning git.
   *
   * The fallback covers the one case the old write genuinely handled: a
   * missing local row. That should not survive boot, and if it somehow does,
   * writing it once here is the repair — not a write on every read.
   */
  const withLiveLocalHost = (hosts: HostRecord[]) => {
    const index = hosts.findIndex((host) => host.id === localHostId);
    if (index < 0) return [upsertHost(), ...hosts];
    const live = normalizeStoredHostTrust(currentHost());
    return hosts.map((host, position) => (position === index ? live : host));
  };

  const updateHost = (id: string, request: UpdateHostRequest) => {
    const existing = listHosts().find((candidate) => candidate.id === id);
    if (!existing) throw httpError(404, `Unknown host: ${id}`);

    const existingTrust = getTrustRecord(existing.id);
    const updated = updatedHostRecord({
      existing,
      request,
      existingTrust,
      localHostId,
      daemonPublicKey,
      timestamp: now(),
    });
    if (updated.shouldPersistTrust) persistTrustRecord(existing.id, updated.trust);

    persistHost(updated.host);
    return { host: updated.host };
  };

  const removeHost = (id: string) => {
    if (id === localHostId) throw httpError(400, "The local host cannot be removed.");
    deleteHostRecord(id);
    return { ok: true, deletedHostId: id };
  };

  return {
    normalizeStoredHostTrust,
    getHost,
    upsertHost,
    persistHost,
    deleteHostRecord,
    pruneDuplicateHostPlaceholders,
    listHosts,
    updateHost,
    removeHost,
  };
}
