#!/usr/bin/env bun
/** Real daemon + real Claude SDK acceptance for workflow agent dispatch. */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const origin = "http://127.0.0.1:5173";

function check(condition, message, detail) {
  if (condition) {
    console.log(`  ok: ${message}`);
    return;
  }
  throw new Error(
    `${message}${detail === undefined ? "" : `\n${JSON.stringify(detail, null, 2)}`}`,
  );
}

async function unusedPort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

async function waitFor(read, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value !== undefined) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    await Bun.sleep(150);
  }
  throw new Error(`Timed out after ${timeoutMs}ms. Last observation: ${String(last)}`);
}

function startDaemon({ port, dataDir, allowedRoot }) {
  const child = spawn("bun", ["packages/daemon/src/index.ts"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      AGENT_CANVAS_DATA_DIR: dataDir,
      AGENT_CANVAS_DAEMON_PORT: String(port),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_ALLOWED_ROOTS: `${repoRoot}:${allowedRoot}`,
      AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: origin,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = [];
  child.stdout.on("data", (chunk) => log.push(String(chunk)));
  child.stderr.on("data", (chunk) => log.push(String(chunk)));
  return { child, log };
}

async function stopDaemon(daemon) {
  if (!daemon || daemon.child.exitCode !== null) return;
  const exited = new Promise((resolveExit) => daemon.child.once("exit", resolveExit));
  daemon.child.kill("SIGTERM");
  const timer = setTimeout(() => daemon.child.kill("SIGKILL"), 5_000);
  await exited;
  clearTimeout(timer);
}

async function waitForDaemon(base, daemon) {
  return waitFor(async () => {
    if (daemon.child.exitCode !== null) {
      throw new Error(`Daemon exited ${daemon.child.exitCode}.\n${daemon.log.join("")}`);
    }
    const response = await fetch(`${base}/health`);
    return response.ok ? true : undefined;
  }, 30_000);
}

async function api(base, path, init = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      origin,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.headers ?? {}),
    },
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

const workRoot = realpathSync(mkdtempSync(join(tmpdir(), "agent-canvas-runtime-daemon-repo-")));
const repository = join(workRoot, "subject");
const dataDir = mkdtempSync(join(tmpdir(), "agent-canvas-runtime-daemon-data-"));
const port = await unusedPort();
const base = `http://127.0.0.1:${port}`;
let daemon;

try {
  execFileSync("git", ["init", "-q", "-b", "main", repository]);
  execFileSync("git", ["-C", repository, "config", "user.email", "runtime@example.test"]);
  execFileSync("git", ["-C", repository, "config", "user.name", "Runtime Acceptance"]);
  writeFileSync(join(repository, "README.md"), "# Workflow runtime acceptance\n");
  execFileSync("git", ["-C", repository, "add", "README.md"]);
  execFileSync("git", ["-C", repository, "commit", "-q", "-m", "acceptance fixture"]);
  const headSha = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  console.log("[1] start production daemon and register a clean real repository");
  daemon = startDaemon({ port, dataDir, allowedRoot: workRoot });
  await waitForDaemon(base, daemon);
  const canvases = await api(base, "/api/canvases");
  check(
    canvases.status === 200 && canvases.body.some((canvas) => canvas.id === "local-phase-1"),
    "default session canvas initialized through the product API",
    canvases,
  );
  const project = await api(base, "/api/projects", {
    method: "POST",
    body: JSON.stringify({
      name: "workflow-runtime-acceptance",
      source: { kind: "local", path: repository },
      deployments: [],
    }),
  });
  check(project.status === 201, "repository registered through the product API", project);
  const contexts = (await api(base, "/api/contexts?scope=local")).body;
  const context = contexts.find((candidate) => candidate.path === repository);
  check(Boolean(context), "approved filesystem context resolved", contexts);
  const providers = (await api(base, "/api/provider-instances")).body.instances;
  const provider = providers.find(
    (candidate) => candidate.id === "claude-sdk" && candidate.transport === "claude-sdk",
  );
  check(Boolean(provider), "real Claude SDK profile is enabled", providers);

  console.log("[2] drive a durable run to one agent effect and dispatch only through HTTP");
  const subject = { kind: "pull_request", pullRequestId: "pr-runtime-daemon-live" };
  const created = await api(base, "/api/workflows/runs", {
    method: "POST",
    body: JSON.stringify({ subject, headSha }),
  });
  check(created.status === 201, "workflow run created", created);
  const runId = created.body.run.id;
  const sendSignal = (signal) =>
    api(base, `/api/workflows/runs/${runId}/signals`, {
      method: "POST",
      body: JSON.stringify({ signal }),
    });
  const observedAt = new Date().toISOString();
  await sendSignal({
    type: "step.succeeded",
    source: "executor",
    sourceEventId: "runtime-daemon-live:sync",
    subject,
    stepId: "sync_pull_request",
    attempt: 1,
    headSha,
    observedAt,
  });
  await sendSignal({
    type: "pull_request.checks_completed",
    source: "github",
    sourceEventId: "runtime-daemon-live:checks",
    subject,
    headSha,
    outcome: "success",
    observedAt,
  });
  const effects = (await api(base, `/api/workflows/runs/${runId}/effects`)).body.effects;
  const effect = effects.find((candidate) => candidate.effect.kind === "run_agent_step");
  check(Boolean(effect), "one agent effect is owed", effects);
  const dispatched = await api(
    base,
    `/api/workflows/runs/${runId}/agent-effects/${effect.id}/dispatch`,
    {
      method: "POST",
      body: JSON.stringify({
        contextId: context.id,
        providerInstanceId: provider.id,
        runtimeMode: "auto",
      }),
    },
  );
  check(dispatched.status === 202, "agent dispatch accepted", dispatched);
  const executionId = dispatched.body.execution.id;
  const attemptFence = dispatched.body.execution.attemptFence;

  const completed = await waitFor(async () => {
    const response = await api(base, `/api/workflows/runs/${runId}/agent-executions`);
    const execution = response.body.executions.find((candidate) => candidate.id === executionId);
    if (["reported", "failed", "unknown_completion", "waiting_human"].includes(execution?.state)) {
      return execution;
    }
    return undefined;
  });
  check(
    completed.state === "reported" || completed.state === "waiting_human",
    "production launch delta linked a valid structured boundary",
    completed,
  );
  if (completed.state === "waiting_human") {
    check(
      completed.result?.status === "needs_decision" && completed.result?.decision?.options?.length,
      "missing preview became a typed human decision instead of inferred success",
      completed.result,
    );
  }
  check(Boolean(completed.sessionId), "execution has a real provider session", completed);
  const effectAfter = (await api(base, `/api/workflows/runs/${runId}/effects`)).body.effects.find(
    (candidate) => candidate.id === effect.id,
  );
  check(effectAfter.status === "completed", "outbox handoff completed before report", effectAfter);
  const runtimeEvents = (
    await api(base, `/api/sessions/${completed.sessionId}/runtime-events`)
  ).body.events.map((entry) => entry.event);
  check(
    runtimeEvents.some(
      (event) => event.type === "turn_finished" && event.providerKind === "claude-code",
    ),
    "canonical Claude turn boundary persisted",
    runtimeEvents,
  );

  console.log("[3] restart production daemon and prove idempotent receipt/session recovery");
  await stopDaemon(daemon);
  daemon = startDaemon({ port, dataDir, allowedRoot: workRoot });
  await waitForDaemon(base, daemon);
  const reopened = (
    await api(base, `/api/workflows/runs/${runId}/agent-executions`)
  ).body.executions.find((candidate) => candidate.id === executionId);
  check(
    reopened.state === completed.state &&
      reopened.attemptFence === attemptFence &&
      reopened.sessionId === completed.sessionId,
    "fenced execution and real session survived daemon replacement",
    reopened,
  );
  const repeated = await api(
    base,
    `/api/workflows/runs/${runId}/agent-effects/${effect.id}/dispatch`,
    {
      method: "POST",
      body: JSON.stringify({
        contextId: context.id,
        providerInstanceId: provider.id,
        runtimeMode: "auto",
      }),
    },
  );
  check(
    repeated.body.execution.attemptFence === attemptFence &&
      repeated.body.execution.sessionId === completed.sessionId,
    "repeat dispatch reused the same fence and session",
    repeated,
  );
  console.log(
    `[workflow agent daemon live] harness=claude-sdk run=${runId} execution=${executionId} session=${completed.sessionId} persisted=true`,
  );
} catch (error) {
  if (daemon?.log.length) console.error(daemon.log.join(""));
  throw error;
} finally {
  await stopDaemon(daemon);
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workRoot, { recursive: true, force: true });
}
