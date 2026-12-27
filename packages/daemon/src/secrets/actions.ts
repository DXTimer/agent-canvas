import type {
  FleetReadMeta,
  HostRecord,
  IgnoreSecretSourceResponse,
  ProjectDeploymentRecord,
  ProjectRecord,
  SecretsSnapshotResponse,
} from "@agent-canvas/shared";
import { uniqById } from "../system/collections";
import { fanOutToFleet, type FetchSignedJson } from "../hosts/fleet-fan-out";
import type { LocalSecretsService } from "./local-secrets-service";

export function createSecretActions({
  localHostId,
  localSecrets,
  pairedRemoteHosts,
  fetchSignedJson,
  markHostFetchFailed,
}: {
  localHostId: string;
  localSecrets: LocalSecretsService;
  pairedRemoteHosts: () => HostRecord[];
  fetchSignedJson: FetchSignedJson;
  markHostFetchFailed: (host: HostRecord) => void;
}) {
  const scanLocalDeploymentSecrets = (
    projects: ProjectRecord[],
    deployments: ProjectDeploymentRecord[],
  ): SecretsSnapshotResponse => localSecrets.scan(projects, deployments);

  const localSecretsSnapshot = (force = false) => localSecrets.snapshot(force);

  const fleetSecrets = async (
    projects?: ProjectRecord[],
    deployments?: ProjectDeploymentRecord[],
  ): Promise<SecretsSnapshotResponse & FleetReadMeta> => {
    const local =
      projects && deployments
        ? scanLocalDeploymentSecrets(projects, deployments)
        : localSecretsSnapshot().secrets;
    const { results, partial, failures } = await fanOutToFleet({
      remoteHosts: pairedRemoteHosts(),
      onHostFailure: markHostFetchFailed,
      fetch: (host) =>
        fetchSignedJson<SecretsSnapshotResponse>(host, `${host.address}/api/secrets?scope=local`),
    });
    const remoteSecretSets = results.map(({ value }) => value);
    return {
      sources: uniqById(local.sources.concat(remoteSecretSets.flatMap((remote) => remote.sources))),
      keys: uniqById(local.keys.concat(remoteSecretSets.flatMap((remote) => remote.keys))),
      partial,
      failures,
    };
  };

  const ignoreSecretSource = (sourceId: string): IgnoreSecretSourceResponse =>
    localSecrets.ignoreSource(sourceId);

  return {
    scanLocalDeploymentSecrets,
    localSecretsSnapshot,
    fleetSecrets,
    ignoreSecretSource,
  };
}
