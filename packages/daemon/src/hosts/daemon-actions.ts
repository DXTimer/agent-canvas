import type {
  BootstrapHostRequest,
  BootstrapHostResponse,
  CreatePairingTokenResponse,
  HostRecord,
  UpdateHostDaemonRequest,
  UpdateHostDaemonResponse,
} from "@agent-canvas/shared";
import { directDaemonPort } from "@agent-canvas/shared";
import { httpError } from "../http";
import { buildDaemonReleaseArtifact } from "../release";
import { normalizeDaemonAddress } from "./address";
import {
  installDaemonArtifactOverSsh,
  failureAfterRollback,
  waitForRemoteDaemonHealth,
} from "./remote-daemon-installation";
import { remoteRollbackScript } from "./remote-daemon-scripts";
import { buildMacOSHostArtifact } from "./macos-host-release";
import { commandFailureMessage, execSsh, remoteBunCompileTarget } from "./ssh-transport";

export function createHostDaemonActions({
  localHostId,
  listHosts,
  fetchSignedJson,
  assertHostWritable,
  pairWithHost,
  retryHost,
  persistHost,
  deleteHostRecord,
  restartSelf,
}: {
  localHostId: string;
  listHosts: () => HostRecord[];
  fetchSignedJson: <T>(
    host: HostRecord,
    url: string,
    timeoutMs?: number,
    init?: RequestInit,
  ) => Promise<T>;
  assertHostWritable: (host: HostRecord, action: string) => void;
  pairWithHost: (
    address: string,
    token: string,
    trustOverrides?: BootstrapHostRequest["trust"],
  ) => Promise<HostRecord>;
  retryHost: (host: HostRecord) => Promise<unknown>;
  persistHost: (host: HostRecord) => void;
  deleteHostRecord: (id: string) => void;
  restartSelf: () => void;
}) {
  const remoteHostForDaemonAction = (id: string, localHostMessage: string) => {
    const existing = listHosts().find((candidate) => candidate.id === id);
    if (!existing) throw httpError(404, `Unknown host: ${id}`);
    if (existing.id === localHostId || existing.reachableVia === "local") {
      throw httpError(400, localHostMessage);
    }
    return existing;
  };

  const bootstrapHost = async (
    id: string,
    request: BootstrapHostRequest,
  ): Promise<BootstrapHostResponse> => {
    const existing = remoteHostForDaemonAction(
      id,
      "The local host is already running this daemon and cannot be bootstrapped over SSH.",
    );
    const address = normalizeDaemonAddress(request.address || existing.address);
    let target: string;
    try {
      target = remoteBunCompileTarget(request, address);
    } catch (error) {
      throw httpError(400, `SSH target detection failed: ${commandFailureMessage(error)}`);
    }
    const { release, artifactPath } = buildDaemonReleaseArtifact(target);
    const macOSHostArtifactPath = buildMacOSHostArtifact(target, release);
    await installDaemonArtifactOverSsh(
      request,
      address,
      artifactPath,
      release,
      macOSHostArtifactPath,
    );
    await waitForRemoteDaemonHealth(address);
    let token: CreatePairingTokenResponse;
    try {
      token = JSON.parse(
        execSsh(
          request,
          address,
          "curl -fsS -X POST http://127.0.0.1:43187/api/pairing/token",
          10_000,
        ),
      ) as CreatePairingTokenResponse;
    } catch (error) {
      throw httpError(502, `Remote pairing token creation failed: ${commandFailureMessage(error)}`);
    }
    const host = await pairWithHost(address, token.token, request.trust);
    if (host.id !== existing.id) deleteHostRecord(existing.id);
    const releasedHost = { ...host, release: host.release ?? release };
    persistHost(releasedHost);
    return { host: releasedHost, release };
  };

  const updateHostDaemon = async (
    id: string,
    request: UpdateHostDaemonRequest,
  ): Promise<UpdateHostDaemonResponse> => {
    const existing = remoteHostForDaemonAction(
      id,
      "The local host daemon is updated by restarting the local dev environment.",
    );
    let target: string;
    try {
      target = remoteBunCompileTarget(request, existing.address);
    } catch (error) {
      throw httpError(400, `SSH target detection failed: ${commandFailureMessage(error)}`);
    }
    const { release, artifactPath } = buildDaemonReleaseArtifact(target);
    const macOSHostArtifactPath = buildMacOSHostArtifact(target, release);
    // Updates retain a direct host's listener when the caller omits the port.
    // Falling back to the bootstrap default changes the listener but leaves
    // health checks and the stored host address pointing at the old port.
    const updateRequest = {
      ...request,
      daemonPort: request.daemonPort ?? directDaemonPort(existing.address),
    };
    try {
      await installDaemonArtifactOverSsh(
        updateRequest,
        existing.address,
        artifactPath,
        release,
        macOSHostArtifactPath,
      );
      await waitForRemoteDaemonHealth(existing.address);
    } catch (error) {
      throw await failureAfterRollback({
        hostName: existing.name,
        failure: error,
        rollback: () =>
          execSsh(request, existing.address, remoteRollbackScript(request.installDir), 60_000),
        // Shorter than the forward wait: this daemon has run here before, so it
        // either starts promptly or is not going to.
        waitForHealth: () => waitForRemoteDaemonHealth(existing.address, 20_000),
      });
    }
    await retryHost(existing);
    const updated = listHosts().find((candidate) => candidate.id === id) ?? existing;
    const host = { ...updated, release: updated.release ?? release };
    persistHost(host);
    return { host, release };
  };

  const restartLocalDaemon = () => {
    restartSelf();
    return { accepted: true as const, hostId: localHostId };
  };

  const restartHostDaemon = async (id: string) => {
    const existing = remoteHostForDaemonAction(
      id,
      "The local daemon must be restarted by its process supervisor.",
    );
    assertHostWritable(existing, "Restart daemon");
    await fetchSignedJson(existing, `${existing.address}/api/host/restart-daemon`, 5_000, {
      method: "POST",
    });
    return { accepted: true as const, hostId: id };
  };

  return { bootstrapHost, updateHostDaemon, restartLocalDaemon, restartHostDaemon };
}
