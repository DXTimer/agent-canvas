import type {
  FilesystemContextRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
} from "@agent-canvas/shared";
import { stableId } from "../system/ids";
import { deploymentForContext, projectNameFromSource, type DeploymentGitInfo } from "./records";
import { canonicalRepositoryIdentity } from "./repository-identity";

function canonicalProjectId(repoUrl: string) {
  return stableId(`project:${canonicalRepositoryIdentity(repoUrl)}`);
}

function preferredExplicitProject(identity: string, projects: ProjectRecord[]) {
  const identityProjectId = stableId(`project:${identity}`);
  return (
    projects.find((project) => project.id === identityProjectId) ??
    projects.find((project) => /^https?:\/\//iu.test(project.repoUrl ?? "")) ??
    projects[0]
  );
}

export function deriveProjectRecordsFromContexts({
  contexts,
  explicitProjects,
  explicitDeployments,
  localHostId,
  deploymentGitInfo,
  persistProject,
  now,
}: {
  contexts: FilesystemContextRecord[];
  explicitProjects: ProjectRecord[];
  explicitDeployments: ProjectDeploymentRecord[];
  localHostId: string;
  deploymentGitInfo: (path: string, context: FilesystemContextRecord) => DeploymentGitInfo;
  persistProject: (project: ProjectRecord) => void;
  now: () => string;
}) {
  // Treat transport variants of the same remote as one logical project without
  // rewriting persisted rows. Prefer an explicit row already using the current
  // canonical ID, then an HTTPS row, so projected IDs remain usable by actions
  // that resolve projects from the store by ID.
  const projectAliases = new Map<string, string>();
  const remoteProjectGroups = new Map<string, ProjectRecord[]>();
  for (const project of explicitProjects) {
    if (!project.repoUrl) continue;
    const identity = canonicalRepositoryIdentity(project.repoUrl);
    const group = remoteProjectGroups.get(identity) ?? [];
    group.push(project);
    remoteProjectGroups.set(identity, group);
  }
  const projectByRepo = new Map<string, ProjectRecord>();
  for (const [identity, group] of remoteProjectGroups) {
    const project = preferredExplicitProject(identity, group);
    projectByRepo.set(identity, project);
    for (const candidate of group) projectAliases.set(candidate.id, project.id);
  }

  // Older Add Project requests keyed an existing Git checkout by its local path
  // and discarded the detected remote. Reconcile those legacy path identities
  // into the remote-backed identity when the persisted context proves they are
  // the same checkout. The old rows can remain on disk for compatibility, but
  // they no longer surface as a second logical project.
  for (const context of contexts) {
    if (!context.repo?.remote) continue;
    const identity = canonicalRepositoryIdentity(context.repo.remote);
    const remoteProjectId =
      projectByRepo.get(identity)?.id ?? canonicalProjectId(context.repo.remote);
    for (const path of [context.path, context.repo.root].filter(Boolean) as string[]) {
      const legacyProjectId = stableId(`project:${path}`);
      const legacyProject = explicitProjects.find(
        (project) => project.id === legacyProjectId && !project.repoUrl,
      );
      if (legacyProject) {
        projectAliases.set(legacyProject.id, remoteProjectId);
        if (!projectByRepo.has(identity)) {
          projectByRepo.set(identity, {
            ...legacyProject,
            id: remoteProjectId,
            repoUrl: context.repo.remote,
          });
        }
      }
    }
  }

  const selectedRemoteProjectIds = new Set(
    [...projectByRepo.values()].map((project) => project.id),
  );
  const projects = explicitProjects.filter((project) =>
    project.repoUrl ? selectedRemoteProjectIds.has(project.id) : !projectAliases.has(project.id),
  );
  for (const project of projectByRepo.values()) {
    if (!projects.some((candidate) => candidate.id === project.id)) projects.push(project);
  }
  const deploymentById = new Map<string, ProjectDeploymentRecord>();
  for (const deployment of explicitDeployments) {
    const projectId = projectAliases.get(deployment.projectId) ?? deployment.projectId;
    const normalized =
      projectId === deployment.projectId
        ? deployment
        : {
            ...deployment,
            id: stableId(`deployment:${projectId}:${deployment.hostId}:${deployment.contextId}`),
            projectId,
          };
    const context = contexts.find(
      (candidate) =>
        candidate.id === normalized.contextId && candidate.hostId === normalized.hostId,
    );
    const enriched =
      context && normalized.hostId === localHostId
        ? {
            ...normalized,
            ...deploymentGitInfo(context.path, context),
            ...(context.ownerSessionId ? { ownerSessionId: context.ownerSessionId } : {}),
          }
        : normalized;
    const existing = deploymentById.get(enriched.id);
    if (!existing || enriched.syncedAt > existing.syncedAt) {
      deploymentById.set(enriched.id, enriched);
    }
  }
  const deployments = [...deploymentById.values()];
  const deploymentIds = new Set(deployments.map((deployment) => deployment.id));

  for (const context of contexts) {
    if (!context.repo) continue;
    const repoKey = context.repo.remote
      ? canonicalRepositoryIdentity(context.repo.remote)
      : context.repo.root || context.path;
    const project =
      projectByRepo.get(repoKey) ??
      ({
        id: stableId(`project:${repoKey}`),
        name: projectNameFromSource(repoKey),
        repoUrl: context.repo.remote,
        defaultBranch: context.repo.branch || "main",
        createdAt: context.createdAt,
      } satisfies ProjectRecord);
    if (!projects.some((candidate) => candidate.id === project.id)) projects.push(project);
    persistProject(project);
    if (project.repoUrl) {
      projectByRepo.set(canonicalRepositoryIdentity(project.repoUrl), project);
    }

    const gitInfo =
      context.hostId === localHostId ? deploymentGitInfo(context.path, context) : undefined;
    const deployment = deploymentForContext(
      project,
      context,
      {
        branch: gitInfo?.branch ?? context.repo.branch ?? "main",
        commit: gitInfo?.commit ?? "000000",
        dirty: gitInfo?.dirty ?? false,
        worktrees: gitInfo?.worktrees ?? 0,
        wtProvisioned: gitInfo?.wtProvisioned,
      },
      now(),
    );
    if (!deploymentIds.has(deployment.id)) {
      deployments.push(deployment);
      deploymentIds.add(deployment.id);
    }
  }

  return { projects, deployments };
}
