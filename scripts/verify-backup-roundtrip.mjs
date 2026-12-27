import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { resolve } from "node:path";

const port = process.env.AGENT_CANVAS_VERIFY_BACKUP_PORT ?? "5147";
const baseUrl = `http://127.0.0.1:${port}`;
const dataDir = resolve(
  process.env.AGENT_CANVAS_VERIFY_BACKUP_DATA_DIR ?? ".tmp/verify-backup-roundtrip",
);
const at = "2026-07-14T10:00:00.000Z";
const healthTimeoutMs = Number(process.env.AGENT_CANVAS_VERIFY_BACKUP_HEALTH_TIMEOUT_MS ?? 60_000);
if (!Number.isSafeInteger(healthTimeoutMs) || healthTimeoutMs < 1000 || healthTimeoutMs > 300_000)
  throw new Error(
    "Backup daemon health timeout must be an integer from 1000 to 300000 milliseconds.",
  );

rmSync(dataDir, { recursive: true, force: true });

const daemon = spawn("bun", ["packages/daemon/src/index.ts"], {
  cwd: resolve("."),
  env: {
    ...process.env,
    AGENT_CANVAS_DAEMON_PORT: port,
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_DATA_DIR: dataDir,
    AGENT_CANVAS_ALLOWED_ROOTS: resolve("."),
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let output = "";
daemon.stdout.on("data", (chunk) => (output += chunk.toString()));
daemon.stderr.on("data", (chunk) => (output += chunk.toString()));

async function request(path, body = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} returned ${response.status}: ${text}`);
  return JSON.parse(text);
}

async function waitForDaemon() {
  const deadline = Date.now() + healthTimeoutMs;
  while (Date.now() < deadline) {
    if (daemon.exitCode !== null || daemon.signalCode !== null)
      throw new Error(`Daemon exited before becoming healthy.\n${output}`);
    try {
      const response = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(Math.min(2000, Math.max(1, deadline - Date.now()))),
      });
      if (response.ok) return;
    } catch {
      /* The daemon may still be starting. */
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
  }
  throw new Error(`Daemon did not become healthy.\n${output}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  await waitForDaemon();
  const exported = await request("/api/backups/export");
  exported.source.hostId = "source-host";
  exported.exportedAt = at;
  exported.tables.filesystem_contexts.push({
    id: "context-portable",
    host_id: "source-host",
    path: resolve("."),
    type: "repo_main",
    label: "portable",
    repo_json: null,
    owner_session_id: null,
    created_from_context_id: null,
    managed_by: null,
    cleanup_policy: null,
    created_at: at,
    last_used_at: at,
  });
  exported.tables.sessions.push({
    id: "session-portable",
    host_id: "source-host",
    context_id: "context-portable",
    runtime_adapter: "claude-code",
    status: "running",
    title: "Portable history",
    prompt: "Preserve this session",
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
  exported.tables.events.push({
    id: "event-portable",
    session_id: "session-portable",
    type: "message",
    level: "info",
    summary: "Portable evidence",
    body: "Round-trip proof",
    timestamp: at,
    raw_ref: null,
  });
  exported.tables.runtime_events.push({
    session_id: "session-portable",
    seq: 1,
    event_json: JSON.stringify({
      type: "turn_finished",
      sessionId: "session-portable",
      timestamp: at,
    }),
    timestamp: at,
  });
  exported.tables.canvases.push({
    id: "canvas-portable",
    title: "Portable canvas",
    created_at: at,
    updated_at: at,
    revision: 1,
  });
  exported.tables.objects.push({
    id: "object-portable",
    kind: "task",
    title: "Portable object",
    referenced_record_kind: "session",
    referenced_record_id: "session-portable",
    content_json: "{}",
    metadata_json: "{}",
    status: "active",
    created_by: "user",
    created_at: at,
    updated_at: at,
    archived_at: null,
  });
  exported.tables.presentations.push({
    id: "presentation-portable",
    canvas_id: "canvas-portable",
    object_id: "object-portable",
    kind: "card",
    shape_type: null,
    x: 10,
    y: 20,
    width: 240,
    height: 120,
    rotation: 0,
    parent_presentation_id: null,
    stacking_index: null,
    title: null,
    color: null,
    metadata_json: null,
    status: "visible",
    created_by: "user",
    created_at: at,
    updated_at: at,
  });

  const imported = await request("/api/backups/import", { bundle: exported });
  const roundTripped = await request("/api/backups/export");
  const session = roundTripped.tables.sessions.find((row) => row.id === "session-portable");

  assert(imported.ok, "Backup import did not succeed.");
  assert(imported.tables.sessions.imported === 1, "Session was not imported exactly once.");
  assert(
    session?.host_id === roundTripped.source.hostId,
    "Imported session host was not remapped.",
  );
  assert(session?.status === "stopped", "Imported active session was not made safe.");
  assert(
    roundTripped.tables.runtime_events.some(
      (row) => row.session_id === "session-portable" && row.seq === 1,
    ),
    "Runtime history did not survive the HTTP round trip.",
  );
  assert(
    roundTripped.tables.presentations.some((row) => row.id === "presentation-portable"),
    "Canvas presentation did not survive the HTTP round trip.",
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        daemon: baseUrl,
        format: roundTripped.format,
        version: roundTripped.version,
        importedSessionId: session.id,
        importedSessionStatus: session.status,
        importedCanvasId: "canvas-portable",
        excluded: roundTripped.excluded,
      },
      null,
      2,
    ),
  );
} finally {
  daemon.kill("SIGTERM");
  await Promise.race([
    once(daemon, "exit"),
    new Promise((resolveDelay) => setTimeout(resolveDelay, 1_500)),
  ]);
  rmSync(dataDir, { recursive: true, force: true });
}
