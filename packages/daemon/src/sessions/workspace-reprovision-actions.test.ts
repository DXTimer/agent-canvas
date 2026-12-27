import { expect, test } from "bun:test";
import type { FilesystemContextRecord, SessionRecord } from "@agent-canvas/shared";
import { createWorkspaceReprovisionActions } from "./workspace-reprovision-actions";

const baseContext: FilesystemContextRecord = {
  id: "base-1",
  hostId: "host-1",
  path: "/repo",
  type: "repo_main",
  label: "repo",
  repo: { root: "/repo", branch: "main", isWorktree: false },
  createdAt: "2026-07-01T00:00:00.000Z",
  lastUsedAt: "2026-07-01T00:00:00.000Z",
};

const worktreeContext: FilesystemContextRecord = {
  id: "ctx-1",
  hostId: "host-1",
  path: "/repo/worktrees/task-1",
  type: "repo_worktree",
  label: "task-1",
  repo: { root: "/repo/worktrees/task-1", branch: "agent-canvas/task-1", isWorktree: true },
  createdFromContextId: baseContext.id,
  createdAt: "2026-07-01T00:00:00.000Z",
  lastUsedAt: "2026-07-01T00:00:00.000Z",
};

const session: SessionRecord = {
  id: "session-1",
  hostId: "host-1",
  contextId: worktreeContext.id,
  runtimeAdapter: "claude-code",
  status: "stopped",
  title: "Rebuild me",
  prompt: "original task",
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:00:00.000Z",
};

function actionsFor(
  contexts: FilesystemContextRecord[],
  persisted: FilesystemContextRecord[] = [],
  rebuilds: Array<{ contextId: string; baseRepoRoot: string }> = [],
) {
  return createWorkspaceReprovisionActions({
    getSession: (sessionId) => (sessionId === session.id ? session : undefined),
    listContexts: () => contexts,
    persistContext: (context) => persisted.push(context),
    remoteHostForSession: async () => null,
    fetchSignedJson: async <T>() => ({}) as T,
    assertHostWritable: () => {},
    reprovisionWorktree: async ({ context, baseRepoRoot }) => {
      rebuilds.push({ contextId: context.id, baseRepoRoot });
      return { path: context.path, branch: context.repo?.branch ?? "", reattached: true };
    },
  });
}

test("rebuilding runs against the repository the worktree was cut from", async () => {
  const persisted: FilesystemContextRecord[] = [];
  const rebuilds: Array<{ contextId: string; baseRepoRoot: string }> = [];
  const actions = actionsFor([baseContext, worktreeContext], persisted, rebuilds);

  const response = await actions.reprovisionSessionWorkspace(session.id);

  // Not the worktree's own repo root — that is the directory that vanished.
  expect(rebuilds).toEqual([{ contextId: worktreeContext.id, baseRepoRoot: "/repo" }]);
  expect(response.workspace.path).toBe(worktreeContext.path);
  expect(response.workspace.reattached).toBe(true);
  expect(persisted[0]?.id).toBe(worktreeContext.id);
});

test("rebuilding refuses a session whose base repository is no longer registered", async () => {
  const rebuilds: Array<{ contextId: string; baseRepoRoot: string }> = [];
  const actions = actionsFor([worktreeContext], [], rebuilds);

  await expect(actions.reprovisionSessionWorkspace(session.id)).rejects.toThrow(
    "no longer registered",
  );
  expect(rebuilds).toEqual([]);
});

test("rebuilding refuses a checkout Agent Canvas did not create", async () => {
  const rebuilds: Array<{ contextId: string; baseRepoRoot: string }> = [];
  const actions = actionsFor(
    [baseContext, { ...worktreeContext, type: "repo_main" }],
    [],
    rebuilds,
  );

  await expect(actions.reprovisionSessionWorkspace(session.id)).rejects.toThrow(
    "Only a managed worktree workspace can be rebuilt",
  );
  expect(rebuilds).toEqual([]);
});
