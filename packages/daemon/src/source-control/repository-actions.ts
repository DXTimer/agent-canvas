import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { SourceControlRepository } from "../../../shared/src/source-control";
import { sourceControlMutationObservation } from "./mutation-observation";
import { SourceControlError, SourceControlService } from "./service";

const exec = promisify(execFile);
async function git(cwd: string, args: string[]) {
  return (
    await exec("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    })
  ).stdout.trim();
}

/** Local viewed markers are keyed by exact provider revision; a new push resets them. */
export class SourceControlViewStore {
  constructor(private readonly directory: string) {}
  private file(reference: SourceControlRepository, number: number, headSha: string) {
    if (!Number.isSafeInteger(number) || number < 1 || !/^[a-f0-9]{7,64}$/i.test(headSha))
      throw new SourceControlError("invalid", "Invalid viewed-file revision.");
    const id = createHash("sha256")
      .update(
        JSON.stringify([reference.kind, reference.host, reference.repository, number, headSha]),
      )
      .digest("hex");
    return join(this.directory, `${id}.json`);
  }
  async list(
    reference: SourceControlRepository,
    number: number,
    headSha: string,
  ): Promise<string[]> {
    try {
      return JSON.parse(await readFile(this.file(reference, number, headSha), "utf8")) as string[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
  private readonly locks = new Map<string, Promise<unknown>>();
  async set(
    reference: SourceControlRepository,
    number: number,
    headSha: string,
    path: string,
    viewed: boolean,
  ) {
    if (!path || path.length > 4_096 || path.startsWith("/") || path.split("/").includes(".."))
      throw new SourceControlError("invalid", "Invalid viewed file.");
    const file = this.file(reference, number, headSha),
      previous = this.locks.get(file) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(async () => {
        const paths = new Set(await this.list(reference, number, headSha));
        if (viewed) paths.add(path);
        else paths.delete(path);
        await mkdir(this.directory, { recursive: true });
        const temporary = `${file}.tmp`;
        await writeFile(temporary, JSON.stringify([...paths].sort()), { mode: 0o600 });
        await rename(temporary, file);
        return [...paths].sort();
      });
    this.locks.set(file, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(file) === next) this.locks.delete(file);
    }
  }
}

/** Git retains the owning host's credential helper and SSH configuration. */
export class SourceControlRepositoryActions {
  constructor(private readonly providers: SourceControlService) {}

  async clone(input: { remoteUrl: string; destination: string }) {
    try {
      const url = new URL(input.remoteUrl);
      if (url.password || (url.protocol === "https:" && url.username))
        throw new SourceControlError(
          "invalid",
          "Use owning-host credentials rather than credentials embedded in a clone URL.",
        );
    } catch (error) {
      if (error instanceof SourceControlError) throw error;
    }
    const reference = this.providers.resolveRemote(input.remoteUrl);
    if (!reference || /[\r\n\x00]/.test(input.remoteUrl))
      throw new SourceControlError("invalid", "Clone requires a supported repository remote.");
    const destination = resolve(input.destination),
      parent = await realpath(dirname(destination));
    if (
      await stat(destination).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      )
    )
      throw new SourceControlError("conflict", "Clone destination already exists.");
    const observation = sourceControlMutationObservation.getStore();
    if (observation) {
      observation.uncertain = true;
      observation.writes++;
    }
    try {
      await git(parent, ["clone", "--", input.remoteUrl, destination]);
    } catch {
      throw new SourceControlError(
        "failed",
        "Git clone did not confirm completion. Inspect the destination and owning-host credentials before continuing.",
      );
    }
    return {
      repository: reference,
      path: await realpath(destination),
      headSha: await git(destination, ["rev-parse", "HEAD"]),
    };
  }

  async publishBranch(input: {
    repositoryPath: string;
    remoteName: string;
    branch: string;
    expectedHeadSha: string;
  }) {
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(input.remoteName) ||
      !/^[a-f0-9]{40,64}$/i.test(input.expectedHeadSha) ||
      input.branch.startsWith("-")
    )
      throw new SourceControlError("invalid", "Invalid branch publication.");
    await git(input.repositoryPath, ["check-ref-format", "--branch", input.branch]);
    const remote = await git(input.repositoryPath, [
      "remote",
      "get-url",
      "--push",
      input.remoteName,
    ]);
    if (!this.providers.resolveRemote(remote))
      throw new SourceControlError(
        "unsupported",
        "The push remote is not a configured source-control host.",
      );
    const head = await git(input.repositoryPath, ["rev-parse", "--verify", "HEAD"]);
    if (head !== input.expectedHeadSha)
      throw new SourceControlError("conflict", "HEAD changed since the branch was reviewed.");
    // Push the reviewed immutable object, never a moving local branch and never force.
    const observation = sourceControlMutationObservation.getStore();
    if (observation) {
      observation.uncertain = true;
      observation.writes++;
    }
    try {
      await git(input.repositoryPath, [
        "push",
        "--porcelain",
        input.remoteName,
        `${head}:refs/heads/${input.branch}`,
      ]);
    } catch {
      throw new SourceControlError(
        "failed",
        "Git push did not confirm completion. Inspect the remote branch before continuing.",
      );
    }
    return { published: true as const, headSha: head, branch: input.branch };
  }
}
