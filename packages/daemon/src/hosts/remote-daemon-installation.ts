import type {
  BootstrapHostRequest,
  DaemonReleaseMetadata,
  UpdateHostDaemonRequest,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { fetchJson } from "../http-client";
import { normalizeDaemonAddress } from "./address";
import {
  remoteInstallDir,
  remoteInstallDirAssignment,
  remoteServiceScript,
} from "./remote-daemon-scripts";
import { commandFailureMessage, execSsh, scpToRemote } from "./ssh-transport";

export async function waitForRemoteDaemonHealth(address: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const health = await fetchJson<{ ok?: boolean; release?: DaemonReleaseMetadata }>(
        `${normalizeDaemonAddress(address)}/health`,
        2_000,
      );
      if (health.ok) return health;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));
  }
  throw httpError(502, `Remote daemon did not become healthy: ${lastError || address}`);
}

export async function installDaemonArtifactOverSsh(
  request: BootstrapHostRequest | UpdateHostDaemonRequest,
  address: string,
  artifactPath: string,
  release: DaemonReleaseMetadata,
  macOSHostArtifactPath?: string,
) {
  const installDir = remoteInstallDir(request.installDir);
  try {
    execSsh(
      request,
      address,
      `install_dir=${remoteInstallDirAssignment(request.installDir)}; mkdir -p "$install_dir/tmp"`,
    );
  } catch (error) {
    throw httpError(400, `SSH prepare failed: ${commandFailureMessage(error)}`);
  }
  try {
    await scpToRemote(request, address, artifactPath, `${installDir}/tmp/agent-canvas-daemon.tgz`);
    if (macOSHostArtifactPath) {
      await scpToRemote(
        request,
        address,
        macOSHostArtifactPath,
        `${installDir}/tmp/agent-canvas-host.zip`,
      );
    }
  } catch (error) {
    throw httpError(400, `SSH upload failed: ${commandFailureMessage(error)}`);
  }
  try {
    execSsh(
      request,
      address,
      remoteServiceScript(release, request, "", {
        macOSHostApp: Boolean(macOSHostArtifactPath),
      }),
      180_000,
    );
  } catch (error) {
    throw httpError(400, `Remote service setup failed: ${commandFailureMessage(error)}`);
  }
}

/**
 * Decides what a failed update actually did to the host.
 *
 * Rolling back restores the executable. It cannot restore the database, and the
 * daemon runs migrations before most of the things that can go wrong — so a new
 * release that migrates and then dies leaves the previous release facing a
 * schema it refuses to open. The host is not reverted, it is down, and the two
 * need to read differently: reporting the original "did not become healthy"
 * alone describes a host that is fine, which is the reading that cost a real
 * afternoon on a Mac mini.
 *
 * So the restored daemon is held to the same standard as the new one. If it
 * comes back, the original failure is the whole story. If it does not, the
 * error says so and names the one cause that cannot be fixed by rolling back
 * again.
 */
export async function failureAfterRollback({
  hostName,
  failure,
  rollback,
  waitForHealth,
}: {
  hostName: string;
  failure: unknown;
  rollback: () => void;
  waitForHealth: () => Promise<unknown>;
}): Promise<unknown> {
  try {
    rollback();
    await waitForHealth();
    return failure;
  } catch {
    const detail = failure instanceof Error ? failure.message : String(failure);
    return httpError(
      502,
      `Update failed and the rolled-back daemon did not come back up: ${hostName} is down. ` +
        `The update failed with: ${detail}. Check the daemon log on the host — if it reports ` +
        `unknown migration ids, the new release migrated the database before it failed and the ` +
        `previous release can no longer open it, so the way out is forward, not back.`,
    );
  }
}
