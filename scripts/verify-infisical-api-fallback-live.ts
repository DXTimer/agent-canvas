/** Real Infisical API + wt provisioning acceptance using disposable resources. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv, promisify } from "node:util";
import {
  InfisicalError,
  InfisicalHostRuntime,
  stripInfisicalCredentials,
} from "../packages/daemon/src/secrets/infisical-host-runtime";
import { InfisicalManagement } from "../packages/daemon/src/secrets/infisical-management";
import { readPrivateJson, writePrivateJson } from "../packages/daemon/src/secrets/private-state";

if (!process.argv.includes("--live")) throw new Error("Pass --live for real Infisical acceptance.");
const reportIndex = process.argv.indexOf("--report");
const reportPath = reportIndex < 0 ? undefined : process.argv[reportIndex + 1];
if (reportIndex >= 0 && (!reportPath || reportPath.startsWith("--")))
  throw new Error("--report requires an output path.");
const exec = promisify(execFile);
const operator = new InfisicalHostRuntime();
const management = new InfisicalManagement(operator);
const connection = await operator.connection("default", true);
const hostConnection = await operator.connection();
assert(hostConnection.identityId, "A configured host machine identity is required.");
assert.equal(hostConnection.siteUrl, connection.siteUrl);
const root = await mkdtemp(join(tmpdir(), "ac-infisical-api-fallback-"));
const state = join(root, "state");
const missingCli = join(root, "missing-infisical");
const runtime = new InfisicalHostRuntime(state, missingCli);
const checks: string[] = [];
const report = (check: string) => {
  checks.push(check);
  console.log(JSON.stringify({ check, passed: true }));
};
let projectId: string | undefined;
let faultServer: net.Server | undefined;
const cli = resolve(import.meta.dir, "../packages/daemon/src/cli.ts");
const childEnv = {
  ...stripInfisicalCredentials(process.env),
  AGENT_CANVAS_SECRET_STATE_DIR: state,
  AGENT_CANVAS_INFISICAL_CLI: missingCli,
  // Explicitly unrelated ambient credentials must never influence the API identity.
  INFISICAL_TOKEN: "unrelated-cli-token",
  INFISICAL_CLIENT_ID: "unrelated-cli-client",
  INFISICAL_CLIENT_SECRET: "unrelated-cli-secret",
};
const run = (command: string, args: string[], cwd = root) =>
  exec(command, args, { cwd, env: childEnv, timeout: 60_000, maxBuffer: 1024 * 1024 });

try {
  const project = await management.createProject(
    "Agent Canvas API fallback acceptance",
    `ac-api-fallback-${Date.now()}`,
  );
  projectId = project.id;
  // Reuse the configured host identity; its temporary grant disappears with
  // this disposable project. Never change its existing memberships or CLI login.
  await runtime.configure("default", hostConnection);
  const ref = {
    connection: "default",
    projectId,
    environment: "dev",
    path: "/",
    key: "AC_API_FALLBACK_VALUE",
  };
  const value = randomUUID();
  await operator.request(
    "default",
    "POST",
    `/api/v4/secrets/${ref.key}`,
    { projectId, environment: ref.environment, secretPath: ref.path, secretValue: value },
    { operator: true },
  );
  await assert.rejects(
    () => runtime.read(ref),
    (error: unknown) => error instanceof InfisicalError && [401, 403, 404].includes(error.status),
  );
  report("ungranted-machine-identity-denied-without-cli");
  await management.addProjectMembership(hostConnection.identityId!, projectId, "viewer");
  assert.equal(await runtime.read(ref), value);
  assert((await runtime.list(ref)).some((secret) => secret.secretKey === ref.key));
  assert.equal(await readPrivateJson(join(state, "default.proxy.json")), undefined);
  report("real-api-read-and-list-with-missing-cli");

  await assert.rejects(
    () => runtime.write(ref, "must-not-write"),
    (error: unknown) => error instanceof InfisicalError && [401, 403].includes(error.status),
  );
  report("viewer-write-denied-without-cli");

  // A real loopback transport accepts readiness probes but drops HTTP traffic.
  // Provider authentication and responses still come from actual Infisical.
  faultServer = net.createServer((socket) => socket.destroy());
  await new Promise<void>((ready) => faultServer!.listen(0, "127.0.0.1", ready));
  await writePrivateJson(join(state, "default.proxy.json"), {
    pid: process.pid,
    port: (faultServer.address() as net.AddressInfo).port,
    siteUrl: connection.siteUrl,
    executable: "acceptance-transport-fault",
  });
  assert.equal(await runtime.read(ref), value);
  report("broken-loopback-proxy-read-falls-back-to-real-api");
  await rm(join(state, "default.proxy.json"));
  await new Promise<void>((done) => faultServer!.close(() => done()));
  faultServer = undefined;

  const repo = join(root, "project");
  const worktree = join(root, "worktrees", "api-fallback");
  await mkdir(join(repo, ".agent-canvas"), { recursive: true });
  await mkdir(join(repo, ".wt"));
  await mkdir(join(repo, "scripts"));
  await writeFile(join(repo, ".gitignore"), ".env\n");
  await writeFile(
    join(repo, ".agent-canvas/environments.json"),
    JSON.stringify({
      version: 1,
      environments: {
        development: {
          purpose: "development",
          targets: { app: { file: ".env", secrets: { AC_API_FALLBACK_VALUE: ref } } },
        },
      },
    }),
  );
  await writeFile(
    join(repo, "scripts/environment-provider.sh"),
    '#!/bin/bash\nset -euo pipefail\nexec "$AC_ACCEPTANCE_BUN" --no-env-file "$AC_ACCEPTANCE_CLI" env render development\n',
  );
  await chmod(join(repo, "scripts/environment-provider.sh"), 0o755);
  await writeFile(
    join(repo, ".wt/worktrees.json"),
    JSON.stringify({ "setup-worktree": ["bash scripts/environment-provider.sh worktree"] }),
  );
  await run("git", ["init", "-q", "--initial-branch=main"], repo);
  await run("git", ["add", "."], repo);
  await run(
    "git",
    [
      "-c",
      "user.name=Acceptance",
      "-c",
      "user.email=acceptance@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "Acceptance provisioning",
    ],
    repo,
  );
  const output = await exec(
    "wt",
    ["create", "--project", repo, "--branch", "codex/api-fallback", "--path", worktree, "--json"],
    {
      cwd: repo,
      env: { ...childEnv, AC_ACCEPTANCE_BUN: process.execPath, AC_ACCEPTANCE_CLI: cli },
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    },
  );
  const result = JSON.parse(output.stdout);
  assert.equal((result.setupErrors ?? []).length, 0, "wt setup must complete without errors.");
  assert.equal(await realpath(result.path), await realpath(worktree));
  assert.equal(parseEnv(await readFile(join(worktree, ".env"), "utf8"))[ref.key], value);
  assert.equal((await stat(join(worktree, ".env"))).mode & 0o777, 0o600);
  assert.equal(await readPrivateJson(join(state, "default.proxy.json")), undefined);
  report("real-wt-environment-provider-hook-renders-private-values-without-cli");

  const refreshed = JSON.parse(
    (await run(process.execPath, ["--no-env-file", cli, "secrets", "refresh"])).stdout,
  );
  assert.equal(refreshed.cache, "cleared");
  assert.equal(refreshed.proxy, "stopped");
  assert.equal(await runtime.read(ref), value);
  report("real-token-refresh-and-next-read-without-cli");
} finally {
  if (faultServer) await new Promise<void>((done) => faultServer!.close(() => done()));
  try {
    if (projectId) await management.deleteProject(projectId);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  report("disposable-cloud-resources-worktrees-and-host-state-cleaned");
}
const evidence = {
  completedAt: new Date().toISOString(),
  command: "rtk proxy bun --no-env-file scripts/verify-infisical-api-fallback-live.ts --live",
  provider: "Infisical Cloud",
  siteUrl: connection.siteUrl,
  authentication: "machine-identity-universal-auth-api",
  worktreeProvisioner: "actual-wt-cli",
  infisicalCli: "unavailable-by-design",
  interactiveCliAccount: "unchanged-and-unused",
  scope: "secret resolution, token refresh and real wt provisioning; no agent harness launched",
  checks,
  passed: true,
};
if (reportPath) await writeFile(resolve(reportPath), `${JSON.stringify(evidence, null, 2)}\n`);
console.log(JSON.stringify(evidence));
