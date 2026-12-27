import { expect, test } from "bun:test";
import type {
  BootstrapResponse,
  HostRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
  ProviderInstanceRecord,
  SessionRecord,
} from "@agent-canvas/shared";
import { stableId } from "../system/ids";
import { canonicalRepositoryIdentity } from "../projects/repository-identity";
import { createBootstrapActions } from "./actions";
import type { BootstrapCacheEntry } from "./cache-store";

const localHost = {
  id: "local",
  name: "Local",
  address: "http://127.0.0.1:4127",
  pairing: { state: "paired" },
} as HostRecord;
const remoteHost = {
  id: "remote",
  name: "Remote",
  address: "http://remote:4127",
  pairing: { state: "paired" },
} as HostRecord;

function session(id: string, hostId = localHost.id): SessionRecord {
  return {
    id,
    hostId,
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "running",
    title: id,
    prompt: "work",
    createdAt: "2026-07-31T00:00:00.000Z",
    updatedAt: "2026-07-31T00:00:00.000Z",
  };
}

function actions(overrides: Partial<Parameters<typeof createBootstrapActions>[0]> = {}) {
  const cache = new Map<string, BootstrapCacheEntry>();
  return createBootstrapActions({
    localHostId: localHost.id,
    now: () => "2026-07-31T12:00:00.000Z",
    upsertHost: () => localHost,
    listHosts: () => [localHost, remoteHost],
    getTrustRecord: () => undefined,
    listContexts: () => [],
    readProjects: () => ({ projects: [], deployments: [] }),
    listBootstrapSessions: () => ({
      sessions: [session("local-session")],
      truncated: false,
    }),
    listBootstrapEvents: () => [],
    listAttention: () => [],
    listCanvases: () => [],
    listProviderInstances: () => [],
    fetchBootstrap: async () => {
      throw new Error("not configured");
    },
    markHostFetchFailed: () => undefined,
    listCachedBootstraps: () => [...cache.values()],
    recordBootstrapSuccess: async (hostId, bootstrap, observedAt) => {
      cache.set(hostId, {
        hostId,
        bootstrap,
        observedAt,
        lastAttemptAt: observedAt,
      });
    },
    recordBootstrapFailure: async (hostId, lastAttemptAt, error) => {
      cache.set(hostId, {
        ...(cache.get(hostId) ?? { hostId, lastAttemptAt }),
        lastAttemptAt,
        error,
      });
    },
    ...overrides,
  });
}

test("local bootstrap is bounded data assembled without remote host calls", () => {
  let remoteFetches = 0;
  const bootstrap = actions({
    fetchBootstrap: async () => {
      remoteFetches += 1;
      throw new Error("must not run");
    },
  }).localBootstrap();

  expect(remoteFetches).toBe(0);
  expect(bootstrap.scope).toBe("local");
  expect(bootstrap.sessions.map((item) => item.id)).toEqual(["local-session"]);
  expect("usage" in bootstrap).toBe(false);
  expect("canvasNodes" in bootstrap).toBe(false);
  expect("secrets" in bootstrap).toBe(false);
});

test("fleet bootstrap returns local data and explicit partial failure metadata", async () => {
  let markedOffline = false;
  const bootstrap = await actions({
    fetchBootstrap: async () => {
      throw new Error("deadline exceeded");
    },
    markHostFetchFailed: () => {
      markedOffline = true;
    },
  }).refreshFleetBootstrap();

  expect(markedOffline).toBe(true);
  expect(bootstrap.partial).toBe(true);
  expect(bootstrap.failures).toEqual([
    {
      hostId: "remote",
      address: "http://remote:4127",
      message: "deadline exceeded",
    },
  ]);
  expect(bootstrap.sessions.map((item) => item.id)).toEqual(["local-session"]);
});

test("fleet bootstrap accepts bounded records only from the registered remote host", async () => {
  const remoteBootstrap: BootstrapResponse = {
    version: 1,
    scope: "local",
    generatedAt: "2026-07-31T12:00:00.000Z",
    partial: false,
    freshness: [
      {
        hostId: remoteHost.id,
        state: "fresh",
        observedAt: "2026-07-31T12:00:00.000Z",
      },
    ],
    failures: [],
    truncated: {
      contexts: false,
      projects: false,
      deployments: false,
      sessions: false,
      attention: false,
      canvases: false,
    },
    hosts: [remoteHost],
    contexts: [],
    projects: [],
    deployments: [],
    sessions: [session("remote-session", remoteHost.id), session("spoofed", "other")],
    events: [],
    attention: [],
    canvases: [],
    providerInstances: [],
  };
  const bootstrap = await actions({
    fetchBootstrap: async () => remoteBootstrap,
  }).refreshFleetBootstrap();

  expect(bootstrap.sessions.map((item) => item.id)).toEqual(["local-session", "remote-session"]);
});

test("fleet bootstrap collapses repository aliases before they reach the UI snapshot", async () => {
  const httpsRemote = "https://github.com/ExampleOrg/sample-project.git";
  const sshRemote = "git@github.com:ExampleOrg/sample-project.git";
  const schemeLessRemote = "github.com/ExampleOrg/sample-project";
  const canonicalProjectId = stableId(`project:${canonicalRepositoryIdentity(httpsRemote)}`);
  const canonicalProject: ProjectRecord = {
    id: canonicalProjectId,
    name: "sample-project",
    repoUrl: httpsRemote,
    defaultBranch: "main",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const sshProject: ProjectRecord = {
    ...canonicalProject,
    id: stableId(`project:${sshRemote}`),
    name: "SSH alias",
    repoUrl: sshRemote,
  };
  const schemeLessProject: ProjectRecord = {
    ...canonicalProject,
    id: stableId(`project:${schemeLessRemote}`),
    name: "sample",
    repoUrl: schemeLessRemote,
  };
  const deployment = (
    projectId: string,
    path: string,
    syncedAt: string,
  ): ProjectDeploymentRecord => ({
    id: stableId(`deployment:${projectId}:${remoteHost.id}:context-shared`),
    projectId,
    hostId: remoteHost.id,
    contextId: "context-shared",
    path,
    branch: "main",
    commit: "abc123",
    dirty: false,
    worktrees: 1,
    syncedAt,
  });
  const localDeployment = deployment(
    canonicalProject.id,
    "/work/older-canonical",
    "2026-08-20T10:00:00.000Z",
  );
  const sshDeployment = deployment(sshProject.id, "/work/newer-ssh", "2026-08-21T10:00:00.000Z");
  const schemeLessDeployment = deployment(
    schemeLessProject.id,
    "/work/newest-scheme-less",
    "2026-08-21T11:00:00.000Z",
  );
  const remoteBootstrap: BootstrapResponse = {
    version: 1,
    scope: "local",
    generatedAt: "2026-07-31T12:00:00.000Z",
    partial: false,
    freshness: [{ hostId: remoteHost.id, state: "fresh" }],
    failures: [],
    truncated: {
      contexts: false,
      projects: false,
      deployments: false,
      sessions: false,
      attention: false,
      canvases: false,
    },
    hosts: [remoteHost],
    contexts: [],
    projects: [sshProject, schemeLessProject],
    deployments: [sshDeployment, schemeLessDeployment],
    sessions: [],
    events: [],
    attention: [],
    canvases: [],
    providerInstances: [],
  };

  const bootstrap = await actions({
    readProjects: () => ({
      projects: [canonicalProject],
      deployments: [localDeployment],
    }),
    fetchBootstrap: async () => remoteBootstrap,
  }).refreshFleetBootstrap();

  expect(bootstrap.projects).toEqual([canonicalProject]);
  expect(bootstrap.deployments).toEqual([
    {
      ...schemeLessDeployment,
      id: stableId(
        `deployment:${canonicalProjectId}:${remoteHost.id}:${schemeLessDeployment.contextId}`,
      ),
      projectId: canonicalProjectId,
    },
  ]);
});

test("fleet bootstrap retains same-slug profiles on distinct owning hosts", async () => {
  const profile = (hostId: string) =>
    ({
      id: "claude-sdk",
      hostId,
      enabled: true,
      transport: "claude-sdk",
      kind: "claude-code",
    }) as ProviderInstanceRecord;
  const remote = actions({
    localHostId: remoteHost.id,
    upsertHost: () => remoteHost,
    listProviderInstances: () => [profile(remoteHost.id)],
  }).localBootstrap();
  const bootstrap = await actions({
    listProviderInstances: () => [profile(localHost.id)],
    fetchBootstrap: async () => remote,
  }).refreshFleetBootstrap();
  expect(bootstrap.providerInstances.map((instance) => [instance.hostId, instance.id])).toEqual([
    ["local", "claude-sdk"],
    ["remote", "claude-sdk"],
  ]);
});
