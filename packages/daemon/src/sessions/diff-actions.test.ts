import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { FilesystemContextRecord, SessionRecord } from "@agent-canvas/shared";
import { inferFilesystemContext } from "../contexts/git-context";
import { computeContextDiff, createSessionDiffActions } from "./diff-actions";

function git(args: string[], cwd: string) {
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function infer(path: string): FilesystemContextRecord {
  return inferFilesystemContext(path, { hostId: "host-1", assertPathApproved: () => undefined });
}

// init a repo on `main` with one commit (foo.txt tracked), add a worktree off it
// (the "fork" context), then in the worktree modify the tracked file and drop an
// untracked (agent-created) file — the shape the endpoint must surface.
function setupForkFixture() {
  const root = mkdtempSync(join(tmpdir(), "agent-canvas-diff-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(["init", "-b", "main"], repo);
  git(["config", "user.email", "agent-canvas@example.test"], repo);
  git(["config", "user.name", "Agent Canvas"], repo);
  writeFileSync(join(repo, "foo.txt"), "hello\n");
  writeFileSync(join(repo, "README.md"), "# repo\n");
  git(["add", "."], repo);
  git(["commit", "-m", "base"], repo);

  const baseContext = infer(repo);

  const worktree = join(root, "wt");
  git(["worktree", "add", "-b", "feature", worktree, "main"], repo);

  // Agent edits: modify a tracked file + create an untracked one.
  appendFileSync(join(worktree, "foo.txt"), "world\n");
  writeFileSync(join(worktree, "new.txt"), "brand new\n");

  const worktreeContext: FilesystemContextRecord = {
    ...infer(worktree),
    createdFromContextId: baseContext.id,
  };

  return { root, repo, worktree, baseContext, worktreeContext };
}

test("computeContextDiff surfaces tracked + untracked changes against the fork base", () => {
  const { baseContext, worktreeContext } = setupForkFixture();

  const diff = computeContextDiff(worktreeContext, [baseContext, worktreeContext]);

  expect(diff.notGit).toBeUndefined();
  expect(diff.baseKind).toBe("fork");
  expect(diff.stats.filesChanged).toBe(2);

  const foo = diff.files.find((f) => f.path === "foo.txt");
  expect(foo).toBeDefined();
  expect(foo?.changeKind).toBe("modified");
  expect(foo?.binary).toBe(false);
  expect(foo?.additions).toBe(1);
  expect(foo?.deletions).toBe(0);

  const created = diff.files.find((f) => f.path === "new.txt");
  expect(created).toBeDefined();
  expect(created?.changeKind).toBe("created");
  expect(created?.binary).toBe(false);
  expect(created?.additions).toBe(1);
  expect(created?.hunks[0]?.lines[0]).toEqual({ kind: "add", text: "brand new" });
});

test("createSessionDiffActions resolves session -> context and 404s unknown sessions", () => {
  const { baseContext, worktreeContext } = setupForkFixture();
  const session: SessionRecord = {
    id: "session-1",
    hostId: "host-1",
    contextId: worktreeContext.id,
    runtimeAdapter: "claude-code",
    status: "running",
    title: "t",
    prompt: "p",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const actions = createSessionDiffActions({
    getSession: (id) => (id === session.id ? session : undefined),
    listContexts: () => [baseContext, worktreeContext],
  });

  const diff = actions.sessionDiff(session.id);
  expect(diff.stats.filesChanged).toBe(2);
  expect(diff.files.some((f) => f.path === "new.txt" && f.changeKind === "created")).toBe(true);

  expect(() => actions.sessionDiff("nope")).toThrow(/Unknown session/);
});

test("computeContextDiff returns notGit for a non-git path", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-canvas-nongit-"));
  const context: FilesystemContextRecord = {
    id: "ctx-nongit",
    hostId: "host-1",
    path: dir,
    type: "arbitrary_directory",
    label: "nongit",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: "2026-01-01T00:00:00.000Z",
  };

  const diff = computeContextDiff(context, [context]);
  expect(diff.notGit).toBe(true);
  expect(diff.files).toEqual([]);
  expect(diff.stats).toEqual({ filesChanged: 0, additions: 0, deletions: 0 });
  expect(diff.baseRef).toBeUndefined();
});
