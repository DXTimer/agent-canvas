import { uniqueProviderInstances } from "@agent-canvas/shared";
import type {
  AttentionItemRecord,
  BootstrapResponse,
  CanvasRecord,
  FilesystemContextRecord,
  GitHubPullRequestRecord,
  HostRecord,
  NormalizedEventRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
  ProviderInstanceRecord,
  SessionLaunchOperation,
  SessionRecord,
  SessionPullRequestRecord,
  WorkspaceCleanupOperation,
} from "@agent-canvas/shared";
import { reconcileSessionPlacements } from "@agent-canvas/shared";
import { fanOutToFleet } from "../hosts/fleet-fan-out";
import { controllerReachableHost } from "../hosts/reachable-host";
import { mergeProjectSets } from "../projects/fleet-records";
import type { TrustRecord } from "../auth/trust";
import { uniqById } from "../system/collections";
import type { BootstrapCacheEntry } from "./cache-store";

const LIMITS = {
  contexts: 300,
  projects: 300,
  deployments: 600,
  attention: 500,
  canvases: 200,
};
const FRESH_CACHE_MS = 15_000;

type ProjectSet = {
  projects: ProjectRecord[];
  deployments: ProjectDeploymentRecord[];
};

type BootstrapSessionSet = {
  sessions: SessionRecord[];
  truncated: boolean;
};

export function createBootstrapActions({
  localHostId,
  now,
  upsertHost,
  listHosts,
  getTrustRecord,
  listContexts,
  readProjects,
  listBootstrapSessions,
  listBootstrapEvents,
  listAttention,
  listCanvases,
  listProviderInstances,
  listPullRequests = () => [],
  listSessionPullRequests = () => [],
  listSessionLaunches = () => [],
  listWorkspaceCleanups = () => [],
  fetchBootstrap,
  markHostFetchFailed,
  listCachedBootstraps = () => [],
  recordBootstrapSuccess = async () => undefined,
  recordBootstrapFailure = async () => undefined,
}: {
  localHostId: string;
  now: () => string;
  upsertHost: () => HostRecord;
  listHosts: () => HostRecord[];
  getTrustRecord: (hostId: string) => TrustRecord | undefined;
  listContexts: () => FilesystemContextRecord[];
  readProjects: (contexts: FilesystemContextRecord[]) => ProjectSet;
  listBootstrapSessions: () => BootstrapSessionSet;
  listBootstrapEvents: (sessionIds: string[]) => NormalizedEventRecord[];
  listAttention: () => AttentionItemRecord[];
  listCanvases: () => CanvasRecord[];
  listProviderInstances: () => ProviderInstanceRecord[];
  listPullRequests?: () => GitHubPullRequestRecord[];
  listSessionPullRequests?: () => SessionPullRequestRecord[];
  listSessionLaunches?: () => SessionLaunchOperation[];
  listWorkspaceCleanups?: () => WorkspaceCleanupOperation[];
  fetchBootstrap: (host: HostRecord) => Promise<BootstrapResponse>;
  markHostFetchFailed: (host: HostRecord) => void;
  listCachedBootstraps?: () => BootstrapCacheEntry[];
  recordBootstrapSuccess?: (
    hostId: string,
    bootstrap: BootstrapResponse,
    observedAt: string,
  ) => Promise<void>;
  recordBootstrapFailure?: (hostId: string, attemptedAt: string, error: string) => Promise<void>;
}) {
  const isFleetMember = (host: HostRecord) =>
    host.id !== localHostId &&
    (host.pairing?.state === "paired" ||
      (host.pairing?.state === "error" &&
        Boolean(host.pairing.pairedAt || getTrustRecord(host.id))));

  function localBootstrap(): BootstrapResponse {
    const hosts = listHosts();
    const localHost = hosts.find((host) => host.id === localHostId) ?? upsertHost();
    const allContexts = listContexts().filter((context) => context.hostId === localHostId);
    const contexts = allContexts.slice(0, LIMITS.contexts);
    const projectSet = readProjects(contexts);
    const sessionSet = listBootstrapSessions();
    const sessionIds = sessionSet.sessions.map((session) => session.id);
    const allAttention = listAttention().filter(
      (item) => item.hostId === localHostId && item.state === "open",
    );
    const allCanvases = listCanvases();

    return {
      version: 1,
      scope: "local",
      generatedAt: now(),
      partial: false,
      freshness: [{ hostId: localHostId, state: "fresh", observedAt: now() }],
      failures: [],
      truncated: {
        contexts: allContexts.length > LIMITS.contexts,
        projects: projectSet.projects.length > LIMITS.projects,
        deployments: projectSet.deployments.length > LIMITS.deployments,
        sessions: sessionSet.truncated,
        attention: allAttention.length > LIMITS.attention,
        canvases: allCanvases.length > LIMITS.canvases,
      },
      hosts: [localHost],
      contexts,
      projects: projectSet.projects.slice(0, LIMITS.projects),
      deployments: projectSet.deployments.slice(0, LIMITS.deployments),
      sessions: sessionSet.sessions,
      sessionLaunches: listSessionLaunches(),
      workspaceCleanups: listWorkspaceCleanups(),
      events: listBootstrapEvents(sessionIds),
      attention: allAttention.slice(0, LIMITS.attention),
      canvases: allCanvases.slice(0, LIMITS.canvases),
      providerInstances: listProviderInstances().filter(
        (instance) => instance.hostId === localHostId,
      ),
      pullRequests: listPullRequests(),
      sessionPullRequests: listSessionPullRequests().filter((association) =>
        sessionIds.includes(association.sessionId),
      ),
    };
  }

  function mergeFleetBootstrap({
    remotes,
    failures,
    freshness,
  }: {
    remotes: Array<{ registeredHost: HostRecord; bootstrap: BootstrapResponse }>;
    failures: BootstrapResponse["failures"];
    freshness: BootstrapResponse["freshness"];
  }): BootstrapResponse {
    const registeredHosts = listHosts();
    const registeredById = new Map(registeredHosts.map((host) => [host.id, host]));
    const local = localBootstrap();
    const acceptedSessions = remotes.flatMap(({ registeredHost, bootstrap }) =>
      bootstrap.sessions.filter((session) => session.hostId === registeredHost.id),
    );
    const acceptedSessionIds = new Set(acceptedSessions.map((session) => session.id));
    const acceptedRemoteSessionPullRequests = remotes.flatMap(({ bootstrap }) =>
      (bootstrap.sessionPullRequests ?? []).filter((association) =>
        acceptedSessionIds.has(association.sessionId),
      ),
    );
    const acceptedRemotePullRequestIds = new Set(
      acceptedRemoteSessionPullRequests.map((association) => association.pullRequestId),
    );
    const remoteFailures = remotes.flatMap(({ bootstrap }) => bootstrap.failures);
    const projectSet = mergeProjectSets(
      { projects: local.projects, deployments: local.deployments },
      remotes.map(({ registeredHost, bootstrap }) => ({
        source: registeredHost.id,
        records: {
          projects: bootstrap.projects,
          deployments: bootstrap.deployments.filter(
            (deployment) => deployment.hostId === registeredHost.id,
          ),
        },
      })),
    );

    return {
      version: 1,
      scope: "fleet",
      generatedAt: now(),
      partial:
        failures.length > 0 ||
        freshness.some((item) => item.state !== "fresh") ||
        remoteFailures.length > 0 ||
        remotes.some(({ bootstrap }) => bootstrap.partial),
      freshness: local.freshness.concat(freshness),
      failures: failures.concat(remoteFailures),
      truncated: {
        contexts:
          local.truncated.contexts || remotes.some(({ bootstrap }) => bootstrap.truncated.contexts),
        projects:
          local.truncated.projects || remotes.some(({ bootstrap }) => bootstrap.truncated.projects),
        deployments:
          local.truncated.deployments ||
          remotes.some(({ bootstrap }) => bootstrap.truncated.deployments),
        sessions:
          local.truncated.sessions || remotes.some(({ bootstrap }) => bootstrap.truncated.sessions),
        attention:
          local.truncated.attention ||
          remotes.some(({ bootstrap }) => bootstrap.truncated.attention),
        canvases:
          local.truncated.canvases || remotes.some(({ bootstrap }) => bootstrap.truncated.canvases),
      },
      hosts: uniqById(
        registeredHosts.concat(
          remotes.flatMap(({ registeredHost, bootstrap }) =>
            bootstrap.hosts
              .filter((host) => host.id === registeredHost.id)
              .map((host) =>
                controllerReachableHost(host, registeredById.get(host.id), getTrustRecord(host.id)),
              ),
          ),
        ),
      ),
      contexts: uniqById(
        local.contexts.concat(
          remotes.flatMap(({ registeredHost, bootstrap }) =>
            bootstrap.contexts.filter((context) => context.hostId === registeredHost.id),
          ),
        ),
      ),
      projects: projectSet.projects,
      deployments: projectSet.deployments,
      sessions: reconcileSessionPlacements(local.sessions.concat(acceptedSessions)),
      sessionLaunches: uniqById(
        (local.sessionLaunches ?? []).concat(
          remotes.flatMap(({ registeredHost, bootstrap }) =>
            (bootstrap.sessionLaunches ?? []).filter(
              (operation) => operation.hostId === registeredHost.id,
            ),
          ),
        ),
      ),
      workspaceCleanups: uniqById(
        (local.workspaceCleanups ?? []).concat(
          remotes.flatMap(({ registeredHost, bootstrap }) =>
            (bootstrap.workspaceCleanups ?? []).filter(
              (operation) => operation.hostId === registeredHost.id,
            ),
          ),
        ),
      ),
      events: local.events.concat(
        remotes.flatMap(({ bootstrap }) =>
          bootstrap.events.filter((event) => acceptedSessionIds.has(event.sessionId)),
        ),
      ),
      attention: local.attention.concat(
        remotes.flatMap(({ registeredHost, bootstrap }) =>
          bootstrap.attention.filter((item) => item.hostId === registeredHost.id),
        ),
      ),
      canvases: local.canvases.concat(remotes.flatMap(({ bootstrap }) => bootstrap.canvases)),
      providerInstances: uniqueProviderInstances(
        local.providerInstances.concat(
          remotes.flatMap(({ registeredHost, bootstrap }) =>
            bootstrap.providerInstances.filter((instance) => instance.hostId === registeredHost.id),
          ),
        ),
      ),
      pullRequests: uniqById(
        (local.pullRequests ?? []).concat(
          remotes.flatMap(({ bootstrap }) =>
            (bootstrap.pullRequests ?? []).filter((pullRequest) =>
              acceptedRemotePullRequestIds.has(pullRequest.id),
            ),
          ),
        ),
      ),
      sessionPullRequests: Array.from(
        new Map(
          (local.sessionPullRequests ?? [])
            .concat(acceptedRemoteSessionPullRequests)
            .map((association) => [
              `${association.sessionId}\u0000${association.pullRequestId}`,
              association,
            ]),
        ).values(),
      ),
    };
  }

  function fleetBootstrap(): BootstrapResponse {
    const currentTime = now();
    const currentTimeMs = Date.parse(currentTime);
    const cacheByHost = new Map(listCachedBootstraps().map((entry) => [entry.hostId, entry]));
    const remotes: Array<{ registeredHost: HostRecord; bootstrap: BootstrapResponse }> = [];
    const failures: BootstrapResponse["failures"] = [];
    const freshness: BootstrapResponse["freshness"] = [];

    for (const host of listHosts().filter(isFleetMember)) {
      const cached = cacheByHost.get(host.id);
      if (cached?.bootstrap) {
        remotes.push({ registeredHost: host, bootstrap: cached.bootstrap });
      }
      const observedAtMs = cached?.observedAt ? Date.parse(cached.observedAt) : NaN;
      const fresh =
        Boolean(cached?.bootstrap) &&
        !cached?.error &&
        Number.isFinite(observedAtMs) &&
        currentTimeMs - observedAtMs <= FRESH_CACHE_MS;
      freshness.push({
        hostId: host.id,
        state: cached?.bootstrap ? (fresh ? "fresh" : "stale") : "missing",
        observedAt: cached?.observedAt,
        error: cached?.error,
      });
      if (!cached?.bootstrap || cached.error) {
        failures.push({
          hostId: host.id,
          address: host.address,
          message: cached?.error ?? "No cached bootstrap is available yet.",
        });
      }
    }

    return mergeFleetBootstrap({ remotes, failures, freshness });
  }

  async function refreshFleetBootstrap(): Promise<BootstrapResponse> {
    // Dual sink: a failed host is both demoted (markHostFetchFailed, via
    // fanOutToFleet's onHostFailure) AND recorded in the bootstrap cache
    // (recordBootstrapFailure, from inside `fetch` so `attemptedAt` still marks
    // the start of the attempt rather than the time the rejection is observed).
    await fanOutToFleet({
      remoteHosts: listHosts().filter(isFleetMember),
      fetch: async (host) => {
        const attemptedAt = now();
        try {
          const bootstrap = await fetchBootstrap(host);
          // Awaited before the bootstrap is returned: a caller that reads the
          // cache immediately after a refresh must not race the write that
          // refresh just made.
          await recordBootstrapSuccess(host.id, bootstrap, attemptedAt);
          return bootstrap;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await recordBootstrapFailure(host.id, attemptedAt, message);
          throw error;
        }
      },
      onHostFailure: markHostFetchFailed,
    });
    return fleetBootstrap();
  }

  return { localBootstrap, fleetBootstrap, refreshFleetBootstrap };
}
