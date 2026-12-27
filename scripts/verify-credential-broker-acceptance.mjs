import assert from "node:assert/strict";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

if (process.platform !== "darwin") {
  console.log("Credential broker macOS acceptance skipped on non-macOS.");
  process.exit(0);
}

const root = resolve(".");
const compiledDaemon = join(root, "dist", "agent-canvas-daemon");
if (!existsSync(compiledDaemon)) {
  throw new Error("Build the compiled daemon before credential broker acceptance.");
}

const directory = mkdtempSync(join(tmpdir(), "agent-canvas-credential-broker-"));
const hostId = `acceptance-${randomUUID()}`;
const account = randomUUID();
const slowAccount = randomUUID();
const secretRef = `keychain:v1:${hostId}:${account}`;
const slowSecretRef = `keychain:v1:${hostId}:${slowAccount}`;
const service = `com.simplyq.agent-canvas.integrations.${hostId}`;
const payload = JSON.stringify({ canary: randomUUID() });
const security = "/usr/bin/security";

function probe(executable, args) {
  return spawnSync(executable, args, {
    cwd: root,
    env: { ...process.env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000,
  });
}

function matchingSecurityProcesses(account) {
  const result = spawnSync("/bin/ps", ["-axo", "pid=,ppid=,command="], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return String(result.stdout ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes("/usr/bin/security") && line.includes(account));
}

function delay(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

async function stopOwnedSecurityAndAssertCleanup(accountToStop, secretRefToStop) {
  const child = spawn(compiledDaemon, ["--resolve-host-credential", hostId, secretRefToStop], {
    cwd: root,
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  let stoppedPid;
  const deadline = Date.now() + 2_000;
  while (!stoppedPid && Date.now() < deadline) {
    const match = matchingSecurityProcesses(accountToStop)[0];
    if (match) {
      stoppedPid = Number.parseInt(match.split(/\s+/u)[0] ?? "", 10);
      if (Number.isInteger(stoppedPid)) process.kill(stoppedPid, "SIGSTOP");
    }
    if (!stoppedPid) await delay(2);
  }

  assert.ok(stoppedPid, "could not observe the owned /usr/bin/security child");
  const exitStatus = await new Promise((resolvePromise) => {
    child.once("close", (status) => resolvePromise(status));
  });
  assert.notEqual(exitStatus, 0, "stopped Keychain lookup unexpectedly succeeded");
  assert.doesNotMatch(stderr, new RegExp(`canary|${accountToStop}`, "u"));
  await delay(100);
  assert.deepEqual(
    matchingSecurityProcesses(accountToStop),
    [],
    "stopped Keychain lookup left an owned security child or grandchild behind",
  );
}

function assertDenied(result, label) {
  assert.notEqual(result.status, 0, `${label} unexpectedly resolved a host credential`);
  assert.equal(String(result.stdout ?? ""), "", `${label} emitted credential data`);
  assert.doesNotMatch(
    String(result.stderr ?? ""),
    new RegExp(`canary|${account}`, "u"),
    `${label} leaked Keychain data`,
  );
}

try {
  const add = spawnSync(
    security,
    ["add-generic-password", "-U", "-s", service, "-a", account, "-w", payload],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  assert.equal(add.status, 0, `Could not create temporary Keychain item: ${add.stderr}`);
  const slowAdd = spawnSync(
    security,
    [
      "add-generic-password",
      "-U",
      "-s",
      service,
      "-a",
      slowAccount,
      "-w",
      payload,
      "-T",
      "/usr/bin/false",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  assert.equal(
    slowAdd.status,
    0,
    `Could not create restricted temporary Keychain item: ${slowAdd.stderr}`,
  );

  const compiled = probe(compiledDaemon, ["--resolve-host-credential", hostId, secretRef]);
  assert.equal(
    compiled.status,
    0,
    `Compiled daemon failed to resolve its canary: ${compiled.stderr}`,
  );
  assert.deepEqual(JSON.parse(String(compiled.stdout)), JSON.parse(payload));

  await stopOwnedSecurityAndAssertCleanup(slowAccount, slowSecretRef);

  assertDenied(
    probe(compiledDaemon, ["--resolve-host-credential", `${hostId}-wrong-host`, secretRef]),
    "wrong host",
  );
  assertDenied(
    probe(compiledDaemon, [
      "--resolve-host-credential",
      hostId,
      `keychain:v1:${hostId}:not-a-uuid`,
    ]),
    "malformed reference",
  );

  assertDenied(
    probe(process.execPath, [
      join(root, "packages/daemon/src/index.ts"),
      "--resolve-host-credential",
      hostId,
      secretRef,
    ]),
    "development Bun",
  );

  const renamedBun = join(directory, "agent-canvas-daemon-spoof");
  cpSync(process.execPath, renamedBun);
  appendFileSync(renamedBun, "agent-canvas-daemon-compiled-v1\n");
  chmodSync(renamedBun, 0o755);
  assertDenied(
    probe(renamedBun, [
      join(root, "packages/daemon/src/index.ts"),
      "--resolve-host-credential",
      hostId,
      secretRef,
    ]),
    "marker-appended renamed Bun",
  );
  const injectedProperty = probe(renamedBun, [
    "-e",
    `
      Bun.embeddedFiles = [{ name: "agent-canvas-daemon-review.identity" }];
      process.argv.push(
        "--resolve-host-credential",
        ${JSON.stringify(hostId)},
        ${JSON.stringify(secretRef)},
      );
      const { runHostCredentialResolutionChild } = await import(
        ${JSON.stringify(join(root, "packages/daemon/src/integrations/credential-broker.ts"))}
      );
      await runHostCredentialResolutionChild();
    `,
  ]);
  assertDenied(injectedProperty, "injected embeddedFiles property");

  console.log(
    JSON.stringify({
      ok: true,
      provider: "macOS Keychain",
      compiledDaemon,
      denied: [
        "development Bun",
        "marker-appended renamed Bun",
        "injected embeddedFiles property",
        "wrong host",
        "malformed reference",
      ],
      temporaryItem: true,
    }),
  );
} finally {
  spawnSync(security, ["delete-generic-password", "-s", service, "-a", account], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  spawnSync(security, ["delete-generic-password", "-s", service, "-a", slowAccount], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  rmSync(directory, { recursive: true, force: true });
}
