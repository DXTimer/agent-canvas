#!/usr/bin/env bun
/**
 * Live acceptance for the durable workflow HTTP boundary.
 *
 * Runs a REAL daemon process from packages/daemon/src/index.ts with its own
 * temporary data directory, an unused port, explicit allowed roots, and an
 * explicit allowed browser origin. Nothing about production origin or trust
 * enforcement is relaxed: the origin used here is passed to the daemon as its
 * configured control origin, and every request is loopback, exactly as the
 * control app's requests are.
 *
 * The daemon is then killed and started again against the same data directory to
 * prove the durable kernel survives process replacement.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const ORIGIN = "http://127.0.0.1:5173";
const SUBJECT = { kind: "pull_request", pullRequestId: `pr-live-${Date.now()}` };
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

function fail(message, detail) {
  console.error(`FAIL: ${message}`);
  if (detail !== undefined) console.error(detail);
  process.exitCode = 1;
  throw new Error(message);
}

function check(condition, message, detail) {
  if (!condition) fail(message, detail);
  console.log(`  ok: ${message}`);
}

async function unusedPort() {
  return await new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.once("error", rejectPort);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

async function waitForDaemon(base, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Daemon did not start within ${timeoutMs}ms`);
}

function startDaemon({ port, dataDir }) {
  const child = spawn("bun", ["packages/daemon/src/index.ts"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      AGENT_CANVAS_DATA_DIR: dataDir,
      AGENT_CANVAS_DAEMON_PORT: String(port),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_ALLOWED_ROOTS: repoRoot,
      AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: ORIGIN,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = [];
  child.stdout.on("data", (chunk) => log.push(String(chunk)));
  child.stderr.on("data", (chunk) => log.push(String(chunk)));
  return { child, log };
}

async function stopDaemon(daemon) {
  if (daemon.child.exitCode !== null) return;
  const exited = new Promise((r) => daemon.child.once("exit", r));
  daemon.child.kill("SIGTERM");
  const timer = setTimeout(() => daemon.child.kill("SIGKILL"), 5_000);
  await exited;
  clearTimeout(timer);
}

async function api(base, path, init = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { origin: ORIGIN, ...(init.headers ?? {}) },
  });
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

const dataDir = mkdtempSync(join(tmpdir(), "agent-canvas-workflow-live-"));
const port = await unusedPort();
const base = `http://127.0.0.1:${port}`;
let daemon;
let runId;

console.log(`Live workflow daemon acceptance`);
console.log(`  data dir: ${dataDir}`);
console.log(`  port:     ${port}`);
console.log(`  origin:   ${ORIGIN}`);

try {
  console.log("\n[1] first daemon process");
  daemon = startDaemon({ port, dataDir });
  await waitForDaemon(base);
  console.log(`  pid: ${daemon.child.pid}`);

  const definitions = await api(base, "/api/workflows/definitions");
  check(definitions.status === 200, "definitions are served", definitions);
  check(
    definitions.body.definitions.length === 1 &&
      definitions.body.definitions[0].procedureId === "pull-request-readiness",
    "the built-in procedure was registered at startup",
    definitions.body,
  );
  const digest = definitions.body.definitions[0].digest;

  const disallowed = await fetch(`${base}/api/workflows/definitions`, {
    headers: { origin: "http://evil.example" },
  });
  check(
    disallowed.status === 403,
    "a disallowed browser origin is refused by production enforcement",
    disallowed.status,
  );

  const created = await api(base, "/api/workflows/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ subject: SUBJECT, headSha: HEAD_A }),
  });
  check(created.status === 201, "a PR-readiness run is created", created);
  runId = created.body.run.id;
  check(created.body.effects.length === 1, "opening effects are enqueued", created.body.effects);
  console.log(`  run id: ${runId}`);

  const conflict = await api(base, "/api/workflows/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ subject: SUBJECT, headSha: HEAD_A }),
  });
  check(conflict.status === 409, "a duplicate active run is a 409", conflict);

  const signal = {
    type: "step.succeeded",
    source: "executor",
    sourceEventId: "sync-attempt-1",
    subject: SUBJECT,
    stepId: "sync_pull_request",
    attempt: 1,
    headSha: HEAD_A,
    observedAt: new Date().toISOString(),
  };
  const delivered = await api(base, `/api/workflows/runs/${runId}/signals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ signal }),
  });
  check(
    delivered.status === 201 && delivered.body.applied === true,
    "a signal is applied",
    delivered,
  );

  const duplicate = await api(base, `/api/workflows/runs/${runId}/signals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ signal: { ...signal, deliveredBy: "poll" } }),
  });
  check(
    duplicate.status === 200 && duplicate.body.ignoredReason === "duplicate_delivery",
    "a redelivered fact is a stable non-applied result",
    duplicate,
  );

  const badJson = await api(base, `/api/workflows/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{nope",
  });
  check(badJson.status === 400, "invalid JSON is 400, not 500", badJson);

  const oversized = await api(base, `/api/workflows/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "x".repeat(64 * 1024 + 1),
  });
  check(oversized.status === 413, "an oversized workflow body is 413", oversized);

  const missing = await api(base, "/api/workflows/runs/no-such-run");
  check(missing.status === 404, "an unknown run is 404", missing);

  const replay = await api(base, `/api/workflows/runs/${runId}/replay`);
  check(replay.status === 200 && replay.body.audit.matches === true, "replay matches", replay.body);

  console.log("\n[2] restarting the daemon process against the same data dir");
  await stopDaemon(daemon);
  daemon = startDaemon({ port, dataDir });
  await waitForDaemon(base);
  console.log(`  pid: ${daemon.child.pid}`);

  const afterDefinitions = await api(base, "/api/workflows/definitions");
  check(
    afterDefinitions.body.definitions.length === 1 &&
      afterDefinitions.body.definitions[0].digest === digest,
    "startup registration stayed idempotent across restart",
    afterDefinitions.body,
  );

  const afterRun = await api(base, `/api/workflows/runs/${runId}`);
  check(afterRun.status === 200, "the run survived process replacement", afterRun);
  check(
    afterRun.body.run.headSha === HEAD_A && afterRun.body.run.revision === 1,
    "the run's projection survived intact",
    afterRun.body.run,
  );

  const afterJournal = await api(base, `/api/workflows/runs/${runId}/signals`);
  check(afterJournal.body.signals.length === 1, "the signal journal survived", afterJournal.body);

  const afterEffects = await api(base, `/api/workflows/runs/${runId}/effects`);
  check(afterEffects.body.effects.length >= 1, "owed effects survived", afterEffects.body);

  const afterReplay = await api(base, `/api/workflows/runs/${runId}/replay`);
  check(
    afterReplay.body.audit.matches === true && afterReplay.body.audit.signalCount === 1,
    "replay still matches after restart",
    afterReplay.body.audit,
  );

  const headChanged = await api(base, `/api/workflows/runs/${runId}/signals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      signal: {
        type: "pull_request.head_changed",
        source: "github",
        sourceEventId: HEAD_B,
        subject: SUBJECT,
        headSha: HEAD_B,
        observedAt: new Date().toISOString(),
      },
    }),
  });
  check(
    headChanged.status === 201 && headChanged.body.run.headSha === HEAD_B,
    "the restarted daemon accepts new signals against the recovered run",
    headChanged.body.run,
  );

  console.log("\nPASS: live workflow daemon acceptance");
  console.log(`  data dir: ${dataDir}`);
  console.log(`  port:     ${port}`);
} catch (error) {
  console.error(error);
  if (daemon) console.error(daemon.log.join(""));
  process.exitCode = 1;
} finally {
  if (daemon) await stopDaemon(daemon);
  rmSync(dataDir, { recursive: true, force: true });
}
