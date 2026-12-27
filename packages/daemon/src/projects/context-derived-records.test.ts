import { expect, test } from "bun:test";
import type {
  FilesystemContextRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
} from "@agent-canvas/shared";
import { stableId } from "../system/ids";
import { deriveProjectRecordsFromContexts } from "./context-derived-records";
import { canonicalRepositoryIdentity } from "./repository-identity";

const path = "/Users/me/code/agent-canvas";
const remote = "git@github.com:DXTimer/agent-canvas.git";
const httpsRemote = "https://github.com/DXTimer/agent-canvas.git";
const schemelessRemote = "github.com/DXTimer/agent-canvas";
const legacyProjectId = stableId(`project:${path}`);
const remoteProjectId = stableId(`project:${canonicalRepositoryIdentity(remote)}`);

const context: FilesystemContextRecord = {
  id: "context-local",
  hostId: "host-local",
  path,
  type: "repo_main",
  label: "agent-canvas",
  repo: { root: path, branch: "main", remote },
  createdAt: "2026-07-20T00:00:00.000Z",
  lastUsedAt: "2026-07-20T00:00:00.000Z",
};

const legacyProject: ProjectRecord = {
  id: legacyProjectId,
  name: "My Agent Canvas",
  defaultBranch: "release",
  createdAt: "2025-01-01T00:00:00.000Z",
};

const legacyDeployment: ProjectDeploymentRecord = {
  id: stableId(`deployment:${legacyProjectId}:${context.hostId}:${context.id}`),
  projectId: legacyProjectId,
  hostId: context.hostId,
  contextId: context.id,
  path,
  branch: "main",
  commit: "abc123",
  dirty: false,
  worktrees: 0,
  syncedAt: context.lastUsedAt,
};

test("reconciles a legacy local-path project into its detected Git identity", () => {
  const persisted: ProjectRecord[] = [];
  const result = deriveProjectRecordsFromContexts({
    contexts: [context],
    explicitProjects: [legacyProject],
    explicitDeployments: [legacyDeployment],
    localHostId: context.hostId,
    deploymentGitInfo: () => ({
      branch: "main",
      commit: "abc123",
      dirty: false,
      worktrees: 0,
      wtProvisioned: true,
    }),
    persistProject: (project) => persisted.push(project),
    now: () => "2026-07-21T00:00:00.000Z",
  });

  expect(result.projects).toHaveLength(1);
  expect(result.projects[0]).toMatchObject({
    id: remoteProjectId,
    repoUrl: remote,
    name: legacyProject.name,
    defaultBranch: legacyProject.defaultBranch,
    createdAt: legacyProject.createdAt,
  });
  expect(result.deployments).toHaveLength(1);
  expect(result.deployments[0]).toMatchObject({
    projectId: remoteProjectId,
    contextId: context.id,
    wtProvisioned: true,
  });
  expect(persisted).toHaveLength(1);
});

test("keeps a lone legacy remote project addressable by its persisted ID", () => {
  const sshProject: ProjectRecord = {
    id: stableId(`project:${remote}`),
    name: "Agent Canvas",
    repoUrl: remote,
    defaultBranch: "main",
    createdAt: "2025-01-01T00:00:00.000Z",
  };
  const httpsContext: FilesystemContextRecord = {
    ...context,
    repo: { ...context.repo!, remote: httpsRemote },
  };

  const result = deriveProjectRecordsFromContexts({
    contexts: [httpsContext],
    explicitProjects: [sshProject],
    explicitDeployments: [],
    localHostId: context.hostId,
    deploymentGitInfo: () => ({
      branch: "main",
      commit: "abc123",
      dirty: false,
      worktrees: 0,
    }),
    persistProject: () => undefined,
    now: () => "2026-07-21T00:00:00.000Z",
  });

  expect(result.projects).toEqual([sshProject]);
  expect(result.deployments).toHaveLength(1);
  expect(result.deployments[0].projectId).toBe(sshProject.id);
});

test("projects equivalent repository spellings as one project with coherent deployments", () => {
  const sshProject: ProjectRecord = {
    id: stableId(`project:${remote}`),
    name: "Agent Canvas (SSH)",
    repoUrl: remote,
    defaultBranch: "main",
    createdAt: "2025-01-01T00:00:00.000Z",
  };
  const httpsProject: ProjectRecord = {
    id: stableId(`project:${httpsRemote}`),
    name: "Agent Canvas",
    repoUrl: httpsRemote,
    defaultBranch: "release",
    createdAt: "2025-02-01T00:00:00.000Z",
  };
  const schemelessProject: ProjectRecord = {
    id: stableId(`project:${schemelessRemote}`),
    name: "sample",
    repoUrl: schemelessRemote,
    defaultBranch: "main",
    createdAt: "2025-03-01T00:00:00.000Z",
  };
  const httpsContext: FilesystemContextRecord = {
    ...context,
    id: "context-https",
    path: `${path}-https`,
    repo: { ...context.repo!, root: `${path}-https`, remote: httpsRemote },
  };
  const sshDeployment: ProjectDeploymentRecord = {
    ...legacyDeployment,
    id: stableId(`deployment:${sshProject.id}:${context.hostId}:${context.id}`),
    projectId: sshProject.id,
    syncedAt: "2026-07-20T00:00:00.000Z",
  };
  const httpsDeployment: ProjectDeploymentRecord = {
    ...sshDeployment,
    id: stableId(`deployment:${httpsProject.id}:${context.hostId}:${context.id}`),
    projectId: httpsProject.id,
    syncedAt: "2026-07-22T00:00:00.000Z",
  };
  const schemelessDeployment: ProjectDeploymentRecord = {
    ...sshDeployment,
    id: stableId(`deployment:${schemelessProject.id}:${context.hostId}:${context.id}`),
    projectId: schemelessProject.id,
    syncedAt: "2026-07-21T00:00:00.000Z",
  };
  const persisted: ProjectRecord[] = [];

  const result = deriveProjectRecordsFromContexts({
    contexts: [context, httpsContext],
    explicitProjects: [schemelessProject, sshProject, httpsProject],
    explicitDeployments: [sshDeployment, schemelessDeployment, httpsDeployment],
    localHostId: context.hostId,
    deploymentGitInfo: () => ({
      branch: "release",
      commit: "def456",
      dirty: false,
      worktrees: 1,
      wtProvisioned: true,
    }),
    persistProject: (project) => persisted.push(project),
    now: () => "2026-07-23T00:00:00.000Z",
  });

  expect(result.projects).toEqual([httpsProject]);
  expect(result.deployments).toHaveLength(2);
  expect(result.deployments.map((deployment) => deployment.contextId).sort()).toEqual([
    httpsContext.id,
    context.id,
  ]);
  expect(result.deployments.every((deployment) => deployment.projectId === remoteProjectId)).toBe(
    true,
  );
  expect(
    result.deployments.find((deployment) => deployment.contextId === context.id),
  ).toMatchObject({
    id: stableId(`deployment:${remoteProjectId}:${context.hostId}:${context.id}`),
    syncedAt: httpsDeployment.syncedAt,
    branch: "release",
    commit: "def456",
    worktrees: 1,
    wtProvisioned: true,
  });
  expect(persisted).toHaveLength(2);
  expect(persisted.every((project) => project.id === remoteProjectId)).toBe(true);
});
