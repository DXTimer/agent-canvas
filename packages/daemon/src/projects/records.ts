import { basename, join } from "node:path";
import type {
  AddProjectRequest,
  FilesystemContextRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
} from "@agent-canvas/shared";
import { stableId } from "../system/ids";
import { canonicalRepositoryIdentity } from "./repository-identity";

export type DeploymentGitInfo = {
  branch: string;
  commit: string;
  dirty: boolean;
  worktrees: number;
  wtProvisioned?: boolean;
};

export function projectNameFromSource(source: string) {
  return basename(source.replace(/\.git$/, "")) || "project";
}

export function projectSourceValue(request: AddProjectRequest) {
  return request.source.kind === "git" ? request.source.repoUrl : request.source.path;
}

export function projectSourceUrl(request: AddProjectRequest) {
  return request.source.kind === "git" ? request.source.repoUrl : undefined;
}

export function defaultDeploymentPath(project: ProjectRecord, root: string) {
  return join(root, project.name);
}

export function projectFromAddRequest(
  request: AddProjectRequest,
  createdAt: string,
  defaultBranch: string,
): ProjectRecord {
  const sourceValue = projectSourceValue(request);
  const sourceIdentity =
    request.source.kind === "git" ? canonicalRepositoryIdentity(sourceValue) : sourceValue;
  return {
    id: stableId(`project:${sourceIdentity}`),
    name: request.name.trim() || projectNameFromSource(sourceValue),
    repoUrl: projectSourceUrl(request),
    defaultBranch,
    createdAt,
  };
}

export function deploymentForContext(
  project: ProjectRecord,
  context: FilesystemContextRecord,
  info: DeploymentGitInfo,
  syncedAt: string,
): ProjectDeploymentRecord {
  return {
    id: stableId(`deployment:${project.id}:${context.hostId}:${context.id}`),
    projectId: project.id,
    hostId: context.hostId,
    contextId: context.id,
    ...(context.ownerSessionId ? { ownerSessionId: context.ownerSessionId } : {}),
    path: context.path,
    branch: info.branch,
    commit: info.commit,
    dirty: info.dirty,
    worktrees: info.worktrees,
    wtProvisioned: info.wtProvisioned,
    syncedAt,
  };
}

export function projectFromRow(row: Record<string, unknown>): ProjectRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    repoUrl: row.repo_url ? String(row.repo_url) : undefined,
    defaultBranch: String(row.default_branch),
    createdAt: String(row.created_at),
  };
}

export function deploymentFromRow(row: Record<string, unknown>): ProjectDeploymentRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    hostId: String(row.host_id),
    contextId: String(row.context_id),
    path: String(row.path),
    branch: String(row.branch),
    commit: String(row.commit_sha),
    dirty: Boolean(row.dirty),
    worktrees: Number(row.worktrees),
    wtProvisioned: undefined,
    syncedAt: String(row.synced_at),
  };
}

export function sortProjects(items: ProjectRecord[]) {
  return [...items].sort((left, right) => {
    const nameDelta = left.name.localeCompare(right.name);
    if (nameDelta !== 0) return nameDelta;
    return left.id.localeCompare(right.id);
  });
}

export function sortDeployments(items: ProjectDeploymentRecord[]) {
  return [...items].sort((left, right) => {
    const projectDelta = left.projectId.localeCompare(right.projectId);
    if (projectDelta !== 0) return projectDelta;
    const hostDelta = left.hostId.localeCompare(right.hostId);
    if (hostDelta !== 0) return hostDelta;
    return left.contextId.localeCompare(right.contextId);
  });
}
