import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SourceControlRepositoryActions } from "./repository-actions";
import { SourceControlService } from "./service";
import { SourceControlMutationJournal } from "./mutation-journal";

const roots: string[] = [];
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test("actual Git clone and immutable non-force publication use a controlled local bare remote", async () => {
  const root = await mkdtemp(join(tmpdir(), "canvas-source-repository-"));
  roots.push(root);
  const seed = join(root, "seed"),
    bare = join(root, "remote.git"),
    clone = join(root, "clone");
  await mkdir(seed);
  git(seed, "init", "-b", "main");
  git(seed, "config", "user.name", "Acceptance");
  git(seed, "config", "user.email", "acceptance@example.invalid");
  git(seed, "config", "commit.gpgsign", "false");
  await writeFile(join(seed, "file.txt"), "initial\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "initial");
  git(root, "init", "--bare", bare);
  git(bare, "symbolic-ref", "HEAD", "refs/heads/main");
  git(seed, "push", bare, "HEAD:refs/heads/main");
  const remote = "https://github.com/acceptance/repo.git";
  const variables: Record<string, string> = {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `url.file://${bare}.insteadOf`,
    GIT_CONFIG_VALUE_0: remote,
    GIT_CONFIG_KEY_1: "protocol.file.allow",
    GIT_CONFIG_VALUE_1: "always",
  };
  const saved = Object.fromEntries(Object.keys(variables).map((key) => [key, process.env[key]]));
  Object.assign(process.env, variables);
  try {
    // Only host classification is adapted for this disposable file transport; Git is real.
    class ControlledLocalSource extends SourceControlService {
      override resolveRemote(value: string) {
        return super.resolveRemote(value === `file://${bare}` ? remote : value);
      }
    }
    const actions = new SourceControlRepositoryActions(
      new ControlledLocalSource({ resolveCredentials: () => undefined }),
    );
    const result = await actions.clone({ remoteUrl: remote, destination: clone });
    expect(result.headSha).toBe(git(seed, "rev-parse", "HEAD"));
    git(clone, "config", "user.name", "Acceptance");
    git(clone, "config", "user.email", "acceptance@example.invalid");
    git(clone, "config", "commit.gpgsign", "false");
    await writeFile(join(clone, "file.txt"), "published\n");
    git(clone, "add", ".");
    git(clone, "commit", "-m", "publish");
    const head = git(clone, "rev-parse", "HEAD");
    const journal = new SourceControlMutationJournal();
    const input = {
      repositoryPath: clone,
      sessionId: "s",
      route: "publish",
      method: "POST",
      body: { expectedHeadSha: result.headSha },
      operationId: crypto.randomUUID(),
    };
    await expect(
      journal.run(input, () =>
        actions.publishBranch({
          repositoryPath: clone,
          remoteName: "origin",
          branch: "topic",
          expectedHeadSha: result.headSha,
        }),
      ),
    ).rejects.toThrow("HEAD changed");
    expect((await journal.list(clone, "s"))[0]?.state).toBe("rejected");
    await actions.publishBranch({
      repositoryPath: clone,
      remoteName: "origin",
      branch: "topic",
      expectedHeadSha: head,
    });
    expect(git(bare, "rev-parse", "refs/heads/topic")).toBe(head);
    expect(git(clone, "rev-parse", "HEAD")).toBe(head);
    expect(git(clone, "symbolic-ref", "--short", "HEAD")).toBe("main");
    await expect(actions.clone({ remoteUrl: remote, destination: clone })).rejects.toThrow(
      "already exists",
    );
    await expect(
      actions.clone({
        remoteUrl: "https://secret-token@github.com/acceptance/repo.git",
        destination: join(root, "unsafe"),
      }),
    ).rejects.toThrow("embedded");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
