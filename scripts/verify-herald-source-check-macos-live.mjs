#!/usr/bin/env bun
/**
 * Live macOS acceptance for the compiled Herald source-check credential path.
 *
 * The Keychain lookup is performed by the real compiled daemon and the real
 * macOS `security` broker path. A stopped lookup must time out without
 * stalling health, leaking credential material, or activating a source.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

if (process.platform !== "darwin") {
  console.log("Herald source-check macOS acceptance skipped on non-macOS.");
  process.exit(0);
}

const root = resolve(".");
const compiledDaemon = join(root, "dist", "agent-canvas-daemon");
if (!existsSync(compiledDaemon)) throw new Error("Build the compiled daemon first.");

const dataDir = mkdtempSync(join(tmpdir(), "agent-canvas-herald-check-"));
const hostId = `acceptance-${randomUUID()}`;
const service = `com.simplyq.agent-canvas.integrations.${hostId}`;
const slowAccount = randomUUID();
const validAccount = randomUUID();
const slowRef = `keychain:v1:${hostId}:${slowAccount}`;
const validRef = `keychain:v1:${hostId}:${validAccount}`;
const canary = `source-check-${randomUUID()}`;
const security = "/usr/bin/security";

function add(account, restricted = false) {
  const result = spawnSync(
    security,
    [
      "add-generic-password",
      "-U",
      "-s",
      service,
      "-a",
      account,
      "-w",
      JSON.stringify({ token: canary }),
      ...(restricted ? ["-T", "/usr/bin/false"] : []),
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  assert.equal(result.status, 0, `Could not create temporary Keychain item: ${result.stderr}`);
}

function remove(account) {
  spawnSync(security, ["delete-generic-password", "-s", service, "-a", account], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function matchingSecurityProcesses(account) {
  const result = spawnSync("/bin/ps", ["-axo", "pid=,command="], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return String(result.stdout ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes("/usr/bin/security") && line.includes(account));
}

async function unusedPort() {
  return await new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("No ephemeral port."));
      server.close(() => resolvePort(address.port));
    });
  });
}

async function waitForHealth(base) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) return response.json();
    } catch {
      // The compiled daemon is still starting.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new Error("Compiled daemon did not become healthy.");
}

async function api(base, path, init = {}) {
  const response = await fetch(`${base}${path}`, init);
  const body = await response.json();
  return { status: response.status, body };
}

async function stop(child) {
  if (child.exitCode !== null) return;
  const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
  await exited;
  clearTimeout(timer);
}

const port = await unusedPort();
const base = `http://127.0.0.1:${port}`;
const daemon = spawn(compiledDaemon, [], {
  cwd: root,
  env: {
    ...process.env,
    AGENT_CANVAS_DAEMON_PORT: String(port),
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_HOST_ID: hostId,
    AGENT_CANVAS_DATA_DIR: dataDir,
    AGENT_CANVAS_ALLOWED_ROOTS: root,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const daemonOutput = [];
daemon.stdout.on("data", (chunk) => daemonOutput.push(String(chunk)));
daemon.stderr.on("data", (chunk) => daemonOutput.push(String(chunk)));

try {
  await waitForHealth(base);
  add(slowAccount, true);
  add(validAccount);
  const key = { kid: `hak_${"a".repeat(64)}`, keyVersion: 1, publicKey: "A".repeat(43) };
  const request = {
    integrationId: "github-codex-accept-e",
    queue: {
      serviceInstanceId: "service-1",
      customerId: "customer-1",
      endpointName: "issues",
      incarnation: "inc-1",
    },
    repositoryId: "123",
    dataUrl: "https://127.0.0.1:1",
    pinnedServiceInstanceId: "service-1",
    pinnedAudience: "issues",
    pinnedRingRevision: 1,
    pinnedAssertionKeys: [key],
  };

  const slowBootstrap = await api(base, "/api/workflows/external-triggers/sources/bootstrap", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...request, credentialRefSelector: slowRef }),
  });
  assert.equal(slowBootstrap.status, 200, JSON.stringify(slowBootstrap));
  const sourceId = slowBootstrap.body.source.id;

  const checkStartedAt = Date.now();
  const slowCheck = api(base, `/api/workflows/external-triggers/sources/${sourceId}/check`, {
    method: "POST",
  });
  let stoppedPid;
  const stopDeadline = Date.now() + 5_000;
  while (!stoppedPid && Date.now() < stopDeadline) {
    const processLine = matchingSecurityProcesses(slowAccount)[0];
    if (processLine) {
      stoppedPid = Number.parseInt(processLine.split(/\s+/u)[0] ?? "", 10);
      if (Number.isInteger(stoppedPid)) process.kill(stoppedPid, "SIGSTOP");
    }
    if (!stoppedPid) await new Promise((resolveDelay) => setTimeout(resolveDelay, 5));
  }
  assert.ok(stoppedPid, "could not observe the source-check Keychain child");

  const healthStartedAt = Date.now();
  const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1_000) });
  assert.equal(health.status, 200, "daemon health stalled during source check");
  assert.ok(
    Date.now() - healthStartedAt < 1_000,
    "daemon health exceeded its responsiveness bound",
  );

  const slowResult = await slowCheck;
  assert.equal(slowResult.status, 200, JSON.stringify(slowResult));
  assert.equal(slowResult.body.source.check.state, "failed");
  assert.equal(slowResult.body.source.check.diagnostic, "check_failed");
  assert.equal(slowResult.body.source.status, "disabled");
  assert.equal(slowResult.body.source.route, undefined);
  assert.doesNotMatch(JSON.stringify(slowResult), new RegExp(`${canary}|${slowAccount}`, "u"));
  assert.ok(Date.now() - checkStartedAt < 5_000, "source check exceeded its bounded timeout");
  assert.deepEqual(matchingSecurityProcesses(slowAccount), [], "stopped Keychain child leaked");

  const validBootstrap = await api(base, "/api/workflows/external-triggers/sources/bootstrap", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ...request,
      integrationId: "github-codex-accept-f",
      queue: { ...request.queue, endpointName: "issues-valid" },
      pinnedAudience: "issues-valid",
      credentialRefSelector: validRef,
    }),
  });
  assert.equal(validBootstrap.status, 200, JSON.stringify(validBootstrap));
  const validResult = await api(
    base,
    `/api/workflows/external-triggers/sources/${validBootstrap.body.source.id}/check`,
    { method: "POST" },
  );
  assert.equal(validResult.status, 200, JSON.stringify(validResult));
  assert.equal(validResult.body.source.check.state, "failed");
  assert.equal(validResult.body.source.check.diagnostic, "check_connection");
  assert.doesNotMatch(JSON.stringify(validResult), new RegExp(`${canary}|${validAccount}`, "u"));
  assert.equal((await fetch(`${base}/health`)).status, 200);
  console.log(JSON.stringify({ ok: true, provider: "macOS Keychain", sourceCheck: true }));
} catch (error) {
  console.error(error);
  console.error(daemonOutput.join(""));
  process.exitCode = 1;
} finally {
  await stop(daemon);
  remove(slowAccount);
  remove(validAccount);
  rmSync(dataDir, { recursive: true, force: true });
}
