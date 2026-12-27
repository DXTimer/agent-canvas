import type {
  AttentionItemRecord,
  CanvasFrameRecord,
  CanvasLinkRecord,
  CanvasNodeRecord,
  CanvasRecord,
  FilesystemContextRecord,
  GitHubPullRequestRecord,
  HostRecord,
  NormalizedEventRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
  ProviderInstanceRecord,
  SecretsSnapshotResponse,
  SessionLaunchOperation,
  SessionRecord,
  SessionPullRequestRecord,
  WorkspaceCleanupOperation,
  SnapshotResponse,
} from "@agent-canvas/shared";
import { uniqueProviderInstances, reconcileSessionPlacements } from "@agent-canvas/shared";
import type { TrustRecord } from "../auth/trust";
import { createFleetAccess } from "../hosts/fleet-access";
import { fanOutToFleet, type FleetFanOutResult } from "../hosts/fleet-fan-out";
import { controllerReachableHost } from "../hosts/reachable-host";
import { mergeProjectSets } from "../projects/fleet-records";
import { uniqById } from "../system/collections";

type RemoteSnapshot = { registeredHost: HostRecord; snapshot: SnapshotResponse };

export const SNAPSHOT_EVENT_CAP_PER_SESSION = 100;

export function createSnapshotActions({
  localHostId,
  fetchSnapshot,
  persistHost,
  getTrustRecord,
  upsertHost,
  listHosts,
  refreshContexts,
  refreshProjects,
  listSessions,
  listSessionLaunches = () => [],
  listWorkspaceCleanups = () => [],
  listSnapshotEvents,
  listProviderInstances,
  listPullRequests = () => [],
  listSessionPullRequests = () => [],
  localSecretsSnapshot,
  listAttention,
  listCanvases,
  listCanvasNodes,
  listCanvasLinks,
  listCanvasFrames,
}: {
  localHostId: string;
  fetchSnapshot: (host: HostRecord) => Promise<SnapshotResponse>;
  persistHost: (host: HostRecord) => void;
  getTrustRecord: (hostId: string) => TrustRecord | undefined;
  upsertHost: () => HostRecord;
  listHosts: () => HostRecord[];
  refreshContexts: () => FilesystemContextRecord[];
  refreshProjects: (contexts: FilesystemContextRecord[]) => {
    projects: ProjectRecord[];
    deployments: ProjectDeploymentRecord[];
  };
  listSessions: () => SessionRecord[];
  listSessionLaunches?: () => SessionLaunchOperation[];
  listWorkspaceCleanups?: () => WorkspaceCleanupOperation[];
  listSnapshotEvents: (sessionIds: string[]) => NormalizedEventRecord[];
  listProviderInstances: () => ProviderInstanceRecord[];
  listPullRequests?: () => GitHubPullRequestRecord[];
  listSessionPullRequests?: () => SessionPullRequestRecord[];
  localSecretsSnapshot: () => SecretsSnapshotResponse;
  listAttention: () => AttentionItemRecord[];
  listCanvases: () => CanvasRecord[];
  listCanvasNodes: () => CanvasNodeRecord[];
  listCanvasLinks: () => CanvasLinkRecord[];
  listCanvasFrames: () => CanvasFrameRecord[];
}) {
  // The one fleet-membership demotion primitive, shared with every other
  // fan-out (it preserves the trust metadata the old inline copy here dropped).
  const { markHostFetchFailed } = createFleetAccess({
    localHostId,
    listHosts,
    getTrustRecord,
    persistHost,
  });

  const onSnapshotHostFailure = (host: HostRecord, error: unknown) => {
    console.warn(
      `Failed to fetch local snapshot from paired host ${host.id} at ${host.address}:`,
      error,
    );
    markHostFetchFailed(host);
  };

  const snapshot = async (scope: "fleet" | "local" = "fleet"): Promise<SnapshotResponse> => {
    const hosts = listHosts();
    const localSessions = listSessions();
    const registeredHostsById = new Map(hosts.map((host) => [host.id, host]));
    const fanOut: FleetFanOutResult<SnapshotResponse> =
      scope === "local"
        ? { results: [], partial: false, failures: [] }
        : await fanOutToFleet({
            remoteHosts: hosts.filter(
              (host) => host.id !== localHostId && host.pairing?.state === "paired",
            ),
            fetch: fetchSnapshot,
            onHostFailure: onSnapshotHostFailure,
          });
    const remoteSnapshots: RemoteSnapshot[] = fanOut.results.map(({ host, value }) => ({
      registeredHost: host,
      snapshot: value,
    }));
    const remoteSessionPullRequests = remoteSnapshots.flatMap(
      ({ registeredHost, snapshot: remote }) => {
        const acceptedSessionIds = new Set(
          remote.sessions
            .filter((session) => session.hostId === registeredHost.id)
            .map((session) => session.id),
        );
        return (remote.sessionPullRequests ?? []).filter((association) =>
          acceptedSessionIds.has(association.sessionId),
        );
      },
    );
    const acceptedRemotePullRequestIds = new Set(
      remoteSessionPullRequests.map((association) => association.pullRequestId),
    );
    const contexts = refreshContexts();
    const localProjects = refreshProjects(contexts);
    const localSecrets = localSecretsSnapshot();
    const remoteSecrets = remoteSnapshots.flatMap(
      (remote) => remote.snapshot.secrets?.sources ?? [],
    );
    const remoteSecretKeys = remoteSnapshots.flatMap(
      (remote) => remote.snapshot.secrets?.keys ?? [],
    );
    const projectSet = mergeProjectSets(
      localProjects,
      remoteSnapshots.map(({ registeredHost, snapshot: remote }) => ({
        source: registeredHost.id,
        records: {
          projects: remote.projects ?? [],
          deployments: (remote.deployments ?? []).filter(
            (deployment) => deployment.hostId === registeredHost.id,
          ),
        },
      })),
    );

    return {
      // Fleet-scope only: `?scope=local` is the shape paired daemons of other
      // versions read, so it stays byte-identical (no envelope fields).
      ...(scope === "local" ? {} : { partial: fanOut.partial, failures: fanOut.failures }),
      host: hosts.find((host) => host.id === localHostId) ?? upsertHost(),
      hosts: uniqById(
        hosts.concat(
          remoteSnapshots.flatMap(({ registeredHost, snapshot: remote }) =>
            (remote.hosts ?? (remote.host ? [remote.host] : []))
              .filter((host) => host.id === registeredHost.id)
              .map((host) => {
                const registeredHost = registeredHostsById.get(host.id);
                return controllerReachableHost(
                  host,
                  registeredHost,
                  registeredHost ? getTrustRecord(registeredHost.id) : undefined,
                );
              }),
          ),
        ),
      ),
      contexts: contexts.concat(remoteSnapshots.flatMap((remote) => remote.snapshot.contexts)),
      sessions: reconcileSessionPlacements(
        localSessions.concat(remoteSnapshots.flatMap((remote) => remote.snapshot.sessions)),
      ),
      sessionLaunches: uniqById(
        listSessionLaunches().concat(
          remoteSnapshots.flatMap(({ registeredHost, snapshot: remote }) =>
            (remote.sessionLaunches ?? []).filter(
              (operation) => operation.hostId === registeredHost.id,
            ),
          ),
        ),
      ),
      workspaceCleanups: uniqById(
        listWorkspaceCleanups().concat(
          remoteSnapshots.flatMap(({ registeredHost, snapshot: remote }) =>
            (remote.workspaceCleanups ?? []).filter(
              (operation) => operation.hostId === registeredHost.id,
            ),
          ),
        ),
      ),
      events: listSnapshotEvents(localSessions.map((session) => session.id)).concat(
        remoteSnapshots.flatMap((remote) => remote.snapshot.events),
      ),
      projects: projectSet.projects,
      deployments: projectSet.deployments,
      secrets: {
        sources: uniqById(localSecrets.sources.concat(remoteSecrets)),
        keys: uniqById(localSecrets.keys.concat(remoteSecretKeys)),
      },
      attention: listAttention().concat(
        remoteSnapshots.flatMap((remote) => remote.snapshot.attention ?? []),
      ),
      canvases: listCanvases().concat(
        remoteSnapshots.flatMap((remote) => remote.snapshot.canvases ?? []),
      ),
      canvasNodes: listCanvasNodes().concat(
        remoteSnapshots.flatMap((remote) => remote.snapshot.canvasNodes),
      ),
      canvasLinks: listCanvasLinks().concat(
        remoteSnapshots.flatMap((remote) => remote.snapshot.canvasLinks ?? []),
      ),
      canvasFrames: listCanvasFrames().concat(
        remoteSnapshots.flatMap((remote) => remote.snapshot.canvasFrames ?? []),
      ),
      providerInstances: uniqueProviderInstances(
        listProviderInstances().concat(
          remoteSnapshots.flatMap((remote) =>
            (remote.snapshot.providerInstances ?? []).filter(
              (instance) => instance.hostId === remote.registeredHost.id,
            ),
          ),
        ),
      ),
      pullRequests: uniqById(
        listPullRequests().concat(
          remoteSnapshots.flatMap((remote) =>
            (remote.snapshot.pullRequests ?? []).filter((pullRequest) =>
              acceptedRemotePullRequestIds.has(pullRequest.id),
            ),
          ),
        ),
      ),
      sessionPullRequests: Array.from(
        new Map(
          listSessionPullRequests()
            .concat(remoteSessionPullRequests)
            .map((association) => [
              `${association.sessionId}\u0000${association.pullRequestId}`,
              association,
            ]),
        ).values(),
      ),
    };
  };

  return { snapshot };
}
