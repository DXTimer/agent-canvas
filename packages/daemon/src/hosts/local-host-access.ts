import { randomUUID } from "node:crypto";
import os from "node:os";
import type {
  HostRecord,
  HostResources,
  HostTrustSettings,
  RuntimeAdapter,
} from "@agent-canvas/shared";
import { signedRequestHeaders as signedRequestHeadersWithKey } from "../auth/signed-requests";
import {
  assertHostWritable as assertHostWritableWithPolicy,
  assertPathApprovedForHost as assertPathApprovedForHostWithPolicy,
  assertRuntimeAllowed as assertRuntimeAllowedWithPolicy,
  assertTerminalAllowed as assertTerminalAllowedWithPolicy,
  defaultTrustSettings,
  type TrustRecord,
} from "../auth/trust";
import {
  getTrustRecord as getTrustRecordFromStore,
  persistTrustRecord as persistTrustRecordToStore,
} from "../auth/trust-store";
import { daemonVersion, resolveRootPath } from "../config";
import { fetchJson } from "../http-client";
import { reportedReleaseMetadata } from "../release";
import { detectCapabilities } from "../system/capabilities";
import { now as defaultNow } from "../system/ids";
import { currentHostRecord } from "./current-host-record";
import { hostResources } from "./resources";

type LocalHostStatement = {
  get<T = Record<string, never>>(...params: unknown[]): T;
  run(...params: unknown[]): unknown;
};

type LocalHostDatabase = {
  prepare(sql: string): LocalHostStatement;
};

type DaemonIdentity = {
  publicKey: string;
  privateKey: string;
};

export function createLocalHostAccess({
  db,
  hostId,
  dataDir,
  bindHost,
  port,
  daemonIdentity,
  localHostRecord,
  approvedRootsCeiling,
  alwaysApprovedRoots = [],
  now = defaultNow,
}: {
  db: LocalHostDatabase;
  hostId: string;
  dataDir: string;
  bindHost: string;
  port: number;
  daemonIdentity: DaemonIdentity;
  localHostRecord: () => HostRecord;
  /**
   * A hard ceiling from the daemon's launch environment, or `undefined` for no
   * ceiling. See `allowedRootsCeiling` in `../config`.
   */
  approvedRootsCeiling?: string[];
  /** Daemon-owned roots that stay approved no matter what the record says. */
  alwaysApprovedRoots?: string[];
  now?: () => string;
}) {
  const getTrustRecord = (hostIdToFind: string): TrustRecord | undefined =>
    getTrustRecordFromStore(db, hostIdToFind);

  const persistTrustRecord = (hostIdToTrust: string, settings: HostTrustSettings) => {
    persistTrustRecordToStore(db, hostIdToTrust, settings, now());
  };

  const assertHostWritable = (host: HostRecord, action: string) => {
    assertHostWritableWithPolicy(host, action, hostId);
  };

  const assertLocalWritable = (action: string) => {
    assertHostWritable(localHostRecord(), action);
  };

  const assertRuntimeAllowed = (host: HostRecord, adapter: RuntimeAdapter) => {
    assertRuntimeAllowedWithPolicy(host, adapter, hostId);
  };

  const assertTerminalAllowed = (host: HostRecord, action: string) => {
    assertTerminalAllowedWithPolicy(host, action, hostId);
  };

  const assertPathApprovedForHost = (host: HostRecord, path: string, action: string) => {
    assertPathApprovedForHostWithPolicy(host, path, action, hostId);
  };

  const assertLocalPathApproved = (path: string, action: string) => {
    assertPathApprovedForHost(localHostRecord(), path, action);
  };

  const resourcesForHost = (id: string): HostResources => {
    const activeSessions = (
      db
        .prepare(
          "SELECT COUNT(*) as count FROM sessions WHERE host_id = ? AND status IN ('queued', 'starting', 'running', 'needs_attention')",
        )
        .get(id) as { count: number }
    ).count;
    return hostResources(dataDir, activeSessions);
  };

  /**
   * The local host's effective trust, honoring what an operator actually
   * persisted.
   *
   * This previously always synthesized defaults, which made the local host
   * permanently writable no matter what `trusted_daemons` held: the fleet list
   * would display the host as read-only while every local mutation still
   * succeeded, because `assertLocalWritable` reads this record. Trust that is
   * displayed but not enforced is worse than no trust setting at all.
   *
   * Two deliberate constraints:
   *  - `publicKey` always comes from the running daemon identity, never the
   *    stored PEM; the live process is authoritative about its own key.
   *  - `approvedRoots` is clamped to `approvedRootsCeiling` when a launch
   *    environment set one, and daemon-owned roots are always unioned back in.
   *    With no ceiling configured the persisted list wins outright, including
   *    roots the daemon did not boot with: approved roots decide which projects
   *    can be added, so the fleet UI has to be able to widen them without a
   *    restart.
   */
  const effectiveApprovedRoots = (roots: string[]) => {
    const normalized = roots.filter((root) => root.trim()).map(resolveRootPath);
    const clamped = approvedRootsCeiling
      ? normalized.filter((root) => approvedRootsCeiling.includes(root))
      : normalized;
    return [...new Set([...clamped, ...alwaysApprovedRoots])];
  };

  const localTrustSettings = (timestamp: string): HostTrustSettings => {
    const defaults = defaultTrustSettings(daemonIdentity.publicKey, timestamp);
    const persisted = getTrustRecord(hostId);
    if (!persisted) return defaults;
    return {
      publicKey: daemonIdentity.publicKey,
      pairedAt: persisted.pairedAt || defaults.pairedAt,
      approvedRoots: effectiveApprovedRoots(persisted.approvedRoots),
      allowedRuntimeAdapters: persisted.allowedRuntimeAdapters,
      terminalPermission: persisted.terminalPermission,
      readOnly: persisted.readOnly,
      allowedSourceSensitivities: persisted.allowedSourceSensitivities,
    };
  };

  /**
   * The local host's approved roots as of RIGHT NOW.
   *
   * Read through a call, never captured into a module-level array: the roots
   * change when an operator saves the fleet edit dialog, and every consumer
   * that decides what may be scanned or written has to see that on the next
   * request rather than the next daemon start.
   */
  const localApprovedRoots = (): string[] => localTrustSettings(now()).approvedRoots;

  const currentHost = (): HostRecord => {
    const timestamp = now();
    const trust = localTrustSettings(timestamp);
    const advertisedHost = process.env.AGENT_CANVAS_TAILNET_BIND_HOST ?? bindHost;
    return currentHostRecord({
      hostId,
      name: os.hostname(),
      address: `http://${advertisedHost.includes(":") ? `[${advertisedHost}]` : advertisedHost}:${port}`,
      daemonVersion,
      capabilities: detectCapabilities(),
      resources: resourcesForHost(hostId),
      release: reportedReleaseMetadata(),
      trust,
      timestamp,
    });
  };

  const signedRequestHeaders = (targetUrl: string, init: RequestInit = {}) =>
    signedRequestHeadersWithKey({
      targetUrl,
      init,
      hostId,
      privateKey: daemonIdentity.privateKey,
      timestamp: now(),
      nonce: randomUUID(),
    });

  const fetchSignedJson = <T>(
    host: HostRecord,
    url: string,
    timeoutMs = 2_500,
    init: RequestInit = {},
  ): Promise<T> => {
    const shouldSign = Boolean(host.pairing?.pairedAt && getTrustRecord(host.id));
    return fetchJson<T>(url, timeoutMs, {
      ...init,
      headers: shouldSign ? signedRequestHeaders(url, init) : init.headers,
    });
  };

  return {
    getTrustRecord,
    persistTrustRecord,
    assertHostWritable,
    assertLocalWritable,
    assertRuntimeAllowed,
    assertTerminalAllowed,
    assertPathApprovedForHost,
    assertLocalPathApproved,
    resourcesForHost,
    currentHost,
    localApprovedRoots,
    signedRequestHeaders,
    fetchSignedJson,
  };
}
