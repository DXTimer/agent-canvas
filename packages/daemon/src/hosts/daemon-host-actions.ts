import type { HostRecord, HostTrustSettings, RuntimeAdapter } from "@agent-canvas/shared";
import { loadDaemonIdentity } from "../auth/identity";
import { signPayload } from "../auth/signing";
import { httpError } from "../http";
import { allowedRootsCeiling, alwaysApprovedRoots, resolveRootPath } from "../config";
import { createHostDaemonActions } from "./daemon-actions";
import { createHostHealthActions } from "./health-actions";
import { createLocalHostAccess } from "./local-host-access";
import { createHostPairingActions } from "./pairing-actions";
import { createHostRecordActions } from "./record-actions";

type HostActionDatabaseStatement = {
  get<T = Record<string, never>>(...params: unknown[]): T;
  all<T = Record<string, never>>(...params: unknown[]): T[];
  run(...params: unknown[]): unknown;
};

type HostActionDatabase = {
  prepare(sql: string): HostActionDatabaseStatement;
};

type CreateDaemonHostActionsOptions = {
  db: HostActionDatabase;
  hostId: string;
  dataDir: string;
  bindHost: string;
  port: number;
  offlineMs: number;
  emitHostStatus: (host: HostRecord) => void;
  now: () => string;
  restartSelf: () => void;
};

export function createDaemonHostActions({
  db,
  hostId,
  dataDir,
  bindHost,
  port,
  offlineMs,
  emitHostStatus,
  now,
  restartSelf,
}: CreateDaemonHostActionsOptions) {
  const daemonIdentity = loadDaemonIdentity();
  const localHostAccess = createLocalHostAccess({
    db,
    hostId,
    dataDir,
    bindHost,
    port,
    daemonIdentity,
    localHostRecord: () => upsertHost(),
    approvedRootsCeiling: allowedRootsCeiling,
    alwaysApprovedRoots,
    now,
  });

  function getTrustRecord(hostIdToFind: string) {
    return localHostAccess.getTrustRecord(hostIdToFind);
  }

  function persistTrustRecord(hostIdToTrust: string, settings: HostTrustSettings) {
    localHostAccess.persistTrustRecord(hostIdToTrust, settings);
  }

  function assertHostWritable(host: HostRecord, action: string) {
    localHostAccess.assertHostWritable(host, action);
  }

  function assertLocalWritable(action: string) {
    assertDesktopWritable();
    localHostAccess.assertLocalWritable(action);
  }

  function assertRuntimeAllowed(host: HostRecord, adapter: RuntimeAdapter) {
    localHostAccess.assertRuntimeAllowed(host, adapter);
  }

  function assertTerminalAllowed(host: HostRecord, action: string) {
    localHostAccess.assertTerminalAllowed(host, action);
  }

  function assertPathApprovedForHost(host: HostRecord, path: string, action: string) {
    localHostAccess.assertPathApprovedForHost(host, path, action);
  }

  function assertLocalPathApproved(path: string, action: string) {
    localHostAccess.assertLocalPathApproved(path, action);
  }

  function currentHost(): HostRecord {
    return localHostAccess.currentHost();
  }

  /**
   * Read per request, never cached: an operator editing the controller host's
   * approved roots must take effect without a daemon restart.
   */
  function localApprovedRoots(): string[] {
    return localHostAccess.localApprovedRoots();
  }

  function upsertHost() {
    return hostRecordActions.upsertHost();
  }

  function listHosts() {
    return hostRecordActions.listHosts();
  }

  /** One host, read fresh and normalized, without reading the whole fleet. */
  function getHost(id: string) {
    return hostRecordActions.getHost(id);
  }

  function fetchSignedJson<T>(
    host: HostRecord,
    url: string,
    timeoutMs = 2_500,
    init: RequestInit = {},
  ): Promise<T> {
    return localHostAccess.fetchSignedJson(host, url, timeoutMs, init);
  }

  function signedRequestHeaders(targetUrl: string, init: RequestInit = {}) {
    return localHostAccess.signedRequestHeaders(targetUrl, init);
  }

  function createPairingToken(ttlMs = 5 * 60_000) {
    return hostPairingActions.createToken(ttlMs);
  }

  function identityResponse() {
    return hostPairingActions.identityResponse();
  }

  const completePairing: typeof hostPairingActions.completePairing = (request, incomingRequest) => {
    return hostPairingActions.completePairing(request, incomingRequest);
  };

  const pairWithHost: typeof hostPairingActions.pairWithHost = (address, token, trustOverrides) => {
    return hostPairingActions.pairWithHost(address, token, trustOverrides);
  };

  function persistHost(host: HostRecord) {
    hostRecordActions.persistHost(host);
  }

  function deleteHostRecord(id: string) {
    hostRecordActions.deleteHostRecord(id);
  }

  const registerHost: typeof hostPairingActions.registerHost = (request) => {
    return hostPairingActions.registerHost(request);
  };

  function retryHost(hostToRetry: HostRecord) {
    return hostHealthActions.retryHost(hostToRetry);
  }

  const updateHost: typeof hostRecordActions.updateHost = (id, request) => {
    // Refuse rather than clamp. `localTrustSettings` drops roots above the
    // launch-environment ceiling when it reads, so accepting the write would
    // store a root, answer the reload without it, and leave the operator with
    // no account of where it went.
    const ceiling = allowedRootsCeiling;
    if (id === hostId && ceiling && request.trust?.approvedRoots) {
      const rejected = request.trust.approvedRoots
        .filter((root) => root.trim())
        .map(resolveRootPath)
        .filter((root) => !ceiling.includes(root));
      if (rejected.length) {
        throw httpError(
          403,
          `AGENT_CANVAS_ALLOWED_ROOTS pins this daemon's filesystem reach; these roots are outside it: ${rejected.join(", ")}`,
        );
      }
    }
    return hostRecordActions.updateHost(id, request);
  };

  const bootstrapHost: typeof hostDaemonActions.bootstrapHost = (id, request) => {
    return hostDaemonActions.bootstrapHost(id, request);
  };

  const updateHostDaemon: typeof hostDaemonActions.updateHostDaemon = (id, request) => {
    return hostDaemonActions.updateHostDaemon(id, request);
  };

  const restartLocalDaemon: typeof hostDaemonActions.restartLocalDaemon = () => {
    return hostDaemonActions.restartLocalDaemon();
  };

  const restartHostDaemon: typeof hostDaemonActions.restartHostDaemon = (id) => {
    return hostDaemonActions.restartHostDaemon(id);
  };

  function removeHost(id: string) {
    return hostRecordActions.removeHost(id);
  }

  function heartbeatSelf() {
    hostHealthActions.heartbeatSelf();
  }

  function heartbeatRemotes() {
    return hostHealthActions.heartbeatRemotes();
  }

  const hostRecordActions = createHostRecordActions({
    db,
    localHostId: hostId,
    daemonPublicKey: daemonIdentity.publicKey,
    currentHost,
    getTrustRecord,
    persistTrustRecord,
    emitHostStatus,
    now,
  });
  const hostPairingActions = createHostPairingActions({
    db,
    hostId,
    daemonIdentity,
    upsertHost,
    persistHost,
    persistTrustRecord,
    now,
  });
  const hostHealthActions = createHostHealthActions({
    currentHostId: hostId,
    offlineMs,
    listHosts,
    persistHost,
    getTrustRecord,
    upsertHost,
    emitHostStatus,
    now,
  });
  const hostDaemonActions = createHostDaemonActions({
    localHostId: hostId,
    listHosts,
    fetchSignedJson,
    assertHostWritable,
    pairWithHost,
    retryHost,
    persistHost,
    deleteHostRecord,
    restartSelf,
  });

  return {
    signHostPayload: (payload: string) => signPayload(daemonIdentity.privateKey, payload),
    getTrustRecord,
    persistTrustRecord,
    assertHostWritable,
    assertLocalWritable,
    assertRuntimeAllowed,
    assertTerminalAllowed,
    assertPathApprovedForHost,
    assertLocalPathApproved,
    currentHost,
    localApprovedRoots,
    upsertHost,
    getHost,
    listHosts,
    fetchSignedJson,
    signedRequestHeaders,
    createPairingToken,
    identityResponse,
    completePairing,
    pairWithHost,
    persistHost,
    deleteHostRecord,
    registerHost,
    retryHost,
    updateHost,
    bootstrapHost,
    updateHostDaemon,
    restartLocalDaemon,
    restartHostDaemon,
    removeHost,
    heartbeatSelf,
    heartbeatRemotes,
  };
}
import { assertDesktopWritable } from "../desktop-maintenance";
