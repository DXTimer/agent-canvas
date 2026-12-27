import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { resolve } from "node:path";

const portA = process.env.AGENT_CANVAS_VERIFY_FLEET_BACKUP_PORT_A ?? "5157";
const portB = process.env.AGENT_CANVAS_VERIFY_FLEET_BACKUP_PORT_B ?? "5158";
const localBaseA = `http://127.0.0.1:${portA}`;
const localBaseB = `http://127.0.0.1:${portB}`;
const networkAddress = nonLoopbackIpv4Address();
const remoteBaseB = `http://${networkAddress}:${portB}`;
const dataDirA = resolve(".tmp/verify-fleet-backup-a");
const dataDirB = resolve(".tmp/verify-fleet-backup-b");
const at = "2026-07-15T10:00:00.000Z";

rmSync(dataDirA, { recursive: true, force: true });
rmSync(dataDirB, { recursive: true, force: true });

const daemonA = startDaemon("backup-a", portA, dataDirA);
const daemonB = startDaemon("backup-b", portB, dataDirB);

async function request(baseUrl, path, body = {}, method = "POST") {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${baseUrl}${path} returned ${response.status}: ${text}`);
  return JSON.parse(text);
}

async function waitForDaemon(daemon, baseUrl) {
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

function startDaemon(hostId, port, dataDir) {
  const child = spawn("bun", ["packages/daemon/src/index.ts"], {
    cwd: resolve("."),
    env: {
      ...process.env,
      AGENT_CANVAS_HOST_ID: hostId,
      AGENT_CANVAS_DAEMON_PORT: port,
      AGENT_CANVAS_DAEMON_HOST: "0.0.0.0",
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

function nonLoopbackIpv4Address() {
  for (const interfaces of Object.values(networkInterfaces())) {
    for (const address of interfaces ?? []) {
      if (address.family === "IPv4" && !address.internal) return address.address;
    }
  }
  throw new Error(
    "Fleet verification needs a non-loopback IPv4 interface for the signed boundary.",
  );
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  await Promise.all([waitForDaemon(daemonA, localBaseA), waitForDaemon(daemonB, localBaseB)]);

  const unsigned = await fetch(`${remoteBaseB}/api/backups/export`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scope: "local" }),
  });
  assert(
    unsigned.status === 401,
    `Unsigned non-local export returned ${unsigned.status}, expected 401.`,
  );

  const pairingToken = await request(localBaseB, "/api/pairing/token");
  const paired = await request(localBaseA, "/api/hosts", {
    address: remoteBaseB,
    user: "verify",
    auth: { kind: "key", keyPathOrValue: "unused" },
    pairingToken: pairingToken.token,
  });
  assert(paired.host.id === "backup-b", "Coordinator did not pair with backup-b.");

  const fleet = await request(localBaseA, "/api/backups/export", { scope: "fleet" });
  assert(fleet.format === "agent-canvas-fleet-backup", "Fleet export returned the wrong format.");
  assert(fleet.complete === true, "Fleet export was unexpectedly partial.");
  assert(
    fleet.hosts.length === 2,
    `Fleet export contained ${fleet.hosts.length} hosts, expected 2.`,
  );
  const remoteEntry = fleet.hosts.find((entry) => entry.hostId === "backup-b");
  assert(remoteEntry, "Fleet export did not include backup-b.");

  remoteEntry.bundle.tables.filesystem_contexts.push({
    id: "context-fleet-remote",
    host_id: "backup-b",
    path: resolve("."),
    type: "repo_main",
    label: "fleet remote",
    repo_json: null,
    owner_session_id: null,
    created_from_context_id: null,
    managed_by: null,
    cleanup_policy: null,
    created_at: at,
    last_used_at: at,
  });
  remoteEntry.bundle.tables.sessions.push({
    id: "session-fleet-remote",
    host_id: "backup-b",
    context_id: "context-fleet-remote",
    runtime_adapter: "claude-code",
    status: "running",
    title: "Fleet remote history",
    prompt: "Prove signed remote restore",
    context_mode: null,
    context_package_id: null,
    launch_options_json: null,
    adapter_session_id: null,
    parent_session_id: null,
    adapter_parent_session_id: null,
    forked_at: null,
    disposition: "open",
    disposition_at: null,
    context_snapshot_json: null,
    created_at: at,
    updated_at: at,
    stopped_at: null,
  });
  remoteEntry.bundle.tables.events.push({
    id: "event-fleet-remote",
    session_id: "session-fleet-remote",
    type: "message",
    level: "info",
    summary: "Signed fleet restore",
    body: "Two-daemon acceptance evidence",
    timestamp: at,
    raw_ref: null,
  });
  remoteEntry.bundle.tables.runtime_events.push({
    session_id: "session-fleet-remote",
    seq: 1,
    event_json: JSON.stringify({
      type: "turn_finished",
      sessionId: "session-fleet-remote",
      timestamp: at,
    }),
    timestamp: at,
  });

  const imported = await request(localBaseA, "/api/backups/import", {
    bundle: fleet,
    mode: "merge",
  });
  assert(imported.scope === "fleet" && imported.complete, "Fleet import did not complete.");
  assert(imported.hosts.length === 2, "Fleet import did not report both hosts.");

  const remoteAfterImport = await request(localBaseB, "/api/backups/export", { scope: "local" });
  const session = remoteAfterImport.tables.sessions.find(
    (row) => row.id === "session-fleet-remote",
  );
  assert(session?.host_id === "backup-b", "Remote session host identity was not preserved.");
  assert(session?.status === "stopped", "Restored active remote session was not made safe.");
  assert(
    remoteAfterImport.tables.runtime_events.some(
      (row) => row.session_id === "session-fleet-remote" && row.seq === 1,
    ),
    "Remote runtime history did not survive fleet restore.",
  );

  await stopDaemon(daemonB);
  const partial = await request(localBaseA, "/api/backups/export", { scope: "fleet" });
  assert(partial.complete === false, "Offline paired host did not produce a partial fleet backup.");
  assert(
    partial.hosts.some((entry) => entry.hostId === "backup-a"),
    "Partial backup lost local data.",
  );
  assert(
    partial.failures.some((failure) => failure.hostId === "backup-b"),
    "Partial backup did not identify the unavailable paired host.",
  );

  await request(
    localBaseA,
    "/api/backups/schedule",
    {
      scope: "fleet",
      retention: { maxBackups: 2, maxAgeDays: 30 },
    },
    "PATCH",
  );
  const scheduledPartial = await request(localBaseA, "/api/backups/run");
  assert(
    scheduledPartial.status === "partial",
    "Offline host was not recorded as a partial scheduled backup.",
  );
  assert(
    scheduledPartial.failures.some((failure) => failure.hostId === "backup-b"),
    "Scheduled partial backup did not retain the unavailable host identity.",
  );
  const scheduledValidation = await request(
    localBaseA,
    `/api/backups/scheduled/${encodeURIComponent(scheduledPartial.id)}/validate`,
  );
  assert(scheduledValidation.valid, "Partial scheduled backup failed integrity validation.");

  console.log(
    JSON.stringify(
      {
        ok: true,
        coordinator: "backup-a",
        remote: "backup-b",
        signedBoundary: remoteBaseB,
        unsignedNonLocalStatus: unsigned.status,
        exportedHosts: fleet.hosts.map((entry) => entry.hostId),
        importedRemoteSession: session.id,
        importedRemoteStatus: session.status,
        partialFailureHost: partial.failures[0]?.hostId,
        scheduledPartialStatus: scheduledPartial.status,
        scheduledPartialValid: scheduledValidation.valid,
      },
      null,
      2,
    ),
  );
} finally {
  await Promise.all([stopDaemon(daemonA), stopDaemon(daemonB)]);
  rmSync(dataDirA, { recursive: true, force: true });
  rmSync(dataDirB, { recursive: true, force: true });
}
