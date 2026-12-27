import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  enableProjectEnvironments,
  ENVIRONMENT_PROVIDER_KEY,
  projectEnvironmentEnrollment,
} from "./project-environment-enrollment";

const exec = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "ac-env-enrollment-"));
  roots.push(root);
  await exec("git", ["init", "-q", root]);
  await mkdir(join(root, ".agent-canvas"));
  await writeFile(
    join(root, ".agent-canvas/environments.json"),
    JSON.stringify({ version: 1, environments: {} }),
  );
  await writeFile(join(root, "AGENTS.md"), "Team-owned instructions.\n");
  return root;
}

test("specification alone never opts in; enabling changes only clone-local Git config", async () => {
  const root = await fixture();
  const before = (await exec("git", ["status", "--porcelain"], { cwd: root })).stdout;
  expect((await projectEnvironmentEnrollment(root)).provider).toBeNull();
  expect((await enableProjectEnvironments(root)).provider).toBe("infisical");
  expect((await exec("git", ["status", "--porcelain"], { cwd: root })).stdout).toBe(before);
  expect(await readFile(join(root, "AGENTS.md"), "utf8")).toBe("Team-owned instructions.\n");
  expect((await enableProjectEnvironments(root)).scope).toBe("local-clone");
  expect((await projectEnvironmentEnrollment(await fixture())).provider).toBeNull();
});

test("linked worktrees share enrollment but a new clone does not", async () => {
  const root = await fixture();
  await exec("git", ["add", "AGENTS.md", ".agent-canvas/environments.json"], { cwd: root });
  await exec(
    "git",
    [
      "-c",
      "user.name=Acceptance",
      "-c",
      "user.email=acceptance@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      "fixture",
    ],
    { cwd: root },
  );
  const worktree = join(root, "linked"),
    other = join(root, "other");
  // Disposable Git fixture, no external provisioning.
  await exec("git", ["worktree", "add", "--detach", worktree], { cwd: root });
  await enableProjectEnvironments(worktree);
  expect((await projectEnvironmentEnrollment(root)).provider).toBe("infisical");
  await exec("git", ["clone", "-q", root, other]);
  expect((await projectEnvironmentEnrollment(other)).provider).toBeNull();
});

test("unknown and duplicate provider settings fail rather than selecting an unmanaged path", async () => {
  const root = await fixture();
  await exec("git", ["config", "--local", ENVIRONMENT_PROVIDER_KEY, "unknown"], { cwd: root });
  await expect(enableProjectEnvironments(root)).rejects.toThrow("Invalid clone-local");
  await exec("git", ["config", "--local", "--replace-all", ENVIRONMENT_PROVIDER_KEY, "infisical"], {
    cwd: root,
  });
  await exec("git", ["config", "--local", "--add", ENVIRONMENT_PROVIDER_KEY, "infisical"], {
    cwd: root,
  });
  await expect(projectEnvironmentEnrollment(root)).rejects.toThrow("Invalid clone-local");
  await exec("git", ["config", "--local", "--replace-all", ENVIRONMENT_PROVIDER_KEY, "infisical"], {
    cwd: root,
  });
  await exec("git", ["config", "--local", "--add", ENVIRONMENT_PROVIDER_KEY, ""], { cwd: root });
  await expect(projectEnvironmentEnrollment(root)).rejects.toThrow("Invalid clone-local");
});

test("global and included Git settings do not silently enroll a clone", async () => {
  const root = await fixture();
  const settings = join(root, "external-config");
  await writeFile(settings, "[agentCanvas]\n  environmentProvider = infisical\n");
  await exec("git", ["config", "--local", "include.path", settings], { cwd: root });
  expect((await projectEnvironmentEnrollment(root)).provider).toBeNull();
  const { stdout } = await exec(
    process.execPath,
    ["--no-env-file", join(import.meta.dir, "../cli.ts"), "env", "status"],
    {
      cwd: root,
      env: { ...process.env, GIT_CONFIG_GLOBAL: settings },
    },
  );
  expect(JSON.parse(stdout).provider).toBeNull();
});

test("missing specification cannot enroll; non-repositories remain unmanaged", async () => {
  const root = await fixture();
  await rm(join(root, ".agent-canvas/environments.json"));
  await expect(enableProjectEnvironments(root)).rejects.toThrow("Invalid .agent-canvas");
  expect((await projectEnvironmentEnrollment(root)).provider).toBeNull();
  const nonRepo = await mkdtemp(join(tmpdir(), "ac-env-no-repo-"));
  roots.push(nonRepo);
  expect((await projectEnvironmentEnrollment(nonRepo)).provider).toBeNull();
});

test("standalone CLI enables and reports enrollment without daemon, host auth, or instruction edits", async () => {
  const root = await fixture();
  const cli = join(import.meta.dir, "../cli.ts");
  const run = async (...args: string[]) =>
    JSON.parse(
      (await exec(process.execPath, ["--no-env-file", cli, "env", ...args], { cwd: root })).stdout,
    );
  expect((await run("status")).provider).toBeNull();
  expect((await run("enable")).provider).toBe("infisical");
  expect((await run("status")).provider).toBe("infisical");
});
