/** Explicit live standalone acceptance + launch benchmark. Synthetic secrets only. */
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { watch } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv, promisify } from "node:util";
import {
  InfisicalHostRuntime,
  stripInfisicalCredentials,
} from "../packages/daemon/src/secrets/infisical-host-runtime";
import { InfisicalManagement } from "../packages/daemon/src/secrets/infisical-management";
import { readPrivateJson } from "../packages/daemon/src/secrets/private-state";

if (!process.argv.includes("--live"))
  throw new Error("Pass --live to benchmark real Infisical Cloud.");
const binary = resolve("dist/agent-canvas");
const root = await mkdtemp(join(tmpdir(), "agent-canvas-infisical-interfaces-"));
const state = join(root, "state");
const workspace = join(root, "project");
await mkdir(join(workspace, ".agent-canvas"), { recursive: true, mode: 0o700 });
await writeFile(join(workspace, ".gitignore"), ".env\n");
await promisify(execFile)("git", ["init", "-q"], { cwd: workspace });
const operator = new InfisicalHostRuntime();
const management = new InfisicalManagement(operator);
const runtime = new InfisicalHostRuntime(state);
const projects: string[] = [];
let identityId: string | undefined;
const report = (check: string, details: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ check, passed: true, ...details }));
const childProgram = `const {createHash}=require('node:crypto'); const keys=Object.keys(process.env).filter(k=>k.startsWith('AC_BENCH_')).sort(); if(keys.length!==100) process.exit(2); if(Object.keys(process.env).some(k=>/^INFISICAL_(?:TOKEN|CLIENT_ID|CLIENT_SECRET|UNIVERSAL_AUTH_.*)$/.test(k))) process.exit(3); const hash=createHash('sha256').update(JSON.stringify(keys.map(k=>[k,process.env[k]]))).digest('hex'); if(hash!==process.argv[1]) process.exit(4);`;

async function cli(args: string[], directory = state) {
  const started = performance.now();
  const child = spawn(binary, args, {
    cwd: workspace,
    env: {
      ...stripInfisicalCredentials(process.env),
      AGENT_CANVAS_SECRET_STATE_DIR: directory,
      AGENT_CANVAS_DAEMON_URL: "http://127.0.0.1:1",
      INFISICAL_CLIENT_ID: "must-not-inherit",
      INFISICAL_CLIENT_SECRET: "must-not-inherit",
      INFISICAL_TOKEN: "must-not-inherit",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (data) => {
    stdout += String(data);
  });
  child.stderr.on("data", (data) => {
    stderr += String(data);
  });
  const status = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  if (status !== 0) throw new Error(`Standalone CLI exited ${status}: ${stderr.slice(-2000)}`);
  return { durationMs: performance.now() - started, stdout };
}

try {
  const connection = await operator.connection("default", true);
  const development = await management.createProject(
    "Agent Canvas launch benchmark",
    `ac-launch-bench-${Date.now()}`,
  );
  projects.push(development.id);
  const production = await management.createProject(
    "Agent Canvas production boundary acceptance",
    `ac-prod-bench-${Date.now()}`,
  );
  projects.push(production.id);
  const identity = await management.createHostIdentity(
    await management.organizationId(),
    "Agent Canvas standalone acceptance host",
  );
  identityId = identity.identityId;
  await runtime.configure("default", {
    ...identity,
    siteUrl: connection.siteUrl,
    productionProjectIds: [production.id],
  });
  await management.grantProjectAccess(identityId, development.id, "viewer");
  const secrets = Array.from({ length: 100 }, (_, index) => ({
    secretKey: `AC_BENCH_${String(index).padStart(3, "0")}`,
    secretValue: randomBytes(64).toString("hex"),
  }));
  for (const [projectId, environment] of [
    [development.id, "dev"],
    [production.id, "prod"],
  ]) {
    await operator.request(
      "default",
      "POST",
      "/api/v4/secrets/batch",
      { projectId, environment, secretPath: "/", secrets },
      { operator: true },
    );
  }
  const target = (projectId: string, environment: string) => ({
    secrets: Object.fromEntries(
      secrets.map(({ secretKey }) => [
        secretKey,
        { connection: "default", projectId, environment, path: "/", key: secretKey },
      ]),
    ),
  });
  await writeFile(
    join(workspace, ".agent-canvas/environments.json"),
    JSON.stringify({
      version: 1,
      environments: {
        development: {
          purpose: "development",
          targets: { app: { ...target(development.id, "dev"), file: ".env" } },
        },
        production: { purpose: "production", targets: { app: target(production.id, "prod") } },
      },
    }),
  );
  const digest = () =>
    createHash("sha256")
      .update(JSON.stringify(secrets.map(({ secretKey, secretValue }) => [secretKey, secretValue])))
      .digest("hex");
  const runArgs = (name = "development") => [
    "env",
    "run",
    name,
    "--",
    process.execPath,
    "-e",
    childProgram,
    digest(),
  ];
  const inspected = await cli(["env", "inspect", "development"]);
  assert(secrets.every(({ secretValue }) => !inspected.stdout.includes(secretValue)));
  report("standalone-redacted-inspection-without-daemon");
  const cold = await cli(runArgs());
  report("cold-network-100-secret-command", {
    durationMs: +cold.durationMs.toFixed(2),
    provider: connection.siteUrl,
    host: hostname(),
    platform: `${process.platform}/${process.arch}`,
  });
  await cli(["env", "render", "development"]);
  const rendered = parseEnv(await readFile(join(workspace, ".env"), "utf8"));
  assert.equal(Object.keys(rendered).length, 100);
  assert.equal((await stat(join(workspace, ".env"))).mode & 0o777, 0o600);
  report("standalone-owner-only-render");
  await cli(runArgs());
  const timings: number[] = [];
  for (let index = 0; index < 40; index++) timings.push((await cli(runArgs())).durationMs);
  timings.sort((a, b) => a - b);
  const p95 = timings[Math.ceil(timings.length * 0.95) - 1];
  report("warmed-100-secret-command-launches", {
    samples: timings.length,
    medianMs: +timings[19].toFixed(2),
    p95Ms: +p95.toFixed(2),
    targetMs: 200,
    targetMet: p95 < 200,
  });

  const concurrentState = join(root, "concurrent-state");
  const concurrentRuntime = new InfisicalHostRuntime(concurrentState);
  await concurrentRuntime.configure("default", { ...identity, siteUrl: connection.siteUrl });
  let tokenWrites = 0,
    proxyWrites = 0;
  const watcher = watch(concurrentState, (_event, filename) => {
    if (filename === "default.token.json") tokenWrites++;
    if (filename === "default.proxy.json") proxyWrites++;
  });
  try {
    await Promise.all(Array.from({ length: 8 }, () => cli(runArgs(), concurrentState)));
  } finally {
    watcher.close();
  }
  assert.equal(
    tokenWrites,
    1,
    "Concurrent commands should commit exactly one shared authentication token.",
  );
  assert.equal(proxyWrites, 1, "Concurrent commands should start exactly one native proxy.");
  report("eight-independent-cold-processes-reuse-auth-and-one-proxy", { tokenWrites, proxyWrites });

  await assert.rejects(() => cli(runArgs("production")), /HTTP (?:403|404)/);
  report("production-ungranted-host-denied");
  await management.grantProjectAccess(identityId, production.id, "viewer");
  const productionResult = await cli(runArgs("production"));
  assert((await runtime.status()).lastFreshReadAt);
  report("fresh-production-benign-validation-command", {
    durationMs: +productionResult.durationMs.toFixed(2),
    deploymentPerformed: false,
  });

  const updated = randomBytes(64).toString("hex");
  await operator.write(
    {
      connection: "default",
      projectId: development.id,
      environment: "dev",
      path: "/",
      key: secrets[0].secretKey,
    },
    updated,
    true,
  );
  const refreshStarted = performance.now();
  for (;;) {
    const found = (
      await runtime.list({
        connection: "default",
        projectId: development.id,
        environment: "dev",
        path: "/",
      })
    ).find((value) => value.secretKey === secrets[0].secretKey);
    if (found?.secretValue === updated) break;
    // The native 60s ticker only selects entries older than 60s. A newly
    // cached entry can therefore wait for the second tick, plus network time.
    if (performance.now() - refreshStarted > 150_000)
      throw new Error(
        "Native proxy secret refresh did not observe a remote update within two 60-second ticks plus 30 seconds of network headroom.",
      );
    await Bun.sleep(3000);
  }
  report("native-proxy-observes-remote-update", {
    durationMs: Math.round(performance.now() - refreshStarted),
    configuredRefreshSeconds: 60,
  });
  assert(p95 < 200, "Warmed launch latency exceeds the 200 ms p95 target.");
} finally {
  if (identityId) await management.deleteIdentity(identityId);
  for (const project of projects) await management.deleteProject(project);
  for (const directory of [state, join(root, "concurrent-state")]) {
    const proxy = await readPrivateJson<{ pid: number }>(join(directory, "default.proxy.json"));
    if (proxy) {
      try {
        process.kill(proxy.pid, "SIGTERM");
      } catch {
        /* Already stopped. */
      }
    }
  }
  await rm(root, { recursive: true });
  report("synthetic-projects-identities-and-local-state-cleaned");
}
