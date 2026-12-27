import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const port = process.env.AGENT_CANVAS_VERIFY_SCHEDULED_BACKUP_PORT ?? "5167";
const baseUrl = `http://127.0.0.1:${port}`;
const dataDir = resolve(".tmp/verify-scheduled-backups");

rmSync(dataDir, { recursive: true, force: true });

function startDaemon() {
  const child = spawn("bun", ["packages/daemon/src/index.ts"], {
    cwd: resolve("."),
    env: {
      ...process.env,
      AGENT_CANVAS_HOST_ID: "scheduled-backup-host",
      AGENT_CANVAS_DAEMON_PORT: port,
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_DATA_DIR: dataDir,
      AGENT_CANVAS_ALLOWED_ROOTS: resolve("."),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk.toString()));
  child.stderr.on("data", (chunk) => (output += chunk.toString()));
  return { child, output: () => output };
}

async function stopDaemon(daemon) {
  if (daemon.child.exitCode !== null || daemon.child.signalCode !== null) return;
  daemon.child.kill("SIGTERM");
  await Promise.race([
    once(daemon.child, "exit"),
    new Promise((resolveDelay) => setTimeout(resolveDelay, 1_500)),
  ]);
}

async function waitForDaemon(daemon) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (daemon.child.exitCode !== null || daemon.child.signalCode !== null)
      throw new Error(`Daemon exited before becoming healthy.\n${daemon.output()}`);
    try {
      const response = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(Math.min(2000, Math.max(1, deadline - Date.now()))),
      });
      if (response.ok) return;
    } catch {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
    }
  }
  throw new Error(`Daemon did not become healthy.\n${daemon.output()}`);
}

async function jsonRequest(path, method = "GET", body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} returned ${response.status}: ${text}`);
  return JSON.parse(text);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

let daemon = startDaemon();
try {
  await waitForDaemon(daemon);
  const configured = await jsonRequest("/api/backups/schedule", "PATCH", {
    enabled: true,
    scope: "local",
    intervalHours: 24,
    retention: { maxBackups: 2, maxAgeDays: 30 },
  });
  assert(configured.policy.id === "agent-canvas-portable-state", "Backup policy was not exposed.");
  assert(configured.nextRunAt, "Enabled schedule did not calculate a next run.");

  const first = await jsonRequest("/api/backups/run", "POST");
  const second = await jsonRequest("/api/backups/run", "POST");
  const third = await jsonRequest("/api/backups/run", "POST");
  const retained = await jsonRequest("/api/backups/schedule");
  assert(first.status === "complete", "First scheduled backup did not complete.");
  assert(retained.history.length === 2, "Retention did not keep exactly two archives.");
  assert(
    retained.history.map((record) => record.id).join(",") === `${third.id},${second.id}`,
    "Retention did not preserve the two newest archives.",
  );
  assert(
    !existsSync(resolve(first.destinationDir, first.fileName)),
    "Oldest artifact was not pruned.",
  );
  assert(
    !readdirSync(third.destinationDir).some((name) => name.endsWith(".tmp")),
    "Atomic backup left a temporary file behind.",
  );

  const valid = await jsonRequest(
    `/api/backups/scheduled/${encodeURIComponent(third.id)}/validate`,
    "POST",
  );
  assert(valid.valid && valid.compatible, "Fresh scheduled artifact did not validate.");
  const restored = await jsonRequest(
    `/api/backups/scheduled/${encodeURIComponent(third.id)}/restore`,
    "POST",
  );
  assert(restored.validation.valid && restored.result.ok, "Stored artifact did not restore.");

  await stopDaemon(daemon);
  daemon = startDaemon();
  await waitForDaemon(daemon);
  const restarted = await jsonRequest("/api/backups/schedule");
  assert(restarted.config.enabled, "Schedule configuration did not survive restart.");
  assert(restarted.history.length === 2, "Backup history did not survive restart.");
  assert(restarted.nextRunAt, "Restarted scheduler did not calculate the next run.");

  const artifactPath = resolve(third.destinationDir, third.fileName);
  const artifact = JSON.parse(readFileSync(artifactPath, "utf8"));
  artifact.bundle.source.hostId = "corrupted-host";
  writeFileSync(artifactPath, JSON.stringify(artifact));
  const corrupted = await jsonRequest(
    `/api/backups/scheduled/${encodeURIComponent(third.id)}/validate`,
    "POST",
  );
  assert(!corrupted.valid, "Corrupted scheduled artifact passed integrity validation.");
  assert(
    corrupted.errors.some((error) => error.includes("integrity")),
    "Corruption result did not explain the integrity failure.",
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        schedulePersisted: restarted.config,
        retainedBackupIds: restarted.history.map((record) => record.id),
        validBeforeCorruption: valid.valid,
        restoreMode: restored.result.mode,
        corruptionDetected: !corrupted.valid,
        policy: configured.policy,
      },
      null,
      2,
    ),
  );
} finally {
  await stopDaemon(daemon);
  rmSync(dataDir, { recursive: true, force: true });
}
