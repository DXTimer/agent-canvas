import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { FilesystemContextRecord, SessionRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { insertSession, listSessions } from "../sessions/store";
import { createSessionWorktreeContext } from "../sessions/worktree-context";
import { commandPath } from "../system/commands";
import { createContextCleanupActions } from "./cleanup-actions";
import { inferFilesystemContext } from "./git-context";
import { listContexts, persistContext } from "./store";

function git(args: string[], cwd: string) {
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function createRegisteredManagedWorktree(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  const repo = join(root, "repo");
  const worktreePath = join(root, "worktree");
  mkdirSync(repo);
  git(["init", "-b", "main"], repo);
  git(["config", "user.email", "agent-canvas@example.test"], repo);
  git(["config", "user.name", "Agent Canvas"], repo);
  writeFileSync(join(repo, "README.md"), "# repo\n");
  mkdirSync(join(repo, ".wt"));
  writeFileSync(join(repo, ".wt", "worktrees.json"), "{}\n");
  git(["add", "README.md", ".wt/worktrees.json"], repo);
  git(["commit", "-m", "initial"], repo);
  git(["worktree", "add", "-b", "agent-canvas/cleanup-test", worktreePath], repo);

  const baseContext = inferFilesystemContext(repo, {
    hostId: "host-1",
    assertPathApproved: () => undefined,
  });
  const worktreeContext: FilesystemContextRecord = {
    ...inferFilesystemContext(worktreePath, {
      hostId: "host-1",
      assertPathApproved: () => undefined,
    }),
    type: "repo_worktree",
    managedBy: "agent-canvas",
    ownerSessionId: "session-cleanup-test",
    cleanupPolicy: "retain",
    createdFromContextId: baseContext.id,
  };
  persistContext(sqlite, baseContext);
  persistContext(sqlite, worktreeContext);

  return { root, sqlite, repo, worktreeContext };
}

const managedContext = (
  overrides: Partial<FilesystemContextRecord> = {},
): FilesystemContextRecord => ({
  id: "ctx-1",
  hostId: "host-1",
  path: "/tmp/agent-canvas-worktree",
  type: "repo_worktree",
  label: "agent-canvas-worktree",
  managedBy: "agent-canvas",
  ownerSessionId: "session-1",
  cleanupPolicy: "retain",
  createdAt: "2026-07-01T00:00:00.000Z",
  lastUsedAt: "2026-07-01T00:00:00.000Z",
  ...overrides,
});

const session = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "session-1",
  hostId: "host-1",
  contextId: "ctx-1",
  runtimeAdapter: "codex-cli",
  status: "stopped",
  disposition: "done",
  title: "Stopped work",
  prompt: "do it",
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:05:00.000Z",
  ...overrides,
});

test("context cleanup refuses unmanaged workspaces", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  persistContext(sqlite, managedContext({ managedBy: "user" }));

  const actions = createContextCleanupActions({
    db: sqlite,
    listContexts: () => listContexts(sqlite),
    listSessions: () => [],
    removeWorkspace: () => true,
  });

  await expect(actions.cleanupContext("ctx-1")).rejects.toThrow(
    "Only Agent Canvas managed contexts can be removed.",
  );
});

test("context cleanup refuses active sessions", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  persistContext(sqlite, managedContext());
  insertSession(sqlite, session({ status: "running" }));

  const actions = createContextCleanupActions({
    db: sqlite,
    listContexts: () => listContexts(sqlite),
    listSessions: () => listSessions(sqlite),
    removeWorkspace: () => true,
  });

  await expect(actions.cleanupContext("ctx-1")).rejects.toThrow(
    "Workspace has active sessions and cannot be removed.",
  );
});

test("context cleanup refuses sessions that are still stopping", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  persistContext(sqlite, managedContext());
  insertSession(sqlite, session({ status: "stopping" }));

  const actions = createContextCleanupActions({
    db: sqlite,
    listContexts: () => listContexts(sqlite),
    listSessions: () => listSessions(sqlite),
    removeWorkspace: () => true,
  });

  await expect(actions.cleanupContext("ctx-1")).rejects.toThrow(
    "Workspace has active sessions and cannot be removed.",
  );
});

test("context cleanup runs hooks, removes workspace, and deletes context row", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  persistContext(sqlite, managedContext());
  insertSession(sqlite, session({ status: "stopped" }));
  let removedPath = "";

  const actions = createContextCleanupActions({
    db: sqlite,
    listContexts: () => listContexts(sqlite),
    listSessions: () => listSessions(sqlite),
    inspectWorkspace: () => ({ hasUncommittedChanges: false, unpushedCommitCount: 0 }),
    removeWorkspace: (context) => {
      removedPath = context.path;
      return true;
    },
    runWorkspaceCleanupHooks: async () => ["project-preview-cleanup"],
  });

  const response = await actions.cleanupContext("ctx-1");

  expect(response).toEqual({
    contextId: "ctx-1",
    path: "/tmp/agent-canvas-worktree",
    removed: true,
    hooks: ["project-preview-cleanup"],
  });
  expect(removedPath).toBe("/tmp/agent-canvas-worktree");
  expect(listContexts(sqlite)).toEqual([]);
});

test("workspace removal requires an explicit terminal-session disposition", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  persistContext(sqlite, managedContext());
  insertSession(sqlite, session({ disposition: "open" }));

  const actions = createContextCleanupActions({
    db: sqlite,
    listContexts: () => listContexts(sqlite),
    listSessions: () => listSessions(sqlite),
    inspectWorkspace: () => ({ hasUncommittedChanges: false, unpushedCommitCount: 0 }),
    removeWorkspace: () => true,
  });

  await expect(actions.cleanupContext("ctx-1")).rejects.toThrow(
    "Mark every session using this workspace done or discarded before removing it.",
  );
});

test("local-only work is protected unless every referencing session is discarded", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  persistContext(sqlite, managedContext());
  insertSession(sqlite, session({ disposition: "done" }));

  const actions = createContextCleanupActions({
    db: sqlite,
    listContexts: () => listContexts(sqlite),
    listSessions: () => listSessions(sqlite),
    inspectWorkspace: () => ({ hasUncommittedChanges: true, unpushedCommitCount: 2 }),
    removeWorkspace: () => true,
  });

  await expect(actions.cleanupContext("ctx-1")).rejects.toThrow(
    "Workspace has uncommitted changes and 2 local-only commits.",
  );
});

test("discarded sessions explicitly allow removal of local-only work", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  persistContext(sqlite, managedContext());
  insertSession(sqlite, session({ disposition: "discarded" }));

  const actions = createContextCleanupActions({
    db: sqlite,
    listContexts: () => listContexts(sqlite),
    listSessions: () => listSessions(sqlite),
    inspectWorkspace: () => ({ hasUncommittedChanges: true, unpushedCommitCount: 1 }),
    removeWorkspace: () => true,
  });

  await expect(actions.cleanupContext("ctx-1")).resolves.toMatchObject({ removed: true });
});

test("superseded workspace accepts a carried done disposition but protects dirty work", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  persistContext(sqlite, managedContext());
  insertSession(
    sqlite,
    session({
      status: "running",
      disposition: "open",
      placement: { ownerHostId: "new-host", epoch: 2 },
    }),
  );
  const actions = createContextCleanupActions({
    db: sqlite,
    listContexts: () => listContexts(sqlite),
    listSessions: () => listSessions(sqlite),
    inspectWorkspace: () => ({ hasUncommittedChanges: true, unpushedCommitCount: 0 }),
    removeWorkspace: () => true,
  });

  await expect(
    actions.cleanupContext("ctx-1", {
      ownerSessionId: "session-1",
      cleanupIntent: "done",
    }),
  ).rejects.toThrow("Workspace has uncommitted changes");
});

test("explicit discard cleanup removes dirty superseded workspace", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  persistContext(sqlite, managedContext());
  insertSession(
    sqlite,
    session({
      status: "running",
      disposition: "open",
      placement: { ownerHostId: "new-host", epoch: 2 },
    }),
  );
  const actions = createContextCleanupActions({
    db: sqlite,
    listContexts: () => listContexts(sqlite),
    listSessions: () => listSessions(sqlite),
    inspectWorkspace: () => ({ hasUncommittedChanges: true, unpushedCommitCount: 1 }),
    removeWorkspace: () => true,
  });

  await expect(
    actions.cleanupContext("ctx-1", {
      ownerSessionId: "session-1",
      cleanupIntent: "discarded",
      discardChanges: true,
    }),
  ).resolves.toMatchObject({ removed: true });
});

test("done cleanup cannot carry destructive discard confirmation", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  persistContext(sqlite, managedContext());
  const actions = createContextCleanupActions({
    db: sqlite,
    listContexts: () => listContexts(sqlite),
    listSessions: () => [],
    removeWorkspace: () => true,
  });
  await expect(
    actions.cleanupContext("ctx-1", { cleanupIntent: "done", discardChanges: true }),
  ).rejects.toThrow("requires discard or delete cleanup");
});

test("unreferenced superseded workspace protects dirty work by default", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  persistContext(sqlite, managedContext());
  const actions = createContextCleanupActions({
    db: sqlite,
    listContexts: () => listContexts(sqlite),
    listSessions: () => [],
    inspectWorkspace: () => ({ hasUncommittedChanges: false, unpushedCommitCount: 3 }),
    removeWorkspace: () => true,
  });

  await expect(
    actions.cleanupContext("ctx-1", {
      ownerSessionId: "session-1",
      cleanupIntent: "done",
    }),
  ).rejects.toThrow("3 local-only commits");
  await expect(
    actions.cleanupContext("ctx-1", {
      ownerSessionId: "session-1",
      cleanupIntent: "delete",
      discardChanges: true,
    }),
  ).resolves.toMatchObject({ removed: true });
});

test("context cleanup removes a residual directory after wt deregisters the worktree", async () => {
  const { root, sqlite, repo, worktreeContext } = createRegisteredManagedWorktree(
    "agent-canvas-cleanup-residual-",
  );
  try {
    const fakeWtPath = join(root, "fake-wt");
    writeFileSync(
      fakeWtPath,
      [
        "#!/bin/sh",
        "set -eu",
        'git -C "$4" worktree remove --force "$2"',
        'mkdir -p "$2/residual"',
        'printf leftover > "$2/residual/generated.txt"',
      ].join("\n"),
    );
    chmodSync(fakeWtPath, 0o755);
    const actions = createContextCleanupActions({
      db: sqlite,
      listContexts: () => listContexts(sqlite),
      listSessions: () => [],
      wtPath: fakeWtPath,
    });

    const response = await actions.cleanupContext(worktreeContext.id, {
      ownerSessionId: worktreeContext.ownerSessionId,
      cleanupIntent: "delete",
      discardChanges: true,
    });

    expect(response.removed).toBe(true);
    expect(existsSync(worktreeContext.path)).toBe(false);
    expect(listContexts(sqlite).some((context) => context.id === worktreeContext.id)).toBe(false);
    expect(
      execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], {
        encoding: "utf8",
      }),
    ).not.toContain(worktreeContext.path);
  } finally {
    sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("context cleanup keeps its record when wt leaves the worktree registered", async () => {
  const { root, sqlite, worktreeContext } = createRegisteredManagedWorktree(
    "agent-canvas-cleanup-registered-",
  );
  try {
    const fakeWtPath = join(root, "fake-wt");
    writeFileSync(fakeWtPath, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeWtPath, 0o755);
    const actions = createContextCleanupActions({
      db: sqlite,
      listContexts: () => listContexts(sqlite),
      listSessions: () => [],
      wtPath: fakeWtPath,
    });

    await expect(
      actions.cleanupContext(worktreeContext.id, {
        ownerSessionId: worktreeContext.ownerSessionId,
        cleanupIntent: "delete",
        discardChanges: true,
      }),
    ).rejects.toThrow(`Worktree is still registered after cleanup: ${worktreeContext.path}`);

    expect(existsSync(worktreeContext.path)).toBe(true);
    expect(listContexts(sqlite).some((context) => context.id === worktreeContext.id)).toBe(true);
  } finally {
    sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(!commandPath("wt"))(
  "actual wt cleanup yields to the daemon event loop while removing the worktree",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-canvas-cleanup-wt-live-"));
    const sqlite = new Database(":memory:");
    try {
      initializeDaemonDatabase(sqlite);
      const repo = join(root, "repo");
      mkdirSync(repo);
      git(["init", "-b", "main"], repo);
      git(["config", "user.email", "agent-canvas@example.test"], repo);
      git(["config", "user.name", "Agent Canvas"], repo);
      writeFileSync(join(repo, "README.md"), "# repo\n");
      mkdirSync(join(repo, ".wt"));
      writeFileSync(
        join(repo, ".wt", "worktrees.json"),
        `${JSON.stringify({ "teardown-worktree": ["sleep 0.2"] })}\n`,
      );
      git(["add", "README.md", ".wt/worktrees.json"], repo);
      git(["commit", "-m", "initial"], repo);

      const baseContext = inferFilesystemContext(repo, {
        hostId: "host-1",
        assertPathApproved: () => undefined,
      });
      persistContext(sqlite, baseContext);
      const worktreeContext = await createSessionWorktreeContext({
        baseContext,
        request: { prompt: "Verify async cleanup", worktree: { create: true } },
        sessionId: "session-cleanup-wt-live-123456",
        title: "Verify async cleanup",
        assertLocalWritable: () => undefined,
        assertLocalPathApproved: () => undefined,
        inferContext: (path) =>
          inferFilesystemContext(path, {
            hostId: "host-1",
            assertPathApproved: () => undefined,
          }),
        persistContext: (context) => persistContext(sqlite, context),
        wtPath: commandPath("wt"),
      });
      const actions = createContextCleanupActions({
        db: sqlite,
        listContexts: () => listContexts(sqlite),
        listSessions: () => [],
        wtPath: commandPath("wt"),
      });
      let eventLoopTicks = 0;
      let heartbeat: ReturnType<typeof setInterval> | undefined;

      const response = await actions
        .cleanupContext(worktreeContext.id, {
          ownerSessionId: worktreeContext.ownerSessionId,
          cleanupIntent: "delete",
          discardChanges: true,
          onProgress: ({ phase }) => {
            if (phase === "removing") {
              heartbeat = setInterval(() => {
                eventLoopTicks += 1;
              }, 10);
            }
          },
        })
        .finally(() => {
          if (heartbeat) clearInterval(heartbeat);
        });

      expect(response.removed).toBe(true);
      expect(eventLoopTicks).toBeGreaterThanOrEqual(5);
      expect(existsSync(worktreeContext.path)).toBe(false);
      expect(listContexts(sqlite).some((context) => context.id === worktreeContext.id)).toBe(false);
    } finally {
      sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
