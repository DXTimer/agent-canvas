import { existsSync, statSync } from "node:fs";
import type {
  AddProjectRequest,
  FilesystemContextRecord,
  HostRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
  SetupDeploymentRequest,
} from "@agent-canvas/shared";
import { cloneGitRepo, defaultProjectBranch, deploymentGitInfo } from "../contexts/git-context";
import { isWtProvisioned } from "../contexts/wt-provisioning";
import { httpError } from "../http";
import { deriveProjectRecordsFromContexts } from "./context-derived-records";
import { remoteDeploymentSetupRequest } from "./deployment-requests";
import { fleetProjectRecords } from "./fleet-records";
import {
  defaultDeploymentPath as defaultDeploymentPathForProject,
  deploymentForContext,
  projectFromAddRequest,
} from "./records";
import { canonicalRepositoryIdentity } from "./repository-identity";
import {
  listExplicitDeployments as listExplicitDeploymentsFromStore,
  listExplicitProjects as listExplicitProjectsFromStore,
  persistDeployment as persistDeploymentToStore,
  persistProject as persistProjectToStore,
  type ProjectStoreDatabase,
} from "./store";

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

type ProjectSet = {
  projects: ProjectRecord[];
  deployments: ProjectDeploymentRecord[];
};

export function createProjectActions({
  db,
  hostId,
  defaultDeploymentRoot,
  listContexts,
  refreshContexts,
  persistContext,
  inferContext,
  pairedRemoteHosts,
  markHostFetchFailed,
  listHosts,
  assertHostWritable,
  assertPathApprovedForHost,
  assertLocalWritable,
  assertLocalPathApproved,
  fetchSignedJson,
  now,
}: {
  db: ProjectStoreDatabase;
  hostId: string;
  /** Read per call: the first approved root can change without a restart. */
  defaultDeploymentRoot: () => string;
  listContexts: () => FilesystemContextRecord[];
  refreshContexts: () => FilesystemContextRecord[];
  persistContext: (context: FilesystemContextRecord) => void;
  inferContext: (path: string) => FilesystemContextRecord;
  pairedRemoteHosts: () => HostRecord[];
  markHostFetchFailed: (host: HostRecord) => void;
  listHosts: () => HostRecord[];
  assertHostWritable: (host: HostRecord, action: string) => void;
  assertPathApprovedForHost: (host: HostRecord, path: string, action: string) => void;
  assertLocalWritable: (action: string) => void;
  assertLocalPathApproved: (path: string, action: string) => void;
  fetchSignedJson: FetchSignedJson;
  now: () => string;
}) {
  const listExplicitProjects = () => listExplicitProjectsFromStore(db);
  const listExplicitDeployments = () => listExplicitDeploymentsFromStore(db);
  const persistProject = (project: ProjectRecord) => persistProjectToStore(db, project);
  const persistDeployment = (deployment: ProjectDeploymentRecord) =>
    persistDeploymentToStore(db, deployment);

  const deriveProjectsFromContexts = (contexts: FilesystemContextRecord[]) =>
    deriveProjectRecordsFromContexts({
      contexts,
      explicitProjects: listExplicitProjects(),
      explicitDeployments: listExplicitDeployments(),
      localHostId: hostId,
      deploymentGitInfo,
      persistProject,
      now,
    });

  const refreshProjects = (contexts = listContexts()) => {
    for (const deployment of listExplicitDeployments()) {
      const context = contexts.find((candidate) => candidate.id === deployment.contextId);
      if (!context || context.hostId !== hostId) continue;
      persistDeployment({
        ...deployment,
        ...deploymentGitInfo(context.path, context),
        syncedAt: now(),
      });
    }
    return deriveProjectsFromContexts(contexts);
  };

  const readProjects = (contexts = listContexts()) =>
    deriveProjectRecordsFromContexts({
      contexts,
      explicitProjects: listExplicitProjects(),
      explicitDeployments: listExplicitDeployments(),
      localHostId: hostId,
      deploymentGitInfo: (path, context) => ({
        branch: context.repo?.branch ?? "main",
        commit: "000000",
        dirty: false,
        worktrees: 0,
        wtProvisioned: isWtProvisioned(path),
      }),
      persistProject: () => undefined,
      now,
    });

  const fleetProjects = async (contexts = refreshContexts()) => {
    const local = refreshProjects(contexts);
    return fleetProjectRecords({
      localProjects: local,
      remoteHosts: pairedRemoteHosts(),
      fetchRemoteProjects: (host) =>
        fetchSignedJson<ProjectSet>(host, `${host.address}/api/projects?scope=local`),
      markHostFetchFailed,
    });
  };

  const defaultDeploymentPath = (project: ProjectRecord) =>
    defaultDeploymentPathForProject(project, defaultDeploymentRoot());

  const createDeployment = async (
    project: ProjectRecord,
    hostIdForDeployment: string,
    path?: string,
  ) => {
    if (hostIdForDeployment !== hostId) {
      const host = listHosts().find((candidate) => candidate.id === hostIdForDeployment);
      if (!host || host.pairing?.state !== "paired") {
        throw httpError(400, `Host is not paired: ${hostIdForDeployment}`);
      }
      assertHostWritable(host, "Project setup");
      if (path) assertPathApprovedForHost(host, path, "Project setup path");
      if (!project.repoUrl) {
        throw httpError(400, "Remote setup requires a git-backed project.");
      }
      return fetchSignedJson<{ project: ProjectRecord; deployments: ProjectDeploymentRecord[] }>(
        host,
        `${host.address}/api/projects`,
        5 * 60_000,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            remoteDeploymentSetupRequest(
              { name: project.name, repoUrl: project.repoUrl },
              host.id,
              path,
            ),
          ),
        },
      ).then((response) => response.deployments[0]);
    }

    assertLocalWritable("Project setup");
    const deploymentPath = path ?? defaultDeploymentPath(project);
    assertLocalPathApproved(deploymentPath, "Project setup path");
    if (project.repoUrl) {
      cloneGitRepo(project.repoUrl, deploymentPath, {
        assertWritable: assertLocalWritable,
        assertPathApproved: assertLocalPathApproved,
      });
    }
    const context = inferContext(deploymentPath);
    persistContext(context);
    const deployment = deploymentForContext(
      project,
      context,
      deploymentGitInfo(context.path, context),
      now(),
    );
    persistDeployment(deployment);
    return deployment;
  };

  const addProject = async (request: AddProjectRequest) => {
    assertLocalWritable("Project creation");
    const createdAt = now();
    let sourceContext: FilesystemContextRecord | undefined;
    let projectRequest = request;
    if (request.source.kind === "local") {
      assertLocalPathApproved(request.source.path, "Project source path");
      if (!existsSync(request.source.path) || !statSync(request.source.path).isDirectory()) {
        throw httpError(400, `Project source path is not a directory: ${request.source.path}`);
      }
      sourceContext = inferContext(request.source.path);
      if (sourceContext.repo?.remote) {
        projectRequest = {
          ...request,
          source: { kind: "git", repoUrl: sourceContext.repo.remote },
        };
      }
    }
    const project = projectFromAddRequest(
      projectRequest,
      createdAt,
      sourceContext?.repo?.branch ??
        (request.source.kind === "local" ? defaultProjectBranch(request.source.path) : "main"),
    );
    const requestedDeployments = sourceContext
      ? request.deployments.filter((deployment) => deployment.hostId !== hostId)
      : request.deployments;
    if (!project.repoUrl && requestedDeployments.length > 0) {
      throw httpError(
        400,
        "A local-only project cannot be set up on another machine without a git remote.",
      );
    }

    let projectPersisted = false;
    const ensureProjectPersisted = () => {
      if (projectPersisted) return;
      persistProject(project);
      projectPersisted = true;
    };
    const deployments: ProjectDeploymentRecord[] = [];
    if (sourceContext) {
      ensureProjectPersisted();
      persistContext(sourceContext);
      const sourceDeployment = deploymentForContext(
        project,
        sourceContext,
        deploymentGitInfo(sourceContext.path, sourceContext),
        now(),
      );
      persistDeployment(sourceDeployment);
      deployments.push(sourceDeployment);
    }

    // Every setup must settle before the request returns. A successful setup is
    // durable on its target host, so keep the logical project durable as well
    // even when another target fails.
    const deploymentResults = await Promise.allSettled(
      requestedDeployments.map(async (deployment) => {
        const created = await createDeployment(project, deployment.hostId, deployment.path);
        ensureProjectPersisted();
        return created;
      }),
    );
    const failures: unknown[] = [];
    for (const result of deploymentResults) {
      if (result.status === "fulfilled") deployments.push(result.value);
      else failures.push(result.reason);
    }
    if (failures.length > 0) throw failures[0];

    // A repository may be registered without creating a checkout yet.
    ensureProjectPersisted();
    return { project, deployments };
  };

  const setupDeployment = async (projectId: string, request: SetupDeploymentRequest) => {
    const explicitProject = listExplicitProjects().find((candidate) => candidate.id === projectId);
    const projectedProjects = readProjects().projects;
    const project =
      projectedProjects.find((candidate) => candidate.id === projectId) ??
      (explicitProject?.repoUrl
        ? projectedProjects.find(
            (candidate) =>
              candidate.repoUrl !== undefined &&
              canonicalRepositoryIdentity(candidate.repoUrl) ===
                canonicalRepositoryIdentity(explicitProject.repoUrl!),
          )
        : explicitProject);
    if (!project) throw httpError(404, `Unknown project: ${projectId}`);
    const deployment = await createDeployment(project, request.hostId, request.path);
    return { project, deployment };
  };

  // Library discovery only needs deployment paths, so it reads the persisted
  // contexts rather than re-inferring them and re-probing git for every repo.
  const localProjectDeployments = () =>
    readProjects().deployments.filter(
      (deployment) => deployment.hostId === hostId && existsSync(deployment.path),
    );

  return {
    listExplicitProjects,
    listExplicitDeployments,
    persistProject,
    persistDeployment,
    deriveProjectsFromContexts,
    refreshProjects,
    readProjects,
    fleetProjects,
    defaultDeploymentPath,
    createDeployment,
    addProject,
    setupDeployment,
    localProjectDeployments,
  };
}
