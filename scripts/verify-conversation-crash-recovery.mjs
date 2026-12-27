import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, copyFile, chmod, rm, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { persistContext } from "../packages/daemon/src/contexts/store";
import { insertProviderInstance } from "../packages/daemon/src/sessions/store";
import { commandPath } from "../packages/daemon/src/system/commands";

// Actual native Codex, isolated daemon and Git workspace. No mock provider is used.
const root = await mkdtemp(join(tmpdir(), "canvas-conversation-crash-"));
const workspace = join(root, "workspace"),
  data = join(root, "data"),
  home = join(root, "codex-home");
const hostId = `crash-owner-${randomUUID()}`;
const binary = commandPath("codex");
assert.ok(binary, "Actual Codex executable is required");
const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const port = listener.port;
await listener.stop(true);
assert.ok(![4127, 43187, 5173, 5417, 5418, 5733].includes(port));
const url = `http://127.0.0.1:${port}`;
const daemons = [];
let sessionId;
const evidence = {
  acceptance: "actual-Codex-whole-daemon-crash-recovery",
  root,
  port,
  assertions: [],
};
const post = (body) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
async function json(path, init) {
  const response = await fetch(`${url}${path}`, { ...init, signal: AbortSignal.timeout(60_000) });
  const body = await response.text();
  if (!response.ok) throw new Error(`${path}: ${response.status} ${body.slice(0, 1000)}`);
  return body ? JSON.parse(body) : {};
}
async function wait(predicate, timeout = 60_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await predicate();
    if (result) return result;
    await Bun.sleep(200);
  }
  throw new Error("Bounded native recovery check timed out");
}
function start() {
  const executable =
    process.env.AGENT_CANVAS_RECOVERY_DAEMON_BINARY ?? resolve("dist/agent-canvas-daemon");
  const child = spawn(executable, [], {
    cwd: process.cwd(),
    detached: true,
    env: {
      ...process.env,
      AGENT_CANVAS_DATA_DIR: data,
      AGENT_CANVAS_HOST_ID: hostId,
      AGENT_CANVAS_DAEMON_PORT: String(port),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_ALLOWED_ROOTS: root,
      CODEX_HOME: home,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      output = (output + chunk.toString()).slice(-16000);
    });
  const daemon = { child, logs: () => output };
  daemons.push(daemon);
  return daemon;
}
async function ready(daemon) {
  await wait(async () => {
    if (daemon.child.exitCode !== null) throw new Error(`Owned daemon exited: ${daemon.logs()}`);
    try {
      return !!(await json("/api/identity")).host?.id;
    } catch {
      return false;
    }
  }, 45_000);
}
const conversation = () => `/api/sessions/${sessionId}/conversation`;
async function history() {
  return (await json(`${conversation()}/history?limit=500`)).events.map((row) => row.event);
}
try {
  for (const path of [workspace, data, home]) await mkdir(path, { recursive: true, mode: 0o700 });
  await copyFile(
    join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
    join(home, "auth.json"),
  );
  await chmod(join(home, "auth.json"), 0o600);
  for (const args of [
    ["init", "--initial-branch=main", workspace],
    ["-C", workspace, "config", "user.name", "Recovery Acceptance"],
    ["-C", workspace, "config", "user.email", "acceptance@example.test"],
  ]) {
    const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
    assert.equal(result.exitCode, 0, result.stderr.toString());
  }
  await writeFile(join(workspace, "README.md"), "Disposable recovery workspace.\n");
  for (const args of [
    ["-C", workspace, "add", "README.md"],
    ["-C", workspace, "-c", "commit.gpgsign=false", "commit", "-m", "Controlled baseline"],
  ])
    assert.equal(Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" }).exitCode, 0);
  const db = new Database(join(data, "agent-canvas.sqlite"));
  initializeDaemonDatabase(db);
  const at = new Date().toISOString();
  persistContext(db, {
    id: "recovery-context",
    hostId,
    path: workspace,
    type: "repo_main",
    label: "Recovery",
    repo: { root: workspace, branch: "main" },
    managedBy: "user",
    cleanupPolicy: "retain",
    createdAt: at,
    lastUsedAt: at,
  });
  insertProviderInstance(db, {
    id: "recovery-codex",
    hostId,
    kind: "codex-cli",
    transport: "codex-app-server",
    enabled: true,
    label: "Recovery Codex",
    config: { binaryPath: binary, homePath: home, approvalPolicy: "never", sandbox: "read-only" },
    createdAt: at,
    updatedAt: at,
  });
  db.close();
  const first = start();
  await ready(first);
  const prompt =
    "Run exactly the terminal command sleep 45. Wait for that command to finish before replying only crashed-turn-finished. Do not edit files.";
  const created = await json(
    "/api/sessions",
    post({
      hostId,
      contextId: "recovery-context",
      runtimeAdapter: "codex-cli",
      providerInstanceId: "recovery-codex",
      title: "Disposable crash recovery",
      mode: "real",
      prompt,
      initialInput: { text: prompt },
    }),
  );
  sessionId = created.session.id;
  const before = await wait(async () => {
    const events = await history();
    return (
      events.some(
        (event) =>
          event.type === "tool_call" &&
          event.status === "in_progress" &&
          /sleep\s+45/u.test(JSON.stringify(event.input)),
      ) && events
    );
  }, 60_000);
  const started = before.find((event) => event.type === "turn_started" && !event.parentThreadId);
  assert.ok(started?.turnId);
  assert.equal(
    before.some((event) => event.type === "turn_finished" && event.turnId === started.turnId),
    false,
  );
  evidence.turnId = started.turnId;
  const activeBeforeQueue = await json(conversation());
  assert.equal(
    activeBeforeQueue.activeTurnId,
    started.turnId,
    "The exact sleep turn must still be durably active before queueing",
  );
  const queuedId = randomUUID();
  await json(
    `${conversation()}/turns`,
    post({
      id: queuedId,
      input: { text: "Reply exactly QUEUED-AFTER-CRASH-ONCE. Do not use tools." },
    }),
  );
  const queued = await json(`${conversation()}/submissions/${queuedId}`);
  if (queued.submission.state !== "queued") {
    evidence.queueFailure = {
      state: await json(conversation()),
      recentEvents: (await history()).slice(-12),
    };
  }
  assert.equal(queued.submission.state, "queued");
  evidence.assertions.push(
    "actual native tool turn active and follow-up durably queued before crash",
  );
  const exited = new Promise((resolve) => first.child.once("exit", resolve));
  first.child.kill("SIGKILL");
  await exited;
  evidence.assertions.push("only the disposable owning daemon SIGKILLed");
  const restarted = start();
  await ready(restarted);
  const after = await wait(async () => {
    const state = await json(conversation());
    const events = await history();
    const receipt = await json(`${conversation()}/submissions/${queuedId}`);
    return (
      !state.activeTurnId &&
      !state.recovery &&
      receipt.submission.state === "sent" &&
      receipt.submission.providerTurnId &&
      events.some(
        (event) =>
          event.type === "turn_finished" && event.turnId === receipt.submission.providerTurnId,
      ) && { state, events, submission: receipt.submission }
    );
  }, 90_000);
  const priorFinish = after.events.filter(
    (event) => event.type === "turn_finished" && event.turnId === started.turnId,
  );
  assert.equal(priorFinish.length, 1);
  assert.ok(["interrupted", "failed", "completed"].includes(priorFinish[0].stopReason));
  assert.equal(
    after.events.filter(
      (event) => event.type === "turn_started" && event.turnId === after.submission.providerTurnId,
    ).length,
    1,
  );
  assert.equal(
    after.events.filter(
      (event) =>
        event.type === "message_chunk" && event.role === "user" && event.submissionId === queuedId,
    ).length,
    1,
  );
  assert.ok(
    after.events.some(
      (event) =>
        event.type === "message_chunk" &&
        event.role === "assistant" &&
        event.turnId === after.submission.providerTurnId &&
        event.text.includes("QUEUED-AFTER-CRASH-ONCE"),
    ),
  );
  evidence.priorStopReason = priorFinish[0].stopReason;
  evidence.assertions.push(
    "native exact prior terminal reconciled",
    "queued follow-up admitted exactly once and completed",
    "no stale active turn or recovery uncertainty remained",
  );
  await json(`/api/sessions/${sessionId}/stop`, post({}));
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  console.error(
    JSON.stringify(
      { error: String(error), sessionId, evidence, logs: daemons.map((daemon) => daemon.logs()) },
      null,
      2,
    ),
  );
  throw error;
} finally {
  for (const daemon of daemons) {
    if (daemon.child.exitCode === null && daemon.child.signalCode === null) {
      daemon.child.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => daemon.child.once("exit", resolve)),
        Bun.sleep(3000),
      ]);
    }
    try {
      process.kill(-daemon.child.pid, "SIGKILL");
    } catch {
      /* only this owned detached group */
    }
  }
  await rm(root, { recursive: true, force: true });
}
