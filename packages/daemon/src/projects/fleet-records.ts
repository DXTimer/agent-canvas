import type {
  FleetReadMeta,
  HostRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
} from "@agent-canvas/shared";
import { fanOutToFleet } from "../hosts/fleet-fan-out";
import { stableId } from "../system/ids";
import { sortDeployments, sortProjects } from "./records";
import { canonicalRepositoryIdentity } from "./repository-identity";

export type ProjectSet = {
  projects: ProjectRecord[];
  deployments: ProjectDeploymentRecord[];
};

export type SourcedProjectSet = {
  source: string;
  records: ProjectSet;
};

type FleetProjectRecordsOptions = {
  localProjects: ProjectSet;
  remoteHosts: HostRecord[];
  fetchRemoteProjects: (host: HostRecord) => Promise<ProjectSet>;
  markHostFetchFailed: (host: HostRecord) => void;
};

type Sourced<T> = {
  item: T;
  source: string;
  local: boolean;
};

function cloneUrlRank(remote: string) {
  if (/^https:\/\//iu.test(remote)) return 0;
  if (/^http:\/\//iu.test(remote)) return 1;
  if (/^ssh:\/\//iu.test(remote)) return 2;
  if (!/^[a-z]:/iu.test(remote) && /^(?:[^@\s/]+@)?[^:/\s]+:.+$/u.test(remote)) return 3;
  if (remote.includes("://")) return 4;
  return 5;
}

function preferredCloneUrl(identity: string, candidates: Sourced<ProjectRecord>[]) {
  const remotes = [...new Set(candidates.flatMap(({ item }) => item.repoUrl ?? []))];
  if (remotes.includes(identity)) return identity;
  const usable = remotes
    .filter((remote) => cloneUrlRank(remote) < 5)
    .sort((left, right) => cloneUrlRank(left) - cloneUrlRank(right) || left.localeCompare(right));
  return usable[0] ?? identity;
}

function preferredProject(
  identity: string | undefined,
  canonicalId: string,
  candidates: Sourced<ProjectRecord>[],
) {
  const ordered = [...candidates].sort((left, right) => {
    const leftCanonical = left.item.id === canonicalId ? 0 : 1;
    const rightCanonical = right.item.id === canonicalId ? 0 : 1;
    if (leftCanonical !== rightCanonical) return leftCanonical - rightCanonical;
    const leftExact = identity && left.item.repoUrl === identity ? 0 : 1;
    const rightExact = identity && right.item.repoUrl === identity ? 0 : 1;
    if (leftExact !== rightExact) return leftExact - rightExact;
    if (left.local !== right.local) return left.local ? -1 : 1;
    const sourceDelta = left.source.localeCompare(right.source);
    if (sourceDelta !== 0) return sourceDelta;
    return left.item.id.localeCompare(right.item.id);
  });
  const selected = ordered[0].item;
  return identity
    ? { ...selected, id: canonicalId, repoUrl: preferredCloneUrl(identity, candidates) }
    : selected;
}

function deploymentPreference(
  left: Sourced<ProjectDeploymentRecord>,
  right: Sourced<ProjectDeploymentRecord>,
) {
  const syncedDelta = right.item.syncedAt.localeCompare(left.item.syncedAt);
  if (syncedDelta !== 0) return syncedDelta;
  if (left.local !== right.local) return left.local ? -1 : 1;
  const sourceDelta = left.source.localeCompare(right.source);
  if (sourceDelta !== 0) return sourceDelta;
  return left.item.id.localeCompare(right.item.id);
}

function scopedProjectId(candidate: { source: string; local: boolean }, projectId: string) {
  return JSON.stringify([candidate.local, candidate.source, projectId]);
}

export function mergeProjectSets(
  localProjects: ProjectSet,
  remoteProjectSets: SourcedProjectSet[],
): ProjectSet {
  const projectCandidates: Sourced<ProjectRecord>[] = [
    ...localProjects.projects.map((item) => ({ item, source: "local", local: true })),
    ...remoteProjectSets.flatMap(({ source, records }) =>
      records.projects.map((item) => ({ item, source, local: false })),
    ),
  ];
  const projectGroups = new Map<string, Sourced<ProjectRecord>[]>();
  for (const candidate of projectCandidates) {
    const identity = candidate.item.repoUrl
      ? canonicalRepositoryIdentity(candidate.item.repoUrl)
      : undefined;
    const key = identity ? `repository:${identity}` : `project:${candidate.item.id}`;
    const group = projectGroups.get(key) ?? [];
    group.push(candidate);
    projectGroups.set(key, group);
  }

  const projectAliases = new Map<string, string>();
  const ambiguousProjectAliases = new Set<string>();
  const gitProjectAliases = new Set<string>();
  const projects: ProjectRecord[] = [];
  for (const [key, candidates] of projectGroups) {
    const identity = key.startsWith("repository:") ? key.slice("repository:".length) : undefined;
    const canonicalId = identity ? stableId(`project:${identity}`) : candidates[0].item.id;
    projects.push(preferredProject(identity, canonicalId, candidates));
    for (const candidate of candidates) {
      const alias = scopedProjectId(candidate, candidate.item.id);
      const existing = projectAliases.get(alias);
      if (projectAliases.has(alias) && existing !== canonicalId) {
        projectAliases.delete(alias);
        ambiguousProjectAliases.add(alias);
      } else if (!ambiguousProjectAliases.has(alias)) {
        projectAliases.set(alias, canonicalId);
      }
      if (identity) gitProjectAliases.add(alias);
    }
  }

  const deploymentCandidates: Sourced<ProjectDeploymentRecord>[] = [
    ...localProjects.deployments.map((item) => ({ item, source: "local", local: true })),
    ...remoteProjectSets.flatMap(({ source, records }) =>
      records.deployments.map((item) => ({ item, source, local: false })),
    ),
  ];
  const deploymentGroups = new Map<string, Sourced<ProjectDeploymentRecord>[]>();
  for (const candidate of deploymentCandidates) {
    const alias = scopedProjectId(candidate, candidate.item.projectId);
    if (ambiguousProjectAliases.has(alias)) continue;
    const projectId = projectAliases.get(alias);
    if (!projectId) continue;
    const item = gitProjectAliases.has(alias)
      ? {
          ...candidate.item,
          id: stableId(
            `deployment:${projectId}:${candidate.item.hostId}:${candidate.item.contextId}`,
          ),
          projectId,
        }
      : candidate.item;
    const normalized = { ...candidate, item };
    const group = deploymentGroups.get(item.id) ?? [];
    group.push(normalized);
    deploymentGroups.set(item.id, group);
  }

  const deployments = [...deploymentGroups.values()].map(
    (candidates) => [...candidates].sort(deploymentPreference)[0].item,
  );

  return {
    projects: sortProjects(projects),
    deployments: sortDeployments(deployments),
  };
}

export async function fleetProjectRecords({
  localProjects,
  remoteHosts,
  fetchRemoteProjects,
  markHostFetchFailed,
}: FleetProjectRecordsOptions): Promise<ProjectSet & FleetReadMeta> {
  const { results, partial, failures } = await fanOutToFleet({
    remoteHosts,
    fetch: fetchRemoteProjects,
    onHostFailure: markHostFetchFailed,
  });

  return {
    // Per-host nuance: a remote daemon only speaks for deployments it hosts.
    ...mergeProjectSets(
      localProjects,
      results.map(({ host, value }) => ({
        source: host.id,
        records: {
          ...value,
          deployments: value.deployments.filter((deployment) => deployment.hostId === host.id),
        },
      })),
    ),
    partial,
    failures,
  };
}
