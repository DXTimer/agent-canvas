import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  ReviewCheckpoint,
  ReviewDiffInput,
  ReviewLineComment,
  ReviewRestoreInput,
  ReviewSnapshot,
} from "../../../shared/src/code-review";
import { boundDiffFile, parseUnifiedDiff } from "../sessions/git-diff-parse";

const exec = promisify(execFile);
const REF_ROOT = "refs/agent-canvas/review";
const objectId = /^[a-f0-9]{40,64}$/;
const metadataId = /^[a-f0-9-]{36}$/;

export class ReviewError extends Error {
  constructor(
    public readonly code: "invalid" | "conflict" | "unsupported" | "not-found",
    message: string,
  ) {
    super(message);
  }
}

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const child = exec("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", ...env },
  });
  child.child.stdin?.end();
  const result = await child;
  return result.stdout.trimEnd();
}

/** Git owns the snapshot objects; atomic JSON records hold application metadata. */
export class LocalReviewService {
  private readonly pending = new Map<string, Promise<unknown>>();

  private async serial<T>(repositoryPath: string, operation: () => Promise<T>): Promise<T> {
    const key = await realpath(repositoryPath);
    const previous = this.pending.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(operation);
    this.pending.set(key, next);
    try {
      return await next;
    } finally {
      if (this.pending.get(key) === next) this.pending.delete(key);
    }
  }

  private async directory(repositoryPath: string) {
    const root = await git(repositoryPath, ["rev-parse", "--show-toplevel"]);
    if ((await realpath(root)) !== (await realpath(repositoryPath)))
      throw new ReviewError("invalid", "Review requires the repository root.");
    const common = await git(repositoryPath, ["rev-parse", "--git-common-dir"]);
    const directory = resolve(repositoryPath, common, "agent-canvas-review");
    await mkdir(directory, { recursive: true });
    return directory;
  }

  private async save(repositoryPath: string, kind: string, record: { id: string }) {
    const directory = await this.directory(repositoryPath);
    const path = join(directory, `${kind}-${record.id}.json`);
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
    await rename(temporary, path);
  }

  private async load<T>(repositoryPath: string, kind: string, id: string): Promise<T> {
    if (!metadataId.test(id)) throw new ReviewError("invalid", "Invalid review record ID.");
    try {
      return JSON.parse(
        await readFile(join(await this.directory(repositoryPath), `${kind}-${id}.json`), "utf8"),
      ) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new ReviewError("not-found", "Review record does not exist.");
      throw error;
    }
  }

  private async list<T extends { sessionId: string; createdAt: string }>(
    repositoryPath: string,
    kind: string,
    sessionId: string,
  ): Promise<T[]> {
    const directory = await this.directory(repositoryPath);
    const files = (await readdir(directory)).filter(
      (name) => name.startsWith(`${kind}-`) && name.endsWith(".json"),
    );
    const rows = await Promise.all(
      files.map(async (name) => JSON.parse(await readFile(join(directory, name), "utf8")) as T),
    );
    return rows
      .filter((row) => row.sessionId === sessionId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  private async trees(
    repositoryPath: string,
  ): Promise<{ tree: string; indexTree: string; head: string | null }> {
    // Non-cone sparse checkouts and submodule worktrees need dedicated restore semantics.
    const sparse = await git(repositoryPath, ["config", "--get", "core.sparseCheckout"]).catch(
      () => "false",
    );
    if (sparse === "true")
      throw new ReviewError("unsupported", "Checkpoints do not support sparse checkouts.");
    const temp = await mkdtemp(join(tmpdir(), "agent-canvas-index-"));
    const env = { GIT_INDEX_FILE: join(temp, "index") };
    try {
      const head = await git(repositoryPath, ["rev-parse", "--verify", "HEAD"]).catch(() => null);
      const index = resolve(
        repositoryPath,
        await git(repositoryPath, ["rev-parse", "--git-path", "index"]),
      );
      await copyFile(index, env.GIT_INDEX_FILE).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        await git(repositoryPath, ["read-tree", "--empty"], env);
      });
      const indexTree = await git(repositoryPath, ["write-tree"], env);
      // A copied index gets a newer mtime, which can make Git trust stale stat
      // entries for equal-length edits instead of applying its racy-index check.
      // Rebuild only this private index from its tree so add hashes working bytes.
      await rm(env.GIT_INDEX_FILE);
      await git(repositoryPath, ["read-tree", indexTree], env);
      await git(repositoryPath, ["add", "--all", "--", "."], env);
      const tree = await git(repositoryPath, ["write-tree"], env);
      return { head, tree, indexTree };
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }

  private async commit(repositoryPath: string, tree: string, parent: string | null, label: string) {
    return git(
      repositoryPath,
      [
        "-c",
        "commit.gpgsign=false",
        "commit-tree",
        tree,
        ...(parent ? ["-p", parent] : []),
        "-m",
        label,
      ],
      {
        GIT_AUTHOR_NAME: "Agent Canvas",
        GIT_AUTHOR_EMAIL: "checkpoints@agent-canvas.local",
        GIT_COMMITTER_NAME: "Agent Canvas",
        GIT_COMMITTER_EMAIL: "checkpoints@agent-canvas.local",
      },
    );
  }

  private async capture(
    repositoryPath: string,
    input: Pick<ReviewCheckpoint, "sessionId" | "turnId" | "phase">,
  ) {
    await this.directory(repositoryPath);
    const trees = await this.trees(repositoryPath);
    const id = randomUUID();
    const commit = await this.commit(
      repositoryPath,
      trees.tree,
      trees.head,
      `Agent Canvas ${input.phase} checkpoint`,
    );
    // Also retain the original index tree through a commit, so GC cannot discard it.
    const indexCommit = await this.commit(
      repositoryPath,
      trees.indexTree,
      null,
      "Agent Canvas checkpoint index",
    );
    await git(repositoryPath, ["update-ref", `${REF_ROOT}/checkpoints/${id}`, commit]);
    await git(repositoryPath, ["update-ref", `${REF_ROOT}/indexes/${id}`, indexCommit]);
    const record: ReviewCheckpoint = {
      id,
      ...input,
      ...trees,
      commit,
      createdAt: new Date().toISOString(),
    };
    await this.save(repositoryPath, "checkpoint", record);
    return record;
  }

  checkpoint(
    input: Pick<ReviewCheckpoint, "sessionId" | "turnId" | "phase"> & { repositoryPath: string },
  ) {
    return this.serial(input.repositoryPath, () => this.capture(input.repositoryPath, input));
  }

  listCheckpoints(repositoryPath: string, sessionId: string) {
    return this.list<ReviewCheckpoint>(repositoryPath, "checkpoint", sessionId);
  }

  diff(input: ReviewDiffInput & { repositoryPath: string }): Promise<ReviewSnapshot> {
    return this.serial(input.repositoryPath, async () => {
      const { repositoryPath, sessionId, scope } = input;
      const trees = await this.trees(repositoryPath);
      const id = randomUUID();
      let baseCommit: string;
      let headCommit: string;
      if (scope === "turn") {
        if (!input.beforeCheckpointId || !input.afterCheckpointId)
          throw new ReviewError("invalid", "Turn review requires before and after checkpoints.");
        const before = await this.load<ReviewCheckpoint>(
          repositoryPath,
          "checkpoint",
          input.beforeCheckpointId,
        );
        const after = await this.load<ReviewCheckpoint>(
          repositoryPath,
          "checkpoint",
          input.afterCheckpointId,
        );
        if (
          before.sessionId !== sessionId ||
          after.sessionId !== sessionId ||
          before.turnId !== after.turnId ||
          before.phase !== "before" ||
          after.phase !== "after"
        )
          throw new ReviewError("invalid", "Checkpoints must bracket the same session turn.");
        baseCommit = before.commit;
        headCommit = after.commit;
      } else {
        headCommit = await this.commit(
          repositoryPath,
          trees.tree,
          trees.head,
          "Agent Canvas review snapshot",
        );
        if (scope === "branch") {
          if (!input.baseRef || input.baseRef.startsWith("-"))
            throw new ReviewError("invalid", "Branch review requires a base reference.");
          const base = await git(repositoryPath, [
            "rev-parse",
            "--verify",
            "--end-of-options",
            `${input.baseRef}^{commit}`,
          ]);
          if (!trees.head)
            throw new ReviewError("invalid", "Branch review requires an existing HEAD.");
          baseCommit = await git(repositoryPath, ["merge-base", trees.head, base]);
        } else {
          baseCommit =
            trees.head ??
            (await this.commit(
              repositoryPath,
              await git(repositoryPath, ["mktree"]),
              null,
              "Empty review base",
            ));
        }
      }
      const raw = await git(repositoryPath, [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--find-renames",
        baseCommit,
        headCommit,
        "--",
      ]);
      const allFiles = parseUnifiedDiff(raw);
      const files = allFiles.slice(0, 300).map((file) => boundDiffFile(file, 200_000));
      let bytes = 0;
      const bounded = files.filter((file) => {
        bytes += Buffer.byteLength(JSON.stringify(file));
        return bytes <= 2_000_000;
      });
      const snapshot: ReviewSnapshot = {
        id,
        sessionId,
        scope,
        baseCommit,
        headCommit,
        worktreeTree: trees.tree,
        createdAt: new Date().toISOString(),
        files: bounded,
        truncated: bounded.length !== allFiles.length || bounded.some((file) => file.truncated),
      };
      await git(repositoryPath, ["update-ref", `${REF_ROOT}/snapshots/${id}/head`, headCommit]);
      await git(repositoryPath, ["update-ref", `${REF_ROOT}/snapshots/${id}/base`, baseCommit]);
      await this.save(repositoryPath, "snapshot", snapshot);
      return snapshot;
    });
  }

  async addComment(
    input: Omit<ReviewLineComment, "id" | "createdAt"> & { repositoryPath: string },
  ): Promise<ReviewLineComment> {
    const snapshot = await this.load<ReviewSnapshot>(
      input.repositoryPath,
      "snapshot",
      input.snapshotId,
    );
    if (snapshot.sessionId !== input.sessionId)
      throw new ReviewError("invalid", "Snapshot belongs to another session.");
    if (
      !input.body.trim() ||
      input.body.length > 20_000 ||
      !Number.isSafeInteger(input.line) ||
      input.line < 1 ||
      !["old", "new"].includes(input.side)
    )
      throw new ReviewError("invalid", "Invalid line comment.");
    const file = snapshot.files.find((file) => file.path === input.path);
    const exists = file?.hunks.some((hunk) => {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(hunk.header);
      if (!match) return false;
      let oldLine = Number(match[1]),
        newLine = Number(match[2]);
      return hunk.lines.some((line) => {
        if (line.kind === "meta") return false;
        const matches =
          input.side === "old"
            ? line.kind !== "add" && oldLine === input.line
            : line.kind !== "del" && newLine === input.line;
        if (line.kind !== "add") oldLine++;
        if (line.kind !== "del") newLine++;
        return matches;
      });
    });
    if (!exists)
      throw new ReviewError("invalid", "The selected line is not in this review snapshot.");
    const { repositoryPath, ...commentInput } = input;
    const comment: ReviewLineComment = {
      ...commentInput,
      body: input.body.trim(),
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    };
    await this.save(repositoryPath, "comment", comment);
    return comment;
  }

  listComments(repositoryPath: string, sessionId: string) {
    return this.list<ReviewLineComment>(repositoryPath, "comment", sessionId);
  }

  /** The caller must hold its session lifecycle lock for this entire call. */
  restoreCheckpoint(
    input: ReviewRestoreInput & {
      repositoryPath: string;
      assertExclusive: () => void | Promise<void>;
    },
  ) {
    return this.serial(input.repositoryPath, async () => {
      const cwd = input.repositoryPath;
      const gitDir = await realpath(resolve(cwd, await git(cwd, ["rev-parse", "--git-dir"])));
      const commonDir = await realpath(
        resolve(cwd, await git(cwd, ["rev-parse", "--git-common-dir"])),
      );
      if (gitDir === commonDir)
        throw new ReviewError(
          "unsupported",
          "Restore is available only in an isolated linked Git worktree.",
        );
      await input.assertExclusive();
      const target = await this.load<ReviewCheckpoint>(cwd, "checkpoint", input.checkpointId);
      if (target.sessionId !== input.sessionId)
        throw new ReviewError("invalid", "Checkpoint belongs to another session.");
      if (!objectId.test(input.expectedWorktreeTree))
        throw new ReviewError("invalid", "Restore requires the reviewed worktree tree.");
      const current = await this.trees(cwd);
      if (current.tree !== input.expectedWorktreeTree)
        throw new ReviewError(
          "conflict",
          "Worktree changed since review. Refresh before restoring.",
        );
      if (
        (await git(cwd, ["ls-tree", "-r", target.commit]))
          .split("\n")
          .some((line) => line.startsWith("160000 "))
      )
        throw new ReviewError("unsupported", "Checkpoint restore does not support submodules.");
      const ignored = await git(cwd, [
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "-z",
      ]);
      const targetPaths = (
        await git(cwd, ["ls-tree", "-r", "--name-only", "-z", target.commit])
      ).split("\0");
      if (
        ignored
          .split("\0")
          .some(
            (path) =>
              path &&
              targetPaths.some(
                (targetPath) =>
                  targetPath === path ||
                  targetPath.startsWith(`${path}/`) ||
                  path.startsWith(`${targetPath}/`),
              ),
          )
      )
        throw new ReviewError("conflict", "Ignored files would be overwritten by this restore.");
      const backup = await this.capture(cwd, {
        sessionId: input.sessionId,
        turnId: target.turnId,
        phase: "restore-backup",
      });
      await input.assertExclusive();
      if ((await this.trees(cwd)).tree !== current.tree)
        throw new ReviewError("conflict", "Worktree changed while preparing restore.");
      const temp = await mkdtemp(join(tmpdir(), "agent-canvas-restore-"));
      const env = { GIT_INDEX_FILE: join(temp, "index") };
      try {
        await git(cwd, ["read-tree", current.tree], env);
        await git(cwd, ["read-tree", "--reset", "-u", target.tree], env);
        await git(cwd, ["read-tree", target.indexTree]);
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
      return { restored: true as const, checkpoint: target, backup };
    });
  }
}
