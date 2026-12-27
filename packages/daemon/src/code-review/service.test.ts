import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalReviewService } from "./service";

const roots: string[] = [];
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "canvas-review-test-"));
  roots.push(root);
  git(root, "init", "-b", "main");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.invalid");
  await writeFile(join(root, "file.txt"), "one\ntwo\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "initial");
  return root;
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("real local Git review acceptance", () => {
  test("checkpoint hashes equal-size working edits even when copied index stat entries match", async () => {
    const root = await fixture();
    const service = new LocalReviewService();
    const path = join(root, "file.txt");
    const timestamp = new Date("2020-01-01T00:00:00Z");
    // Make the otherwise timing-dependent copied-index cache condition deterministic.
    git(root, "config", "core.trustctime", "false");
    await writeFile(path, "one\nstaged\n");
    await utimes(path, timestamp, timestamp);
    git(root, "add", "file.txt");
    await writeFile(path, "one\nbefore\n");
    await utimes(path, timestamp, timestamp);
    const originalIndex = await readFile(join(root, ".git/index"));
    const checkpoint = await service.checkpoint({
      repositoryPath: root,
      sessionId: "s",
      turnId: "t",
      phase: "before",
    });
    expect(git(root, "show", `${checkpoint.tree}:file.txt`)).toBe("one\nbefore");
    expect(git(root, "show", `${checkpoint.indexTree}:file.txt`)).toBe("one\nstaged");
    expect(await readFile(join(root, ".git/index"))).toEqual(originalIndex);
  });

  test("captures staged/unstaged/untracked state without changing HEAD, branch or the real index; binds comments to immutable snapshots", async () => {
    const root = await fixture(),
      service = new LocalReviewService();
    await writeFile(join(root, "file.txt"), "one\nstaged\n");
    git(root, "add", "file.txt");
    await writeFile(join(root, "file.txt"), "one\nworking\n");
    await writeFile(join(root, "untracked.txt"), "new\n");
    const index = await readFile(join(root, ".git/index")),
      head = git(root, "rev-parse", "HEAD"),
      branch = git(root, "symbolic-ref", "HEAD");
    const before = await service.checkpoint({
      repositoryPath: root,
      sessionId: "s",
      turnId: "t",
      phase: "before",
    });
    await writeFile(join(root, "file.txt"), "one\nafter\n");
    const after = await service.checkpoint({
      repositoryPath: root,
      sessionId: "s",
      turnId: "t",
      phase: "after",
    });
    const snapshot = await service.diff({
      repositoryPath: root,
      sessionId: "s",
      scope: "turn",
      beforeCheckpointId: before.id,
      afterCheckpointId: after.id,
    });
    expect(snapshot.files[0]?.path).toBe("file.txt");
    const comment = await service.addComment({
      repositoryPath: root,
      sessionId: "s",
      snapshotId: snapshot.id,
      path: "file.txt",
      side: "new",
      line: 2,
      body: "Check this line",
    });
    await writeFile(join(root, "file.txt"), "entirely different\n");
    expect((await service.listComments(root, "s"))[0]).toEqual(comment);
    expect(await readFile(join(root, ".git/index"))).toEqual(index);
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
    expect(git(root, "symbolic-ref", "HEAD")).toBe(branch);
    expect(git(root, "show", `${before.commit}:untracked.txt`)).toBe("new");
    await expect(
      service.addComment({
        repositoryPath: root,
        sessionId: "s",
        snapshotId: snapshot.id,
        path: "file.txt",
        side: "new",
        line: 100,
        body: "invalid",
      }),
    ).rejects.toThrow("selected line");
    expect((await service.listCheckpoints(root, "s")).length).toBe(2);
  });

  test("restores only an isolated idle worktree with an unchanged reviewed tree, preserves HEAD and staging, and retains a backup", async () => {
    const root = await fixture(),
      worktree = `${root}-linked`;
    roots.push(worktree);
    git(root, "worktree", "add", "-b", "isolated", worktree);
    const service = new LocalReviewService();
    await writeFile(join(worktree, "file.txt"), "staged\n");
    git(worktree, "add", "file.txt");
    await writeFile(join(worktree, "file.txt"), "checkpoint\n");
    await writeFile(join(worktree, "untracked.txt"), "checkpoint untracked\n");
    const checkpoint = await service.checkpoint({
      repositoryPath: worktree,
      sessionId: "s",
      turnId: "t",
      phase: "before",
    });
    await writeFile(join(worktree, "file.txt"), "later\n");
    await writeFile(join(worktree, "later.txt"), "later untracked\n");
    const snapshot = await service.diff({
      repositoryPath: worktree,
      sessionId: "s",
      scope: "working-tree",
    });
    let checks = 0;
    const restored = await service.restoreCheckpoint({
      repositoryPath: worktree,
      sessionId: "s",
      checkpointId: checkpoint.id,
      expectedWorktreeTree: snapshot.worktreeTree,
      assertExclusive: () => {
        checks++;
      },
    });
    expect(checks).toBe(2);
    expect(restored.backup.phase).toBe("restore-backup");
    expect(await readFile(join(worktree, "file.txt"), "utf8")).toBe("checkpoint\n");
    expect(await readFile(join(worktree, "untracked.txt"), "utf8")).toBe("checkpoint untracked\n");
    await expect(readFile(join(worktree, "later.txt"))).rejects.toThrow();
    expect(git(worktree, "show", ":file.txt")).toBe("staged");
    expect(git(root, "show", "HEAD:file.txt")).toBe("one\ntwo");
    await expect(
      service.restoreCheckpoint({
        repositoryPath: worktree,
        sessionId: "s",
        checkpointId: checkpoint.id,
        expectedWorktreeTree: snapshot.worktreeTree,
        assertExclusive: () => {},
      }),
    ).rejects.toThrow("changed since review");
    await expect(
      service.restoreCheckpoint({
        repositoryPath: root,
        sessionId: "s",
        checkpointId: checkpoint.id,
        expectedWorktreeTree: snapshot.worktreeTree,
        assertExclusive: () => {},
      }),
    ).rejects.toThrow("isolated linked");
    const current = await service.diff({
      repositoryPath: worktree,
      sessionId: "s",
      scope: "working-tree",
    });
    await expect(
      service.restoreCheckpoint({
        repositoryPath: worktree,
        sessionId: "s",
        checkpointId: checkpoint.id,
        expectedWorktreeTree: current.worktreeTree,
        assertExclusive: () => {
          throw new Error("shared session");
        },
      }),
    ).rejects.toThrow("shared session");
  });

  test("sharing discovered at the final restore check preserves files, branch and index", async () => {
    const root = await fixture(),
      worktree = `${root}-late-shared`;
    roots.push(worktree);
    git(root, "worktree", "add", "-b", "late-shared", worktree);
    const service = new LocalReviewService();
    const checkpoint = await service.checkpoint({
      repositoryPath: worktree,
      sessionId: "s",
      turnId: "t",
      phase: "before",
    });
    await writeFile(join(worktree, "file.txt"), "later staged\n");
    git(worktree, "add", "file.txt");
    await writeFile(join(worktree, "file.txt"), "later working\n");
    const snapshot = await service.diff({
      repositoryPath: worktree,
      sessionId: "s",
      scope: "working-tree",
    });
    const indexPath = git(worktree, "rev-parse", "--git-path", "index");
    const index = await readFile(indexPath);
    const head = git(worktree, "rev-parse", "HEAD");
    const branch = git(worktree, "symbolic-ref", "HEAD");
    let checks = 0;
    await expect(
      service.restoreCheckpoint({
        repositoryPath: worktree,
        sessionId: "s",
        checkpointId: checkpoint.id,
        expectedWorktreeTree: snapshot.worktreeTree,
        assertExclusive: () => {
          if (++checks === 2) throw new Error("Another session shares this worktree.");
        },
      }),
    ).rejects.toThrow("Another session shares this worktree.");
    expect(checks).toBe(2);
    expect(await readFile(join(worktree, "file.txt"), "utf8")).toBe("later working\n");
    expect(await readFile(indexPath)).toEqual(index);
    expect(git(worktree, "rev-parse", "HEAD")).toBe(head);
    expect(git(worktree, "symbolic-ref", "HEAD")).toBe(branch);
    const backup = (await service.listCheckpoints(worktree, "s")).find(
      (item) => item.phase === "restore-backup",
    );
    expect(backup?.tree).toBe(snapshot.worktreeTree);
    expect(git(worktree, "show", `${backup!.commit}:file.txt`)).toBe("later working");
  });

  test("supports an unborn repository and rejects cross-session or mismatched turn checkpoints", async () => {
    const root = await mkdtemp(join(tmpdir(), "canvas-review-unborn-"));
    roots.push(root);
    git(root, "init");
    const service = new LocalReviewService();
    await writeFile(join(root, "new.txt"), "new\n");
    const diff = await service.diff({
      repositoryPath: root,
      sessionId: "s",
      scope: "working-tree",
    });
    expect(diff.files[0]?.changeKind).toBe("created");
    const before = await service.checkpoint({
      repositoryPath: root,
      sessionId: "s",
      turnId: "t",
      phase: "before",
    });
    const after = await service.checkpoint({
      repositoryPath: root,
      sessionId: "other",
      turnId: "t",
      phase: "after",
    });
    await expect(
      service.diff({
        repositoryPath: root,
        sessionId: "s",
        scope: "turn",
        beforeCheckpointId: before.id,
        afterCheckpointId: after.id,
      }),
    ).rejects.toThrow("same session turn");
  });
});
