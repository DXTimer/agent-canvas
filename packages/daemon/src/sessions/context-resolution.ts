import type {
  FilesystemContextRecord,
  HostRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
  StartSessionRequest,
} from "@agent-canvas/shared";
import { statSync } from "node:fs";
import { httpError } from "../http";
import { canonicalRepositoryIdentity } from "../projects/repository-identity";
import { createSessionWorktreeContext } from "./worktree-context";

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

export function createSessionContextResolver({
  localHostId,
  refreshContexts,
  readProjects,
  persistProject,
  fleetProjects,
  listContexts,
  createDeployment,
  defaultDeploymentPath,
  assertPathApprovedForHost,
  assertLocalWritable,
  assertLocalPathApproved,
  inferContext,
  persistContext,
  fetchSignedJson,
}: {
  localHostId: string;
  refreshContexts: () => FilesystemContextRecord[];
  readProjects: (contexts: FilesystemContextRecord[]) => ProjectSet;
  persistProject: (project: ProjectRecord) => void;
  fleetProjects: (contexts: FilesystemContextRecord[]) => Promise<ProjectSet>;
  listContexts: () => FilesystemContextRecord[];
  createDeployment: (
    project: ProjectRecord,
    hostIdForDeployment: string,
    path?: string,
  ) => Promise<ProjectDeploymentRecord>;
  defaultDeploymentPath: (project: ProjectRecord) => string;
  assertPathApprovedForHost: (host: HostRecord, path: string, action: string) => void;
  assertLocalWritable: (action: string) => void;
  assertLocalPathApproved: (path: string, action: string) => void;
  inferContext: (path: string) => FilesystemContextRecord;
  persistContext: (context: FilesystemContextRecord) => void;
  fetchSignedJson: FetchSignedJson;
}) {
  const createWorktreeContext = (
    baseContext: FilesystemContextRecord,
    request: StartSessionRequest,
    sessionId: string,
    title: string,
    signal?: AbortSignal,
  ) =>
    createSessionWorktreeContext({
      baseContext,
      request,
      sessionId,
      title,
      assertLocalWritable,
      assertLocalPathApproved,
      inferContext,
      persistContext,
      existingContexts: listContexts(),
      signal,
    });

  const resolveLocalSessionContext = async (
    request: StartSessionRequest,
  ): Promise<FilesystemContextRecord> => {
    const contexts = refreshContexts();
    if (request.contextId) {
      const context = contexts.find((candidate) => candidate.id === request.contextId);
      if (!context) {
        throw httpError(400, `Unknown filesystem context: ${request.contextId}`);
      }
      try {
        if (!statSync(context.path).isDirectory()) throw new Error("not a directory");
      } catch {
        throw httpError(400, `Filesystem context is unavailable: ${context.path}`);
      }
      return context;
    }

    if (!request.projectId) {
      throw httpError(400, "A contextId or projectId is required to start a session.");
    }

    const projectSet = readProjects(contexts);
    const project = projectSet.projects.find((candidate) => candidate.id === request.projectId);
    if (!project) {
      throw httpError(400, `Unknown project: ${request.projectId}`);
    }
    // Reading derives this project without storing it, and later placement
    // checks the projects table directly, so the row has to exist before the
    // session it belongs to does.
    persistProject(project);

    let deployment = projectSet.deployments.find(
      (candidate) => candidate.projectId === project.id && candidate.hostId === localHostId,
    );
    if (!deployment) {
      if (!project.repoUrl) {
        throw httpError(400, "Project has no local deployment and cannot be cloned.");
      }
      deployment = await createDeployment(project, localHostId, defaultDeploymentPath(project));
    }

    const context = listContexts().find((candidate) => candidate.id === deployment.contextId);
    if (!context) {
      throw httpError(400, `Deployment context is not available: ${deployment.contextId}`);
    }
    return context;
  };

  const resolveRemoteSessionRequest = async (
    request: StartSessionRequest,
    targetHost: HostRecord,
  ): Promise<StartSessionRequest> => {
    if (request.contextId || !request.projectId) return request;

    const projectSet = await fleetProjects(refreshContexts());
    const project = projectSet.projects.find((candidate) => candidate.id === request.projectId);
    if (!project) {
      throw httpError(400, `Unknown project: ${request.projectId}`);
    }

    const projectRepositoryIdentity = project.repoUrl
      ? canonicalRepositoryIdentity(project.repoUrl)
      : undefined;
    const repoDeployment = projectRepositoryIdentity
      ? projectSet.deployments.find((deployment) => {
          if (deployment.hostId !== targetHost.id) return false;
          const deploymentProject = projectSet.projects.find(
            (candidate) => candidate.id === deployment.projectId,
          );
          return (
            deploymentProject?.repoUrl !== undefined &&
            canonicalRepositoryIdentity(deploymentProject.repoUrl) === projectRepositoryIdentity
          );
        })
      : undefined;
    const deployment =
      projectSet.deployments.find(
        (candidate) => candidate.projectId === project.id && candidate.hostId === targetHost.id,
      ) ?? repoDeployment;

    if (deployment) {
      return { ...request, contextId: deployment.contextId, projectId: deployment.projectId };
    }
    if (!project.repoUrl) {
      throw httpError(400, "Remote project sessions require a git-backed project.");
    }

    const createdDeployment = await createDeployment(project, targetHost.id);
    return {
      ...request,
      contextId: createdDeployment.contextId,
      projectId: createdDeployment.projectId,
    };
  };

  const assertRemoteSessionContextApproved = async (
    request: StartSessionRequest,
    targetHost: HostRecord,
  ) => {
    if (!request.contextId) return;
    // Authoring uses the target daemon's private workspace, not a project root
    // from this controller's pairing policy. The launch authority is checked
    // before this call; the target validates the exact managed workspace and
    // reserved session in prepareLocalLibraryOverlay before starting a provider.
    if (request.workflowAuthoring) return;
    try {
      const contexts = await fetchSignedJson<FilesystemContextRecord[]>(
        targetHost,
        `${targetHost.address}/api/contexts?scope=local`,
      );
      const context = contexts.find((candidate) => candidate.id === request.contextId);
      if (context) assertPathApprovedForHost(targetHost, context.path, "Session context");
    } catch (error) {
      if (typeof error === "object" && error && "status" in error) throw error;
    }
  };

  return {
    createWorktreeContext,
    resolveLocalSessionContext,
    resolveRemoteSessionRequest,
    assertRemoteSessionContextApproved,
  };
}
