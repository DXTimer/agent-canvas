import type {
  AddProjectRequest,
  FilesystemContextRecord,
  HostRecord,
  ProjectRecord,
  SetupDeploymentRequest,
} from "@agent-canvas/shared";
import { createContextActions } from "../contexts/actions";
import { createProjectActions } from "./actions";

type ProjectActionDatabaseStatement = {
  get<T = Record<string, never>>(...params: unknown[]): T;
  all<T = Record<string, never>>(...params: unknown[]): T[];
  run(...params: unknown[]): unknown;
};

type ProjectActionDatabase = {
  prepare(sql: string): ProjectActionDatabaseStatement;
};

type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

type CreateDaemonProjectActionsOptions = {
  db: ProjectActionDatabase;
  hostId: string;
  /** Read per call: the local host's approved roots change without a restart. */
  allowedRoots: () => string[];
  repoRoot: string;
  pairedRemoteHosts: () => HostRecord[];
  markHostFetchFailed: (host: HostRecord) => void;
  listHosts: () => HostRecord[];
  assertHostWritable: (host: HostRecord, action: string) => void;
  assertPathApprovedForHost: (host: HostRecord, path: string, action: string) => void;
  assertLocalWritable: (action: string) => void;
  assertLocalPathApproved: (path: string, action: string) => void;
  fetchSignedJson: FetchSignedJson;
  now: () => string;
};

export function createDaemonProjectActions({
  db,
  hostId,
  allowedRoots,
  repoRoot,
  pairedRemoteHosts,
  markHostFetchFailed,
  listHosts,
  assertHostWritable,
  assertPathApprovedForHost,
  assertLocalWritable,
  assertLocalPathApproved,
  fetchSignedJson,
  now,
}: CreateDaemonProjectActionsOptions) {
  const contextActions = createContextActions({
    db,
    hostId,
    allowedRoots,
    assertLocalPathApproved,
    pairedRemoteHosts,
    markHostFetchFailed,
    fetchSignedJson,
  });

  function inferContext(path: string): FilesystemContextRecord {
    return contextActions.inferContext(path);
  }

  function persistContext(context: FilesystemContextRecord) {
    contextActions.persistContext(context);
  }

  function refreshContexts() {
    return contextActions.refreshContexts();
  }

  function listContexts(): FilesystemContextRecord[] {
    return contextActions.listContexts();
  }

  function fleetContexts() {
    return contextActions.fleetContexts();
  }

  const projectActions = createProjectActions({
    db,
    hostId,
    defaultDeploymentRoot: () => allowedRoots()[0] ?? repoRoot,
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
  });

  function refreshProjects(contexts = listContexts()) {
    return projectActions.refreshProjects(contexts);
  }

  function readProjects(contexts = listContexts()) {
    return projectActions.readProjects(contexts);
  }

  function persistProject(project: ProjectRecord) {
    return projectActions.persistProject(project);
  }

  function fleetProjects(contexts = refreshContexts()) {
    return projectActions.fleetProjects(contexts);
  }

  function defaultDeploymentPath(project: ProjectRecord) {
    return projectActions.defaultDeploymentPath(project);
  }

  function createDeployment(project: ProjectRecord, hostIdForDeployment: string, path?: string) {
    return projectActions.createDeployment(project, hostIdForDeployment, path);
  }

  function addProject(request: AddProjectRequest) {
    return projectActions.addProject(request);
  }

  function setupDeployment(projectId: string, request: SetupDeploymentRequest) {
    return projectActions.setupDeployment(projectId, request);
  }

  function localProjectDeployments() {
    return projectActions.localProjectDeployments();
  }

  return {
    inferContext,
    persistContext,
    refreshContexts,
    listContexts,
    fleetContexts,
    refreshProjects,
    readProjects,
    persistProject,
    fleetProjects,
    defaultDeploymentPath,
    createDeployment,
    addProject,
    setupDeployment,
    localProjectDeployments,
  };
}
