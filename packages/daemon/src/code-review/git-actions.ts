import { execFile } from "node:child_process";
import { copyFile, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { ReviewError } from "./service";

const exec = promisify(execFile);
async function git(cwd: string, args: string[], environment: Record<string, string> = {}) {
  return (
    await exec("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...environment },
    })
  ).stdout.trimEnd();
}
export type LocalGitMutation = {
  expectedHeadSha: string;
  assertExclusive: () => void | Promise<void>;
};

/** Call under the session lifecycle lock; the caller provides placement/exclusivity checks. */
export class LocalGitActions {
  private async guard(repositoryPath: string, input: LocalGitMutation) {
    await input.assertExclusive();
    const head = await git(repositoryPath, ["rev-parse", "--verify", "HEAD"]).catch(() => "unborn");
    if (head !== input.expectedHeadSha)
      throw new ReviewError(
        "conflict",
        "HEAD changed since review. Refresh before modifying Git state.",
      );
    return head;
  }
  async status(repositoryPath: string) {
    const output = await git(repositoryPath, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=normal",
    ]);
    const entries = output.split("\0");
    const files: Array<{ path: string; originalPath?: string; index: string; worktree: string }> =
      [];
    for (let index = 0; index < entries.length; index++) {
      const row = entries[index]!;
      if (!row) continue;
      const moved = row[0] === "R" || row[0] === "C" || row[1] === "R" || row[1] === "C";
      files.push({
        path: row.slice(3),
        index: row[0]!,
        worktree: row[1]!,
        ...(moved ? { originalPath: entries[++index] } : {}),
      });
    }
    return {
      headSha: await git(repositoryPath, ["rev-parse", "--verify", "HEAD"]).catch(() => "unborn"),
      branch: await git(repositoryPath, ["symbolic-ref", "--short", "HEAD"]).catch(() => null),
      files,
    };
  }
  async stagedDiff(repositoryPath: string) {
    // write-tree updates the index cache. Capture the staged tree from a private
    // copy so concurrent read panels and external Git writers never contend.
    const temporary = await mkdtemp(join(tmpdir(), "canvas-staged-index-"));
    let indexTree: string;
    try {
      const source = resolve(
        repositoryPath,
        await git(repositoryPath, ["rev-parse", "--git-path", "index"]),
      );
      const environment = { GIT_INDEX_FILE: join(temporary, "index") };
      await copyFile(source, environment.GIT_INDEX_FILE).catch(
        async (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          await git(repositoryPath, ["read-tree", "--empty"], environment);
        },
      );
      indexTree = await git(repositoryPath, ["write-tree"], environment);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
    const headSha = await git(repositoryPath, ["rev-parse", "--verify", "HEAD"]).catch(
      () => "unborn",
    );
    const baseTree =
      headSha === "unborn"
        ? await git(repositoryPath, ["hash-object", "-t", "tree", "/dev/null"])
        : headSha;
    const patch = await git(repositoryPath, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--unified=3",
      baseTree,
      indexTree,
    ]);
    return { indexTree, headSha, patch: patch.slice(0, 90000), truncated: patch.length > 90000 };
  }
  async branches(repositoryPath: string) {
    const output = await git(repositoryPath, [
      "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(HEAD)%00%(upstream:short)",
      "refs/heads",
      "refs/remotes",
    ]);
    return {
      branches: output
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [ref, headSha, current, upstream] = line.split("\0");
          return {
            ref,
            headSha,
            current: current === "*",
            upstream: upstream || undefined,
            remote: ref!.startsWith("refs/remotes/"),
          };
        }),
    };
  }
  async worktrees(repositoryPath: string) {
    const output = await git(repositoryPath, ["worktree", "list", "--porcelain", "-z"]);
    return {
      worktrees: output
        .split("\0\0")
        .filter(Boolean)
        .map((entry) => {
          const values = new Map(
            entry.split("\0").map((line) => {
              const space = line.indexOf(" ");
              return space === -1 ? [line, ""] : [line.slice(0, space), line.slice(space + 1)];
            }),
          );
          return {
            path: values.get("worktree"),
            headSha: values.get("HEAD"),
            branch: values.get("branch"),
            locked: values.has("locked"),
            bare: values.has("bare"),
          };
        }),
    };
  }
  private paths(paths: string[]) {
    if (
      !paths.length ||
      paths.length > 500 ||
      paths.some(
        (path) =>
          !path ||
          path.startsWith("/") ||
          path.split(/[\\/]/).includes("..") ||
          /[\x00\r\n]/.test(path) ||
          path.startsWith(":("),
      )
    )
      throw new ReviewError("invalid", "Select repository-relative paths to stage or unstage.");
    return paths.map((path) => `:(literal)${path}`);
  }
  async stage(
    repositoryPath: string,
    input: LocalGitMutation & { paths: string[]; unstage?: boolean },
  ) {
    const paths = this.paths(input.paths),
      head = await this.guard(repositoryPath, input);
    if (input.unstage)
      await git(
        repositoryPath,
        head === "unborn"
          ? ["rm", "--cached", "--", ...paths]
          : ["restore", "--staged", "--", ...paths],
      );
    else await git(repositoryPath, ["add", "--", ...paths]);
    return this.status(repositoryPath);
  }
  async commit(
    repositoryPath: string,
    input: LocalGitMutation & { message: string; expectedIndexTree?: string },
  ) {
    if (!input.message.trim() || input.message.length > 65_000)
      throw new ReviewError("invalid", "Provide a commit message.");
    await this.guard(repositoryPath, input);
    if (
      input.expectedIndexTree &&
      (await git(repositoryPath, ["write-tree"])) !== input.expectedIndexTree
    )
      throw new ReviewError(
        "conflict",
        "Staged changes changed since review. Refresh before committing.",
      );
    await git(repositoryPath, ["commit", "-m", input.message]);
    return this.status(repositoryPath);
  }
  async branch(
    repositoryPath: string,
    input: LocalGitMutation & { branch: string; checkout?: boolean },
  ) {
    if (input.branch.startsWith("-")) throw new ReviewError("invalid", "Invalid branch name.");
    await git(repositoryPath, ["check-ref-format", "--branch", input.branch]);
    const head = await this.guard(repositoryPath, input);
    if (input.checkout) await git(repositoryPath, ["switch", "--", input.branch]);
    else {
      if (head === "unborn")
        throw new ReviewError("invalid", "Commit before creating another branch.");
      await git(repositoryPath, ["branch", input.branch, head]);
    }
    return this.status(repositoryPath);
  }
  async addWorktree(
    repositoryPath: string,
    input: LocalGitMutation & { destination: string; branch: string },
  ) {
    if (input.branch.startsWith("-")) throw new ReviewError("invalid", "Invalid branch name.");
    await git(repositoryPath, ["check-ref-format", "--branch", input.branch]);
    const destination = resolve(input.destination);
    await realpath(dirname(destination));
    if (
      await stat(destination).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      )
    )
      throw new ReviewError("conflict", "Worktree destination already exists.");
    const head = await this.guard(repositoryPath, input);
    if (head === "unborn") throw new ReviewError("invalid", "Commit before creating a worktree.");
    await git(repositoryPath, ["worktree", "add", "-b", input.branch, "--", destination, head]);
    return { path: await realpath(destination), branch: input.branch, headSha: head };
  }
}
