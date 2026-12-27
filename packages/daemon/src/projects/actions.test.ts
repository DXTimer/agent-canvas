import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  FilesystemContextRecord,
  HostRecord,
  ProjectDeploymentRecord,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { stableId } from "../system/ids";
import { createProjectActions } from "./actions";
import { canonicalRepositoryIdentity } from "./repository-identity";

const localHostId = "host-local";
const remoteHost = {
  id: "host-remote",
  address: "http://mac-mini.test",
  pairing: { state: "paired" },
} as HostRecord;
const secondRemoteHost = {
  id: "host-remote-2",
  address: "http://mac-studio.test",
  pairing: { state: "paired" },
} as HostRecord;

function projectActions(
  db: Database,
  context: FilesystemContextRecord,
  fetchSignedJson: (host: HostRecord, url: string) => Promise<unknown>,
  remoteHosts: HostRecord[] = [remoteHost],
) {
  const contexts: FilesystemContextRecord[] = [];
  return createProjectActions({
    db,
    hostId: localHostId,
    defaultDeploymentRoot: () => tmpdir(),
    listContexts: () => contexts,
    refreshContexts: () => contexts,
    persistContext: (candidate) => contexts.push(candidate),
    inferContext: () => context,
    pairedRemoteHosts: () => remoteHosts,
    markHostFetchFailed: () => undefined,
    listHosts: () => remoteHosts,
    assertHostWritable: () => undefined,
    assertPathApprovedForHost: () => undefined,
    assertLocalWritable: () => undefined,
    assertLocalPathApproved: () => undefined,
    fetchSignedJson: fetchSignedJson as never,
    now: () => "2026-07-21T00:00:00.000Z",
  });
}

test("an existing Git folder uses its detected remote identity and source deployment", async () => {
  const sourcePath = mkdtempSync(join(tmpdir(), "agent-canvas-project-"));
  const remote = "git@github.com:DXTimer/agent-canvas.git";
  const projectId = stableId(`project:${canonicalRepositoryIdentity(remote)}`);
  const context: FilesystemContextRecord = {
    id: "context-local",
    hostId: localHostId,
    path: sourcePath,
    type: "repo_main",
    label: "agent-canvas",
    repo: { root: sourcePath, branch: "main", remote },
    createdAt: "2026-07-20T00:00:00.000Z",
    lastUsedAt: "2026-07-20T00:00:00.000Z",
  };
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let remoteRequestCount = 0;
  const remoteDeployment: ProjectDeploymentRecord = {
    id: "deployment-remote",
    projectId,
    hostId: remoteHost.id,
    contextId: "context-remote",
    path: "/Users/me/code/agent-canvas",
    branch: "main",
    commit: "def456",
    dirty: false,
    worktrees: 0,
    syncedAt: "2026-07-21T00:00:00.000Z",
  };
  const actions = projectActions(db, context, async () => {
    remoteRequestCount += 1;
    return { project: {}, deployments: [remoteDeployment] };
  });

  try {
    const result = await actions.addProject({
      name: "agent-canvas",
      source: { kind: "local", path: sourcePath },
      deployments: [
        { hostId: localHostId, path: "~/code/agent-canvas" },
        { hostId: remoteHost.id },
      ],
    });

    expect(result.project).toMatchObject({
      id: projectId,
      repoUrl: remote,
    });
    expect(result.deployments.map((deployment) => deployment.contextId)).toEqual([
      context.id,
      remoteDeployment.contextId,
    ]);
    expect(remoteRequestCount).toBe(1);
    expect(db.prepare("SELECT id, repo_url FROM projects").all()).toEqual([
      { id: projectId, repo_url: remote },
    ]);
  } finally {
    db.close();
    rmSync(sourcePath, { recursive: true, force: true });
  }
});

test("readProjects includes lightweight wt provisioning status", () => {
  const sourcePath = mkdtempSync(join(tmpdir(), "agent-canvas-project-"));
  mkdirSync(join(sourcePath, ".wt"));
  writeFileSync(join(sourcePath, ".wt", "worktrees.json"), "{}\n");
  const context: FilesystemContextRecord = {
    id: "context-local",
    hostId: localHostId,
    path: sourcePath,
    type: "repo_main",
    label: "agent-canvas",
    repo: { root: sourcePath, branch: "main", remote: "git@example.com:agent-canvas.git" },
    createdAt: "2026-07-20T00:00:00.000Z",
    lastUsedAt: "2026-07-20T00:00:00.000Z",
  };
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const actions = projectActions(db, context, async () => ({}));

  try {
    const deployment = actions
      .readProjects([context])
      .deployments.find((candidate) => candidate.contextId === context.id);
    expect(deployment?.wtProvisioned).toBe(true);
  } finally {
    db.close();
    rmSync(sourcePath, { recursive: true, force: true });
  }
});

test("a local-only folder rejects remote setup without persisting a project", async () => {
  const sourcePath = mkdtempSync(join(tmpdir(), "agent-canvas-project-"));
  const context: FilesystemContextRecord = {
    id: "context-local",
    hostId: localHostId,
    path: sourcePath,
    type: "arbitrary_directory",
    label: "local-project",
    createdAt: "2026-07-20T00:00:00.000Z",
    lastUsedAt: "2026-07-20T00:00:00.000Z",
  };
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let remoteRequestCount = 0;
  const actions = projectActions(db, context, async () => {
    remoteRequestCount += 1;
    return {};
  });

  try {
    await expect(
      actions.addProject({
        name: "local-project",
        source: { kind: "local", path: sourcePath },
        deployments: [{ hostId: remoteHost.id }],
      }),
    ).rejects.toThrow("cannot be set up on another machine without a git remote");
    expect(remoteRequestCount).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS count FROM projects").get()).toEqual({ count: 0 });
  } finally {
    db.close();
    rmSync(sourcePath, { recursive: true, force: true });
  }
});

test("a failed remote clone does not leave an orphan project row", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const unusedContext: FilesystemContextRecord = {
    id: "unused",
    hostId: localHostId,
    path: tmpdir(),
    type: "arbitrary_directory",
    label: "unused",
    createdAt: "2026-07-20T00:00:00.000Z",
    lastUsedAt: "2026-07-20T00:00:00.000Z",
  };
  const actions = projectActions(db, unusedContext, async () => {
    throw new Error("clone timed out");
  });

  try {
    await expect(
      actions.addProject({
        name: "agent-canvas",
        source: { kind: "git", repoUrl: "https://example.com/agent-canvas.git" },
        deployments: [{ hostId: remoteHost.id }],
      }),
    ).rejects.toThrow("clone timed out");
    expect(db.prepare("SELECT COUNT(*) AS count FROM projects").get()).toEqual({ count: 0 });
  } finally {
    db.close();
  }
});

test("setup through a legacy project ID provisions the canonical project", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const sshRemote = "git@github.com:ExampleOrg/sample-project.git";
  const httpsRemote = canonicalRepositoryIdentity(sshRemote);
  const legacyProjectId = stableId(`project:${sshRemote}`);
  const canonicalProjectId = stableId(`project:${httpsRemote}`);
  const createdAt = "2026-07-21T00:00:00.000Z";
  const insertProject = db.prepare(
    "INSERT INTO projects (id, name, repo_url, default_branch, created_at) VALUES (?, ?, ?, 'main', ?)",
  );
  insertProject.run(legacyProjectId, "Legacy events", sshRemote, createdAt);
  insertProject.run(canonicalProjectId, "sample-project", httpsRemote, createdAt);
  const unusedContext: FilesystemContextRecord = {
    id: "unused",
    hostId: localHostId,
    path: tmpdir(),
    type: "arbitrary_directory",
    label: "unused",
    createdAt,
    lastUsedAt: createdAt,
  };
  const deployment: ProjectDeploymentRecord = {
    id: stableId(`deployment:${canonicalProjectId}:${remoteHost.id}:context-remote`),
    projectId: canonicalProjectId,
    hostId: remoteHost.id,
    contextId: "context-remote",
    path: "/code/sample-project",
    branch: "main",
    commit: "abc123",
    dirty: false,
    worktrees: 0,
    syncedAt: createdAt,
  };
  const actions = projectActions(db, unusedContext, async () => ({
    project: {},
    deployments: [deployment],
  }));

  try {
    const result = await actions.setupDeployment(legacyProjectId, {
      projectId: legacyProjectId,
      hostId: remoteHost.id,
    });

    expect(result.project).toMatchObject({
      id: canonicalProjectId,
      name: "sample-project",
      repoUrl: httpsRemote,
    });
    expect(result.deployment.projectId).toBe(canonicalProjectId);
  } finally {
    db.close();
  }
});

test("partial remote setup waits for every target and keeps its project coherent", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const repoUrl = "https://example.com/agent-canvas.git";
  const projectId = stableId(`project:${canonicalRepositoryIdentity(repoUrl)}`);
  const unusedContext: FilesystemContextRecord = {
    id: "unused",
    hostId: localHostId,
    path: tmpdir(),
    type: "arbitrary_directory",
    label: "unused",
    createdAt: "2026-07-20T00:00:00.000Z",
    lastUsedAt: "2026-07-20T00:00:00.000Z",
  };
  let finishSuccessfulSetup!: () => void;
  const successfulSetup = new Promise<void>((resolve) => (finishSuccessfulSetup = resolve));
  const actions = projectActions(
    db,
    unusedContext,
    async (host) => {
      if (host.id === secondRemoteHost.id) throw new Error("second clone failed");
      await successfulSetup;
      return {
        project: {},
        deployments: [
          {
            id: "deployment-remote",
            projectId,
            hostId: remoteHost.id,
            contextId: "context-remote",
            path: "/code/agent-canvas",
            branch: "main",
            commit: "abc123",
            dirty: false,
            worktrees: 0,
            syncedAt: "2026-07-21T00:00:00.000Z",
          },
        ],
      };
    },
    [remoteHost, secondRemoteHost],
  );

  try {
    const pending = actions.addProject({
      name: "agent-canvas",
      source: { kind: "git", repoUrl },
      deployments: [{ hostId: remoteHost.id }, { hostId: secondRemoteHost.id }],
    });
    let settled = false;
    void pending.catch(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    finishSuccessfulSetup();
    await expect(pending).rejects.toThrow("second clone failed");
    expect(db.prepare("SELECT id, repo_url FROM projects").all()).toEqual([
      { id: projectId, repo_url: repoUrl },
    ]);
  } finally {
    db.close();
  }
});
