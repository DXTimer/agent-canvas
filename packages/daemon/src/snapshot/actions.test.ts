import { expect, test } from "bun:test";
import type {
  HostRecord,
  ProjectDeploymentRecord,
  ProjectRecord,
  SnapshotResponse,
} from "@agent-canvas/shared";
import { canonicalRepositoryIdentity } from "../projects/repository-identity";
import { stableId } from "../system/ids";
import { createSnapshotActions } from "./actions";

const localHost = { id: "local", pairing: { state: "paired" } } as HostRecord;
const remoteHost = { id: "remote", pairing: { state: "paired" } } as HostRecord;
const emptyRemoteSnapshot: SnapshotResponse = {
  host: remoteHost,
  hosts: [remoteHost],
  contexts: [],
  sessions: [],
  events: [],
  canvasNodes: [],
};

test("local-only snapshots do not recursively fetch paired daemon snapshots", async () => {
  let fetchCount = 0;
  const actions = createSnapshotActions({
    localHostId: localHost.id,
    fetchSnapshot: async () => {
      fetchCount += 1;
      return emptyRemoteSnapshot;
    },
    persistHost: () => undefined,
    getTrustRecord: () => undefined,
    upsertHost: () => localHost,
    listHosts: () => [localHost, remoteHost],
    refreshContexts: () => [],
    refreshProjects: () => ({ projects: [], deployments: [] }),
    listSessions: () => [],
    listSnapshotEvents: () => [],
    listProviderInstances: () => [],
    localSecretsSnapshot: () => ({ sources: [], keys: [] }),
    listAttention: () => [],
    listCanvases: () => [],
    listCanvasNodes: () => [],
    listCanvasLinks: () => [],
    listCanvasFrames: () => [],
  });

  await actions.snapshot("local");
  expect(fetchCount).toBe(0);

  await actions.snapshot("fleet");
  expect(fetchCount).toBe(1);
});

test("fleet snapshots deduplicate projects and deployments reported by multiple hosts", async () => {
  const httpsRemote = "https://github.com/ExampleOrg/sample-project.git";
  const sshRemote = "git@github.com:ExampleOrg/sample-project.git";
  const schemeLessRemote = "github.com/ExampleOrg/sample-project";
  const canonicalProjectId = stableId(`project:${canonicalRepositoryIdentity(httpsRemote)}`);
  const localProject: ProjectRecord = {
    id: canonicalProjectId,
    name: "Local project name",
    repoUrl: httpsRemote,
    defaultBranch: "main",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const sshProject: ProjectRecord = {
    ...localProject,
    id: stableId(`project:${sshRemote}`),
    name: "SSH alias",
    repoUrl: sshRemote,
  };
  const schemeLessProject: ProjectRecord = {
    ...localProject,
    id: stableId(`project:${schemeLessRemote}`),
    name: "sample",
    repoUrl: schemeLessRemote,
  };
  const localDeployment: ProjectDeploymentRecord = {
    id: stableId(`deployment:${localProject.id}:${remoteHost.id}:context-1`),
    projectId: localProject.id,
    hostId: remoteHost.id,
    contextId: "context-1",
    path: "/code/older-canonical",
    branch: "main",
    commit: "abc123",
    dirty: false,
    worktrees: 1,
    syncedAt: "2026-01-01T00:00:00.000Z",
  };
  const sshDeployment: ProjectDeploymentRecord = {
    ...localDeployment,
    id: stableId(`deployment:${sshProject.id}:${remoteHost.id}:context-1`),
    projectId: sshProject.id,
    path: "/code/newer-ssh",
    syncedAt: "2026-01-02T00:00:00.000Z",
  };
  const schemeLessDeployment: ProjectDeploymentRecord = {
    ...localDeployment,
    id: stableId(`deployment:${schemeLessProject.id}:${remoteHost.id}:context-1`),
    projectId: schemeLessProject.id,
    path: "/code/newest-scheme-less",
    syncedAt: "2026-01-03T00:00:00.000Z",
  };
  const remoteSnapshot: SnapshotResponse = {
    ...emptyRemoteSnapshot,
    projects: [sshProject, schemeLessProject],
    deployments: [sshDeployment, schemeLessDeployment],
  };
  const actions = createSnapshotActions({
    localHostId: localHost.id,
    fetchSnapshot: async () => remoteSnapshot,
    persistHost: () => undefined,
    getTrustRecord: () => undefined,
    upsertHost: () => localHost,
    listHosts: () => [localHost, remoteHost],
    refreshContexts: () => [],
    refreshProjects: () => ({
      projects: [localProject],
      deployments: [localDeployment],
    }),
    listSessions: () => [],
    listSnapshotEvents: () => [],
    listProviderInstances: () => [],
    localSecretsSnapshot: () => ({ sources: [], keys: [] }),
    listAttention: () => [],
    listCanvases: () => [],
    listCanvasNodes: () => [],
    listCanvasLinks: () => [],
    listCanvasFrames: () => [],
  });

  const snapshot = await actions.snapshot("fleet");

  expect(snapshot.projects).toEqual([localProject]);
  expect(snapshot.deployments).toEqual([
    {
      ...schemeLessDeployment,
      id: stableId(
        `deployment:${canonicalProjectId}:${remoteHost.id}:${schemeLessDeployment.contextId}`,
      ),
      projectId: canonicalProjectId,
    },
  ]);
});

test("fleet snapshots reject remote deployments that claim a different host", async () => {
  const repoUrl = "https://github.com/ExampleOrg/remote-project.git";
  const projectId = stableId(`project:${canonicalRepositoryIdentity(repoUrl)}`);
  const remoteProject: ProjectRecord = {
    id: projectId,
    name: "Remote project",
    repoUrl,
    defaultBranch: "main",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const remoteDeployment: ProjectDeploymentRecord = {
    id: stableId(`deployment:${projectId}:${remoteHost.id}:context-remote`),
    projectId,
    hostId: remoteHost.id,
    contextId: "context-remote",
    path: "/code/remote-project",
    branch: "main",
    commit: "abc123",
    dirty: false,
    worktrees: 1,
    syncedAt: "2026-08-21T00:00:00.000Z",
  };
  const remoteSnapshot: SnapshotResponse = {
    ...emptyRemoteSnapshot,
    projects: [remoteProject],
    deployments: [
      remoteDeployment,
      {
        ...remoteDeployment,
        id: stableId(`deployment:${projectId}:${localHost.id}:context-local-claim`),
        hostId: localHost.id,
        contextId: "context-local-claim",
      },
      {
        ...remoteDeployment,
        id: stableId(`deployment:${projectId}:other-host:context-other-claim`),
        hostId: "other-host",
        contextId: "context-other-claim",
      },
    ],
  };
  const actions = createSnapshotActions({
    localHostId: localHost.id,
    fetchSnapshot: async () => remoteSnapshot,
    persistHost: () => undefined,
    getTrustRecord: () => undefined,
    upsertHost: () => localHost,
    listHosts: () => [localHost, remoteHost],
    refreshContexts: () => [],
    refreshProjects: () => ({ projects: [], deployments: [] }),
    listSessions: () => [],
    listSnapshotEvents: () => [],
    listProviderInstances: () => [],
    localSecretsSnapshot: () => ({ sources: [], keys: [] }),
    listAttention: () => [],
    listCanvases: () => [],
    listCanvasNodes: () => [],
    listCanvasLinks: () => [],
    listCanvasFrames: () => [],
  });

  const snapshot = await actions.snapshot("fleet");

  expect(snapshot.deployments).toEqual([remoteDeployment]);
});

test("fleet snapshots envelope the fan-out outcome and local snapshots stay bare", async () => {
  const asleepHost = {
    id: "asleep",
    address: "http://asleep",
    pairing: { state: "paired" },
  } as HostRecord;
  const actions = createSnapshotActions({
    localHostId: localHost.id,
    fetchSnapshot: async (host) => {
      if (host.id === "asleep") throw new Error("asleep");
      return emptyRemoteSnapshot;
    },
    persistHost: () => undefined,
    getTrustRecord: () => undefined,
    upsertHost: () => localHost,
    listHosts: () => [localHost, remoteHost, asleepHost],
    refreshContexts: () => [],
    refreshProjects: () => ({ projects: [], deployments: [] }),
    listSessions: () => [],
    listSnapshotEvents: () => [],
    listProviderInstances: () => [],
    localSecretsSnapshot: () => ({ sources: [], keys: [] }),
    listAttention: () => [],
    listCanvases: () => [],
    listCanvasNodes: () => [],
    listCanvasLinks: () => [],
    listCanvasFrames: () => [],
  });

  const fleet = await actions.snapshot("fleet");
  expect(fleet.partial).toBe(true);
  expect(fleet.failures).toEqual([
    { hostId: "asleep", address: "http://asleep", message: "asleep" },
  ]);

  // Wire-compat: `?scope=local` is what paired daemons of possibly different
  // versions read, so it must not grow the envelope keys.
  const local = await actions.snapshot("local");
  expect(Object.hasOwn(local, "partial")).toBe(false);
  expect(Object.hasOwn(local, "failures")).toBe(false);
});

test("an unreachable paired host is demoted with its trust metadata preserved", async () => {
  const persisted: HostRecord[] = [];
  const pairedRemote = {
    id: "remote",
    address: "http://remote",
    lastSeen: "2026-08-20T00:00:00.000Z",
    pairing: { state: "paired", lastSeen: "2026-08-20T00:00:00.000Z", address: "http://remote" },
  } as HostRecord;
  const actions = createSnapshotActions({
    localHostId: localHost.id,
    fetchSnapshot: async () => {
      throw new Error("asleep");
    },
    persistHost: (host) => persisted.push(host),
    getTrustRecord: () =>
      ({
        publicKey: "trusted-key",
        pairedAt: "2026-08-01T00:00:00.000Z",
        approvedRoots: ["/code"],
        readOnly: true,
      }) as never,
    upsertHost: () => localHost,
    listHosts: () => [localHost, pairedRemote],
    refreshContexts: () => [],
    refreshProjects: () => ({ projects: [], deployments: [] }),
    listSessions: () => [],
    listSnapshotEvents: () => [],
    listProviderInstances: () => [],
    localSecretsSnapshot: () => ({ sources: [], keys: [] }),
    listAttention: () => [],
    listCanvases: () => [],
    listCanvasNodes: () => [],
    listCanvasLinks: () => [],
    listCanvasFrames: () => [],
  });

  await actions.snapshot("fleet");

  expect(persisted).toHaveLength(1);
  expect(persisted[0].status).toBe("offline");
  expect(persisted[0].pairing).toEqual({
    state: "error",
    lastSeen: "2026-08-20T00:00:00.000Z",
    address: "http://remote",
    publicKey: "trusted-key",
    pairedAt: "2026-08-01T00:00:00.000Z",
    approvedRoots: ["/code"],
    allowedRuntimeAdapters: undefined,
    terminalPermission: undefined,
    readOnly: true,
  });
});
