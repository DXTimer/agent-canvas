// Opt-in actual compiled daemon + Codex identity/restart/profile smoke. No mock provider.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { commandPath } from "../packages/daemon/src/system/commands";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { persistContext } from "../packages/daemon/src/contexts/store";
import { insertProviderInstance } from "../packages/daemon/src/sessions/store";

if (process.env.AGENT_CANVAS_LIVE_CODEX_IDENTITY !== "1") {
  console.log(
    "Skipped: AGENT_CANVAS_LIVE_CODEX_IDENTITY=1 uses actual Codex and an isolated compiled daemon.",
  );
  process.exit(0);
}
const root = await realpath(await mkdtemp(join(tmpdir(), "canvas-codex-identity-")));
const workspace = join(root, "workspace"),
  data = join(root, "data"),
  home = join(root, "codex"),
  shadow = join(root, "shadow");
const binary = resolve(process.env.AGENT_CANVAS_ACCEPTANCE_DAEMON ?? "dist/agent-canvas-daemon");
const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const port = listener.port;
await listener.stop(true);
assert.ok(![4127, 43187, 5173, 5417, 5418, 5733].includes(port));
const url = `http://127.0.0.1:${port}`,
  hostId = `identity-${randomUUID()}`,
  instanceId = "identity-source",
  targetId = "identity-target";
const dbPath = join(data, "agent-canvas.sqlite"),
  processes = [];
let sessionId;
const evidence = {
  acceptance:
    "actual compiled Codex native identity, restart and same-account profile continuation",
  startedAt: new Date().toISOString(),
  scenarios: [],
};
try {
  for (const path of [workspace, data, home, shadow])
    await mkdir(path, { recursive: true, mode: 0o700 });
  const auth = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
  for (const directory of [home, shadow]) {
    await copyFile(auth, join(directory, "auth.json"));
    await chmod(join(directory, "auth.json"), 0o600);
  }
  const codex = commandPath("codex");
  assert.ok(codex);
  evidence.codexVersion = sync([codex, "--version"]).toString().trim();
  evidence.compiledSha256 = hash(await readFile(binary));
  sync(["git", "init", "--initial-branch=main", workspace]);
  const db = new Database(dbPath);
  initializeDaemonDatabase(db);
  const at = new Date().toISOString();
  persistContext(db, {
    id: "context",
    hostId,
    path: workspace,
    type: "repo_main",
    label: "Owned native identity proof",
    repo: { root: workspace, branch: "main" },
    managedBy: "user",
    cleanupPolicy: "retain",
    createdAt: at,
    lastUsedAt: at,
  });
  for (const [id, extra] of [
    [instanceId, {}],
    [targetId, { shadowHomePath: shadow }],
  ])
    insertProviderInstance(db, {
      id,
      hostId,
      kind: "codex-cli",
      transport: "codex-app-server",
      enabled: true,
      label: id,
      config: {
        homePath: home,
        model: "gpt-6-astra",
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        ...extra,
      },
      createdAt: at,
      updatedAt: at,
    });
  db.close();
  const first = start(binary, [], process.cwd());
  await ready(first);
  const phrase = `CANVAS-NECTAR-${randomUUID().slice(0, 8)}`;
  const created = await json(
    "/api/sessions",
    post({
      hostId,
      contextId: "context",
      runtimeAdapter: "codex-cli",
      providerInstanceId: instanceId,
      mode: "real",
      title: "Owned native identity",
      prompt: `Remember this verification phrase for later in this conversation: ${phrase}. Reply only READY. Do not use tools.`,
      launchOptions: { model: "gpt-6-astra", runtimeMode: "full-access" },
    }),
  );
  sessionId = created.session.id;
  evidence.sessionId = sessionId;
  const initial = await complete();
  evidence.nativeThreadId = initial.finished.threadId;
  assert.ok(evidence.nativeThreadId);
  assert.notEqual(evidence.nativeThreadId, sessionId);
  await checkIdentity(instanceId);
  evidence.initialTurnId = initial.finished.turnId;
  evidence.scenarios.push(
    "Actual initial turn's root native thread equals persisted session and provider binding/resume cursor",
  );
  await stop(first);
  const restarted = start(binary, [], process.cwd());
  await ready(restarted);
  await idle();
  await checkIdentity(instanceId);
  const recalled = await sendRecall();
  evidence.restartTurnId = recalled.finished.turnId;
  evidence.scenarios.push(
    "Compiled daemon restart resumes exact native thread and recalls prior prompt without tools",
  );
  await idle();
  const switched = await json(
    `/api/sessions/${sessionId}/provider-continuation`,
    post({
      providerInstanceId: targetId,
      expectedProviderInstanceId: instanceId,
      expectedAdapterSessionId: evidence.nativeThreadId,
    }),
  );
  assert.equal(switched.binding.providerInstanceId, targetId);
  assert.equal(switched.binding.adapterSessionId, evidence.nativeThreadId);
  await checkIdentity(targetId);
  const continued = await sendRecall();
  evidence.continuationTurnId = continued.finished.turnId;
  evidence.scenarios.push(
    "Same-account shadow profile native readiness and follow-up preserve exact thread/identity and prior memory",
  );
  evidence.result = "passed";

  async function sendRecall() {
    const id = randomUUID();
    await json(
      `/api/sessions/${sessionId}/conversation/turns`,
      post({
        id,
        input: {
          text: "Reply only with the verification phrase I gave you earlier. Do not use tools or read files.",
        },
      }),
    );
    const submission = await wait(
      async () => {
        const value = await json(`/api/sessions/${sessionId}/conversation/submissions/${id}`);
        return value.submission?.state === "sent" && value.submission;
      },
      90000,
      "native submission",
    );
    const result = await complete(submission.providerTurnId);
    assert.equal(result.finished.threadId, evidence.nativeThreadId);
    assert.ok(
      result.events.some(
        ({ event }) =>
          event.type === "message_chunk" &&
          event.role === "assistant" &&
          event.turnId === submission.providerTurnId &&
          event.text.includes(phrase),
      ),
      "actual same-thread recall",
    );
    assert.equal(
      result.events.filter(
        ({ event }) => event.type === "tool_call" && event.turnId === submission.providerTurnId,
      ).length,
      0,
    );
    return result;
  }
  async function checkIdentity(providerId) {
    const session = await currentSession();
    const binding = withDb((db) =>
      db.query("SELECT * FROM provider_session_bindings WHERE session_id=?").get(sessionId),
    );
    assert.equal(session.adapterSessionId, evidence.nativeThreadId);
    assert.equal(binding.adapter_session_id, evidence.nativeThreadId);
    assert.equal(binding.resume_cursor, evidence.nativeThreadId);
    assert.equal(binding.provider_instance_id, providerId);
  }
} catch (error) {
  evidence.result = "failed";
  evidence.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
  if (sessionId)
    evidence.failureEvents = (await runtimeEvents().catch(() => undefined))?.events.map(
      ({ sequence, event }) => ({
        sequence,
        type: event.type,
        threadId: event.threadId,
        turnId: event.turnId,
        status: event.status,
        ...(event.type === "error" ? { message: safeDiagnostic(event.message) } : {}),
      }),
    );
} finally {
  for (const proc of processes) await stop(proc);
  evidence.finishedAt = new Date().toISOString();
  const output =
    process.env.AGENT_CANVAS_CODEX_IDENTITY_EVIDENCE ??
    "/tmp/agent-canvas-codex-identity-evidence.json";
  await writeFile(output, JSON.stringify(evidence, null, 2));
  await rm(root, { recursive: true, force: true });
  console.log(JSON.stringify(evidence, null, 2));
  console.log(`Sanitized evidence: ${output}; owned processes/data cleaned.`);
}
async function complete(turnId) {
  return wait(
    async () => {
      const session = await currentSession();
      if (session.status === "failed") throw Error("Owned native session failed");
      const history = await json(`/api/sessions/${sessionId}/conversation/history?limit=100`);
      const finished = history.events.find(
        ({ event }) =>
          event.type === "turn_finished" &&
          !event.parentThreadId &&
          (!turnId || event.turnId === turnId),
      )?.event;
      if (!finished) return false;
      assert.ok(!/error|fail|cancel|interrupt/.test(finished.stopReason));
      return { finished, events: history.events };
    },
    90000,
    "native turn completion",
  );
}
async function idle() {
  return wait(
    async () => {
      const state = await json(`/api/sessions/${sessionId}/conversation`);
      return (
        !state.activeTurnId &&
        !state.recovery &&
        state.catalog?.capabilities?.structuredInput &&
        state
      );
    },
    60000,
    "native idle readiness",
  );
}
function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}
function sync(args) {
  const r = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode) throw Error(`Owned command failed: ${args[0]} (${r.exitCode})`);
  return r.stdout;
}
function post(body) {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}
async function json(path, init) {
  const r = await fetch(`${url}${path}`, { ...init, signal: AbortSignal.timeout(60000) });
  const text = await r.text();
  if (!r.ok) throw Error(`${path}: ${r.status} ${text.slice(0, 1500)}`);
  return text ? JSON.parse(text) : {};
}
async function wait(fn, timeout, label) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(200);
  }
  throw Error(`Timed out: ${label}`);
}
function withDb(fn) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
async function runtimeEvents() {
  return json(`/api/sessions/${sessionId}/runtime-events`);
}
async function currentSession() {
  const value = (await json("/api/sessions?scope=local")).find((s) => s.id === sessionId);
  assert.ok(value);
  return value;
}
function start(executable, args, cwd) {
  const env = {
    ...process.env,
    CODEX_HOME: home,
    AGENT_CANVAS_DATA_DIR: data,
    AGENT_CANVAS_HOST_ID: hostId,
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_DAEMON_PORT: String(port),
    AGENT_CANVAS_ALLOWED_ROOTS: root,
  };
  // Do not let the host's Codex desktop SQLite setting escape the owned profile.
  delete env.CODEX_SQLITE_HOME;
  const child = spawn(executable, args, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (data) => {
      logs = (logs + data.toString()).slice(-12000);
    });
  const value = { child, logs: () => logs };
  processes.push(value);
  return value;
}
async function ready(proc) {
  await wait(
    async () => {
      if (proc.child.exitCode !== null) throw Error(`Owned daemon exited (${proc.child.exitCode})`);
      try {
        return Boolean((await json("/api/identity")).host?.id);
      } catch {
        return false;
      }
    },
    45000,
    "daemon ready",
  );
}
async function stop(proc, signal = "SIGTERM") {
  if (!proc?.child.pid || proc.stopped) return;
  proc.stopped = true;
  try {
    process.kill(-proc.child.pid, signal);
  } catch {
    return;
  }
  if (proc.child.exitCode === null) {
    await Promise.race([new Promise((r) => proc.child.once("exit", r)), Bun.sleep(3000)]);
    if (proc.child.exitCode === null)
      try {
        process.kill(-proc.child.pid, "SIGKILL");
      } catch {
        /* Already exited */
      }
  }
}

function safeDiagnostic(value) {
  return String(value ?? "")
    .replaceAll(root, "<owned-root>")
    .replaceAll(homedir(), "<home>")
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer <redacted>")
    .replace(
      /((?:access_token|refresh_token|api_key|authorization|password)["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi,
      "$1<redacted>",
    )
    .slice(0, 1000);
}
