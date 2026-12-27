#!/usr/bin/env bun
/**
 * Live acceptance harness for the Workstreams operator view.
 *
 * Brings up a REAL isolated stack — real daemon process from
 * packages/daemon/src/index.ts, real Vite control app — on an isolated
 * temporary AGENT_CANVAS_DATA_DIR, unused ports, and matching allowed origins.
 * Production origin and trust enforcement are NOT relaxed: the control app's
 * origin is passed to the daemon as its configured control origin, exactly as in
 * normal local operation.
 *
 * PULL REQUEST SEEDING (supported product API, not a direct database write):
 * Pull requests are persisted through the daemon's real portable backup import
 * endpoint, `POST /api/backups/import`. `github_pull_requests` is a portable
 * table in the shipped backup policy, so this is the product's own supported
 * path for materializing PR history into a data directory — the same path an
 * operator uses to restore a machine. The control app then reads the records
 * through the genuine `/api/snapshot` bootstrap. No direct SQLite mutation is
 * used for this, and no UI data is mocked.
 *
 * Usage:
 *   bun scripts/verify-workstreams-ui-live.mjs          # bring up and hold
 *   bun scripts/verify-workstreams-ui-live.mjs --drive  # also drive a run to a gate
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  AGENT_CANVAS_BACKUP_POLICY,
  BACKUP_INCLUDED_DATABASE_TABLES,
} from "../packages/daemon/src/backup/policy";

const repoRoot = resolve(import.meta.dir, "..");
const drive = process.argv.includes("--drive");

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

async function waitFor(url, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok || response.status === 404) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const dataDir = mkdtempSync(join(tmpdir(), "agent-canvas-workstreams-ui-"));
const daemonPort = await unusedPort();
const controlPort = await unusedPort();
const origin = `http://localhost:${controlPort}`;
const daemonBase = `http://127.0.0.1:${daemonPort}`;
const controlBase = `http://localhost:${controlPort}`;

const dbPath = join(dataDir, "agent-canvas.sqlite");
const now = new Date().toISOString();
function pullRequestRow(overrides) {
  return {
    id: "pr-live-overseer-1",
    github_host: "github.com",
    repository_id: "repo-example-org-agent-canvas",
    repository_node_id: null,
    repository_full_name: "ExampleOrg/agent-canvas",
    number: 1042,
    node_id: null,
    url: "https://github.com/ExampleOrg/agent-canvas/pull/1042",
    title: "Durable workflow overseer",
    author_login: "example-user",
    state: "open",
    is_draft: 0,
    head_ref: "agent-canvas/overseer-core-d28f4d7a",
    head_sha: "4f1c2a9e7b6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b",
    base_ref: "main",
    created_at: now,
    updated_at: now,
    closed_at: null,
    merged_at: null,
    last_synced_at: now,
    ...overrides,
  };
}
const pullRequestRows = [
  pullRequestRow({}),
  pullRequestRow({
    id: "pr-live-overseer-2",
    number: 1043,
    title: "Workstreams operator view",
    head_ref: "agent-canvas/workstreams-ui",
    head_sha: "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b",
    url: "https://github.com/ExampleOrg/agent-canvas/pull/1043",
  }),
];

const daemon = spawn("bun", ["packages/daemon/src/index.ts"], {
  cwd: repoRoot,
  env: {
    ...process.env,
    AGENT_CANVAS_DATA_DIR: dataDir,
    AGENT_CANVAS_DAEMON_PORT: String(daemonPort),
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_ALLOWED_ROOTS: repoRoot,
    AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: origin,
  },
  stdio: ["ignore", "inherit", "inherit"],
});
await waitFor(`${daemonBase}/health`);

const control = spawn(
  "bunx",
  [
    "vite",
    "--host",
    "127.0.0.1",
    "--port",
    String(controlPort),
    "--strictPort",
    "packages/control",
  ],
  {
    cwd: repoRoot,
    env: {
      ...process.env,
      AGENT_CANVAS_DAEMON_PORT: String(daemonPort),
      AGENT_CANVAS_CONTROL_PORT: String(controlPort),
    },
    stdio: ["ignore", "inherit", "inherit"],
  },
);
await waitFor(controlBase);

async function api(path, init = {}) {
  const response = await fetch(`${daemonBase}${path}`, {
    ...init,
    headers: { origin, "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

// Persist the pull requests through the daemon's supported portable backup
// import API. This is the product's own restore path, not a database write.
const imported = await api("/api/backups/import", {
  method: "POST",
  body: JSON.stringify({
    mode: "merge",
    bundle: {
      format: "agent-canvas-portable-backup",
      version: 1,
      exportedAt: now,
      source: { hostId: "workstreams-acceptance-fixture", daemonVersion: "0.1.0-phase1" },
      policy: AGENT_CANVAS_BACKUP_POLICY,
      excluded: ["secrets", "host-trust", "provider-credentials", "runtime-processes"],
      // Every portable table must be present; only pull requests carry rows.
      tables: Object.fromEntries(
        BACKUP_INCLUDED_DATABASE_TABLES.map((table) => [
          table,
          table === "github_pull_requests" ? pullRequestRows : [],
        ]),
      ),
    },
  }),
});
if (imported.status !== 200) {
  console.error("Pull request seeding via backup import failed:", imported);
  process.exit(1);
}
console.log(
  `  seeded pull requests via /api/backups/import: ${JSON.stringify(
    imported.body?.tables?.github_pull_requests ?? imported.body,
  )}`,
);
const snapshot = await api("/api/snapshot");
const visiblePrs = (snapshot.body?.pullRequests ?? []).map(
  (pr) => `${pr.repositoryFullName}#${pr.number}`,
);
console.log(`  visible in /api/snapshot bootstrap: ${visiblePrs.join(", ") || "(none)"}`);

const pullRequest = { id: pullRequestRows[0].id };
const secondPullRequest = { id: pullRequestRows[1].id, headSha: pullRequestRows[1].head_sha };

let gatedRunId = "";
if (drive) {
  // Drive a second run all the way to an open human gate through the REAL API,
  // so the UI has a genuinely gated decision to resolve.
  const created = await api("/api/workflows/runs", {
    method: "POST",
    body: JSON.stringify({
      subject: { kind: "pull_request", pullRequestId: secondPullRequest.id },
      headSha: secondPullRequest.headSha,
    }),
  });
  gatedRunId = created.body.run.id;
  const subject = { kind: "pull_request", pullRequestId: secondPullRequest.id };
  const at = () => new Date().toISOString();
  const send = (signal) =>
    api(`/api/workflows/runs/${gatedRunId}/signals`, {
      method: "POST",
      body: JSON.stringify({ signal }),
    });
  await send({
    type: "step.succeeded",
    source: "executor",
    sourceEventId: "sync-1",
    subject,
    stepId: "sync_pull_request",
    attempt: 1,
    headSha: secondPullRequest.headSha,
    observedAt: at(),
  });
  await send({
    type: "pull_request.checks_completed",
    source: "github",
    sourceEventId: "check-suite-1",
    subject,
    headSha: secondPullRequest.headSha,
    outcome: "success",
    observedAt: at(),
  });
  await send({
    type: "pull_request.review_submitted",
    source: "github",
    sourceEventId: "review-1",
    subject,
    headSha: secondPullRequest.headSha,
    outcome: "approved",
    observedAt: at(),
  });
  await send({
    type: "step.succeeded",
    source: "executor",
    sourceEventId: "preview-1",
    subject,
    stepId: "preview_smoke",
    attempt: 1,
    headSha: secondPullRequest.headSha,
    observedAt: at(),
  });
  const run = await api(`/api/workflows/runs/${gatedRunId}`);
  console.log(`  gated run status: ${run.body.run.status}`);
}

const info = {
  dataDir,
  dbPath,
  daemonPort,
  controlPort,
  origin,
  daemonBase,
  controlBase,
  daemonPid: daemon.pid,
  controlPid: control.pid,
  seededPullRequests: [pullRequest.id, secondPullRequest.id],
  gatedRunId,
};
writeFileSync(join(dataDir, "harness.json"), JSON.stringify(info, null, 2));
console.log("\n=== WORKSTREAMS UI HARNESS READY ===");
console.log(JSON.stringify(info, null, 2));
console.log(`\nOpen: ${controlBase}/?view=workflows&workflowSection=procedures`);
console.log("Press Ctrl-C to stop.\n");

const shutdown = () => {
  daemon.kill("SIGTERM");
  control.kill("SIGTERM");
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
await new Promise(() => {});
