import type { HostRecord, ProjectDeploymentRecord, ProjectRecord } from "@agent-canvas/shared";
import { createSecretActions } from "./actions";
import { LocalSecretsService } from "./local-secrets-service";

type ProjectSet = {
  projects: ProjectRecord[];
  deployments: ProjectDeploymentRecord[];
};

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

type CreateDaemonSecretActionsOptions = {
  hostId: string;
  refreshProjectSet: () => ProjectSet;
  readProjectSet?: () => ProjectSet;
  assertLocalWritable: (action: string) => void;
  assertLocalPathApproved: (path: string, action: string) => void;
  pairedRemoteHosts: () => HostRecord[];
  fetchSignedJson: FetchSignedJson;
  markHostFetchFailed: (host: HostRecord) => void;
};

export function createDaemonSecretActions({
  hostId,
  refreshProjectSet,
  readProjectSet,
  assertLocalWritable,
  assertLocalPathApproved,
  pairedRemoteHosts,
  fetchSignedJson,
  markHostFetchFailed,
}: CreateDaemonSecretActionsOptions) {
  const localSecrets = new LocalSecretsService({
    hostId,
    refreshProjectSet,
    readProjectSet,
    assertLocalWritable,
    assertLocalPathApproved,
  });
  const secretActions = createSecretActions({
    localHostId: hostId,
    localSecrets,
    pairedRemoteHosts,
    fetchSignedJson,
    markHostFetchFailed,
  });

  return {
    scanLocalDeploymentSecrets: secretActions.scanLocalDeploymentSecrets,
    localSecretsSnapshot: secretActions.localSecretsSnapshot,
    fleetSecrets: secretActions.fleetSecrets,
    ignoreSecretSource: secretActions.ignoreSecretSource,
  };
}
