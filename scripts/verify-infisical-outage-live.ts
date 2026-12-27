/** Real Infisical + native CLI acceptance, with opaque TLS CONNECT fault injection.
 * Only disposable projects/identity and child-process proxy settings are changed.
 * No mock provider, TLS interception, system network changes or real deployments.
 */
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { connect, type Socket } from "node:net";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  InfisicalHostRuntime,
  stripInfisicalCredentials,
  MIN_INFISICAL_CLI_VERSION,
} from "../packages/daemon/src/secrets/infisical-host-runtime";
import { InfisicalManagement } from "../packages/daemon/src/secrets/infisical-management";
import { readPrivateJson } from "../packages/daemon/src/secrets/private-state";

if (!process.argv.includes("--live")) throw new Error("Explicit --live required.");
const original = new InfisicalHostRuntime();
const admin = new InfisicalManagement(original);
const operator = await original.connection("default", true);
const provider = new URL(operator.siteUrl);
const root = await mkdtemp(join(tmpdir(), "ac-infisical-outage-"));
const state = join(root, "host");
const workspace = join(root, "checkout");
const runtime = new InfisicalHostRuntime(state, original.cli);
const cliSource = resolve("packages/daemon/src/cli.ts");
await mkdir(join(workspace, ".agent-canvas"), { recursive: true, mode: 0o700 });
await writeFile(join(workspace, ".gitignore"), ".env\n");
await promisify(execFile)("git", ["init", "-q"], { cwd: workspace });

// Pass encrypted bytes through unchanged. The only destination is the configured
// real provider, and all clients retain normal certificate verification.
let blocked = false,
  connected = 0,
  rejected = 0;
const sockets = new Set<Socket>();
const tunnel = createServer((_request, response) => response.writeHead(405).end());
tunnel.on("connect", (request, client, head) => {
  if (blocked || request.url !== `${provider.hostname}:${provider.port || "443"}`) {
    rejected++;
    client.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    return;
  }
  const upstream = connect(Number(provider.port || 443), provider.hostname);
  for (const socket of [client, upstream] as Socket[]) {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {
      client.destroy();
      upstream.destroy();
    });
  }
  upstream.on("connect", () => {
    connected++;
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
});
await new Promise<void>((yes) => tunnel.listen(0, "127.0.0.1", yes));
const address = tunnel.address();
assert(address && typeof address !== "string");
const proxyUrl = `http://127.0.0.1:${address.port}`;
const childEnv = {
  ...stripInfisicalCredentials(process.env),
  HTTPS_PROXY: proxyUrl,
  https_proxy: proxyUrl,
  HTTP_PROXY: proxyUrl,
  http_proxy: proxyUrl,
  NO_PROXY: "127.0.0.1,localhost,::1",
  no_proxy: "127.0.0.1,localhost,::1",
  AGENT_CANVAS_SECRET_STATE_DIR: state,
  AGENT_CANVAS_INFISICAL_CLI: original.cli,
  AGENT_CANVAS_DAEMON_URL: "http://127.0.0.1:1",
  INFISICAL_CLIENT_ID: "must-not-inherit",
  INFISICAL_CLIENT_SECRET: "must-not-inherit",
  INFISICAL_TOKEN: "must-not-inherit",
  INFISICAL_ACCESS_TOKEN: "must-not-inherit",
};
function fault(value: boolean) {
  blocked = value;
  for (const socket of sockets) socket.destroy();
}
const report = (check: string, detail: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ check, passed: true, ...detail }));
const processes = new Set<ChildProcess>();
function launch(args: string[]) {
  const child = spawn(process.execPath, ["--no-env-file", cliSource, ...args], {
    cwd: workspace,
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });
  processes.add(child);
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const completion = new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (yes, no) => {
      child.once("error", no);
      child.once("close", (code) => {
        processes.delete(child);
        yes({ code, stdout, stderr });
      });
    },
  );
  return { child, completion, output: () => stdout };
}
async function cli(args: string[], failure?: RegExp) {
  const result = await launch(args).completion;
  if (failure) {
    assert(result.code !== 0, "Operation unexpectedly succeeded during an enforced outage.");
    assert(
      failure.test(result.stderr),
      "Failure was not the expected redacted connection/authentication error.",
    );
  } else assert(result.code === 0, `CLI failed: ${result.stderr.slice(-500)}`);
  return result;
}
async function waitUntil(work: () => Promise<boolean>, timeout: number) {
  const deadline = Date.now() + timeout;
  while (!(await work())) {
    assert(Date.now() < deadline, "Acceptance condition timed out.");
    await Bun.sleep(250);
  }
}
async function stopOwnedProxy() {
  const proxy = await readPrivateJson<{ pid: number; port: number; siteUrl: string }>(
    join(state, "default.proxy.json"),
  );
  if (!proxy) return;
  let command: string;
  try {
    command = (await promisify(execFile)("ps", ["-p", String(proxy.pid), "-o", "command="])).stdout;
  } catch {
    return;
  }
  assert(
    command.includes(
      ` proxy start --domain=${proxy.siteUrl} --listen-address=127.0.0.1:${proxy.port} `,
    ),
    "Recorded process no longer belongs to this test.",
  );
  process.kill(proxy.pid, "SIGTERM");
  await waitUntil(async () => (await runtime.status()).proxy === "stopped", 5000);
}
const projects: string[] = [];
let identityId: string | undefined;
const value = randomUUID();
const digest = createHash("sha256").update(value).digest("hex");
const childProgram = `const {createHash}=require('node:crypto'); const check=()=>{if(createHash('sha256').update(process.env.AC_OUTAGE_VALUE??'').digest('hex')!==process.argv[1])process.exit(2); if(Object.keys(process.env).some(k=>/^INFISICAL_(?:TOKEN|ACCESS_TOKEN|CLIENT_ID|CLIENT_SECRET|UNIVERSAL_AUTH_.*)$/.test(k)))process.exit(3);}; check(); if(process.argv[2]==='hold'){console.log('ready'); process.stdin.once('data',()=>{check(); console.log('retained'); process.exit(0);});}`;
const run = (environment = "development", hold = false) => [
  "env",
  "run",
  environment,
  "--",
  process.execPath,
  "--no-env-file",
  "-e",
  childProgram,
  digest,
  ...(hold ? ["hold"] : []),
];
const unavailable = /unavailable|HTTP (?:429|5\d\d)/;
try {
  const dev = await admin.createProject(
    "Disposable outage acceptance dev",
    `ac-outage-dev-${Date.now()}`,
  );
  projects.push(dev.id);
  const prod = await admin.createProject(
    "Disposable outage acceptance prod",
    `ac-outage-prod-${Date.now()}`,
  );
  projects.push(prod.id);
  const identity = await admin.createHostIdentity(
    await admin.organizationId(),
    "Disposable native proxy outage host",
  );
  identityId = identity.identityId;
  await runtime.configure("default", {
    ...identity,
    siteUrl: operator.siteUrl,
    productionProjectIds: [prod.id],
  });
  for (const projectId of projects) await admin.grantProjectAccess(identityId, projectId, "viewer");
  for (const [projectId, environment] of [
    [dev.id, "dev"],
    [prod.id, "prod"],
  ]) {
    await original.write(
      { connection: "default", projectId, environment, path: "/", key: "AC_OUTAGE_VALUE" },
      value,
      true,
    );
  }
  const target = (projectId: string, environment: string, key = "AC_OUTAGE_VALUE") => ({
    file: ".env",
    secrets: { AC_OUTAGE_VALUE: { connection: "default", projectId, environment, path: "/", key } },
  });
  await writeFile(
    join(workspace, ".agent-canvas/environments.json"),
    JSON.stringify({
      version: 1,
      environments: {
        development: { purpose: "development", targets: { app: target(dev.id, "dev") } },
        cold: { purpose: "development", targets: { app: target(dev.id, "staging") } },
        missing: {
          purpose: "development",
          targets: { app: target(dev.id, "dev", "AC_ABSENT_KEY") },
        },
        production: { purpose: "production", targets: { app: target(prod.id, "prod") } },
      },
    }),
  );
  await cli(run());
  await cli(run("production"));
  assert(
    connected >= 3,
    "Both native proxy and standalone cloud requests must use the fault tunnel.",
  );
  report("real-provider-through-opaque-tls-tunnel", {
    provider: operator.siteUrl,
    host: hostname(),
    nativeCli: MIN_INFISICAL_CLI_VERSION,
    daemon: "not-used",
  });
  await cli(run("missing"), /Missing required/);
  report("missing-required-key-fails-without-fallback");

  fault(true);
  const rejectedBefore = rejected;
  await cli(run());
  const inspection = await cli(["env", "inspect", "development"]);
  assert(!inspection.stdout.includes(value));
  await cli(["env", "render", "development"]);
  await cli(run("production"), unavailable);
  await cli(run("cold"), unavailable);
  assert(
    rejected > rejectedBefore,
    "The fault must reject real cloud attempts, not just return a local test response.",
  );
  report("warm-cache-inspect-render-run-survive-cold-and-production-refuse-outage");
  console.log(
    JSON.stringify({
      waiting: "native token-check and secret-refresh tick during outage",
      seconds: 65,
    }),
  );
  await Bun.sleep(65_000);
  await cli(run());
  report("native-optimistic-cache-survives-background-check-outage");

  const before = await readPrivateJson<{ pid: number }>(join(state, "default.proxy.json"));
  await stopOwnedProxy();
  await cli(run(), unavailable);
  const after = await readPrivateJson<{ pid: number }>(join(state, "default.proxy.json"));
  assert(before?.pid !== after?.pid);
  report("proxy-restart-with-cold-cache-refuses-outage");
  fault(false);
  await cli(run());
  await cli(run("production"));
  report("network-recovery-refills-proxy-and-fresh-production");

  // Actual provider-issued short TTL, not a fabricated local expiry timestamp.
  await original.request(
    "default",
    "PATCH",
    `/api/v1/auth/universal-auth/identities/${identityId}`,
    { accessTokenTTL: 90, accessTokenMaxTTL: 90 },
    { operator: true },
  );
  await cli(["secrets", "refresh"]);
  const token = await readPrivateJson<{ accessToken: string; expiresAt: number }>(
    join(state, "default.token.json"),
  );
  assert(token && token.expiresAt - Date.now() <= 90_000 && token.expiresAt - Date.now() > 60_000);
  const retained = launch(run("development", true));
  await waitUntil(async () => retained.output().includes("ready"), 15_000);
  fault(true);
  console.log(
    JSON.stringify({ waiting: "real 90-second token renewal window and expiry", seconds: 92 }),
  );
  await Bun.sleep(Math.max(0, token.expiresAt - Date.now() - 55_000));
  await cli(run());
  report("still-valid-token-retains-warm-cache-during-failed-proactive-renewal");
  await Bun.sleep(Math.max(0, token.expiresAt - Date.now() + 1500));
  await cli(run(), /authentication(?: is unavailable| failed \(HTTP (?:429|5\d\d)\))/);
  assert((await runtime.status()).authentication === "expired");
  retained.child.stdin.end("check\n");
  const retainedResult = await retained.completion;
  assert(retainedResult.code === 0 && retainedResult.stdout.includes("retained"));
  report("expired-token-blocks-new-resolution-existing-process-retains-environment");
  fault(false);
  await cli(run());
  const renewed = await readPrivateJson<{ accessToken: string }>(join(state, "default.token.json"));
  assert(renewed?.accessToken !== token.accessToken);
  report("actual-provider-token-renewal-recovers-after-outage");
} finally {
  fault(false);
  for (const child of processes) child.kill("SIGTERM");
  await stopOwnedProxy();
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((yes) => tunnel.close(() => yes()));
  // Keep exact disposable resource IDs available if cloud cleanup fails.
  const cleanup = await Promise.allSettled([
    ...(identityId ? [admin.deleteIdentity(identityId)] : []),
    ...projects.map((id) => admin.deleteProject(id)),
  ]);
  if (cleanup.some((result) => result.status === "rejected")) {
    console.error(
      JSON.stringify({ cleanupRequired: true, identityId, projects, privateState: root }),
    );
    process.exitCode = 1;
  } else {
    await rm(root, { recursive: true, force: true });
    report("disposable-cloud-resources-proxy-and-private-test-state-cleaned");
  }
}
