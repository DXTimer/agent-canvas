import { retainConversationEvent } from "../packages/daemon/src/sessions/conversation-history-policy.ts";
// Actual pre-adoption Canvas -> current compiled daemon, sharing only an owned
// database/profile. Native Codex generation and command approval are not mocked.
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

if (process.env.AGENT_CANVAS_LIVE_UPGRADE !== "1") {
  console.log(
    "Skipped: AGENT_CANVAS_LIVE_UPGRADE=1 uses actual Codex in a disposable old/current daemon upgrade.",
  );
  process.exit(0);
}
const baseline = "e7981ac577c0732075e21da7ca3941f4a3f21198";
const root = await realpath(await mkdtemp(join(tmpdir(), "canvas-native-upgrade-")));
const checkout = join(root, "baseline"),
  workspace = join(root, "workspace"),
  data = join(root, "data"),
  home = join(root, "codex");
const binary = resolve(process.env.AGENT_CANVAS_ACCEPTANCE_DAEMON ?? "dist/agent-canvas-daemon");
const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const port = listener.port;
await listener.stop(true);
assert.ok(![4127, 43187, 5173, 5417, 5418, 5733].includes(port));
const url = `http://127.0.0.1:${port}`,
  hostId = `upgrade-${randomUUID()}`,
  instanceId = "upgrade-codex";
const dbPath = join(data, "agent-canvas.sqlite");
const processes = [];
let sessionId;
const evidence = {
  baseline,
  acceptance: "actual native Codex in-place Canvas upgrade",
  scenarios: [],
  startedAt: new Date().toISOString(),
};
try {
  for (const path of [checkout, workspace, data, home])
    await mkdir(path, { recursive: true, mode: 0o700 });
  await copyFile(
    join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
    join(home, "auth.json"),
  );
  await chmod(join(home, "auth.json"), 0o600);
  const codex = commandPath("codex");
  assert.ok(codex, "Actual Codex executable required");
  evidence.codexVersion = sync([codex, "--version"]).toString().trim();
  evidence.compiledSha256 = hash(await readFile(binary));
  const archive = join(root, "baseline.tar");
  await writeFile(archive, sync(["git", "archive", "--format=tar", baseline]));
  sync(["tar", "-xf", archive, "-C", checkout]);
  console.log("Installing frozen pre-adoption dependencies in a private archive.");
  await run(
    [process.execPath, "--no-env-file", "install", "--frozen-lockfile", "--ignore-scripts"],
    checkout,
  );
  sync(["git", "init", "--initial-branch=main", workspace]);
  for (const [key, value] of [
    ["user.name", "Upgrade Acceptance"],
    ["user.email", "upgrade@example.test"],
    ["commit.gpgsign", "false"],
  ])
    sync(["git", "-C", workspace, "config", key, value]);
  await writeFile(
    join(workspace, "proof.cjs"),
    'process.stdout.write("UPGRADE-FRUIT: QUINCE\\n");\n',
  );
  sync(["git", "-C", workspace, "add", "."]);
  sync(["git", "-C", workspace, "commit", "-m", "Controlled upgrade baseline"]);
  const { initializeDaemonDatabase } = await import(
    join(checkout, "packages/daemon/src/db/schema.ts")
  );
  const { persistContext } = await import(join(checkout, "packages/daemon/src/contexts/store.ts"));
  const { insertProviderInstance } = await import(
    join(checkout, "packages/daemon/src/sessions/store.ts")
  );
  const db = new Database(dbPath);
  initializeDaemonDatabase(db);
  const at = new Date().toISOString();
  persistContext(db, {
    id: "upgrade-context",
    hostId,
    path: workspace,
    type: "repo_main",
    label: "Native upgrade acceptance",
    repo: { root: workspace, branch: "main" },
    managedBy: "user",
    cleanupPolicy: "retain",
    createdAt: at,
    lastUsedAt: at,
  });
  insertProviderInstance(db, {
    id: instanceId,
    hostId,
    kind: "codex-cli",
    transport: "codex-app-server",
    enabled: true,
    label: "Native upgrade Codex",
    config: {
      homePath: home,
      model: "gpt-6-astra",
      approvalPolicy: "untrusted",
      sandbox: "read-only",
    },
    createdAt: at,
    updatedAt: at,
  });
  db.close();
  const old = start(process.execPath, ["--no-env-file", "packages/daemon/src/index.ts"], checkout);
  await ready(old);
  const created = await json(
    "/api/sessions",
    post({
      hostId,
      contextId: "upgrade-context",
      runtimeAdapter: "codex-cli",
      providerInstanceId: instanceId,
      mode: "real",
      title: "Native upgrade acceptance",
      prompt:
        "Run exactly node proof.cjs once. Remember the verification fruit in its output for later. Do not inspect or edit any files. After the command completes, reply exactly LEGACY-READY.",
      launchOptions: { model: "gpt-6-astra", runtimeMode: "approval-required" },
    }),
  );
  sessionId = created.session.id;
  evidence.sessionId = sessionId;
  const approval = await wait(
    async () =>
      (await runtimeEvents()).events.find(({ event }) => event.type === "approval_request")?.event,
    90000,
    "actual legacy command approval",
  );
  assert.ok(approval.approvalId && approval.bindingId && approval.requestId);
  await json(
    `/api/sessions/${sessionId}/approvals`,
    post({
      requestId: approval.requestId,
      approvalId: approval.approvalId,
      bindingId: approval.bindingId,
      actionId: randomUUID(),
      decision: "allow",
    }),
  );
  await wait(
    async () => (await runtimeEvents()).events.some(({ event }) => event.type === "turn_finished"),
    90000,
    "legacy native turn finished",
  );
  const beforeSession = await currentSession();
  assert.ok(beforeSession.adapterSessionId);
  evidence.nativeThreadId = beforeSession.adapterSessionId;
  await wait(
    () =>
      withDb(
        (db) =>
          db
            .query(
              "SELECT COUNT(*) AS n FROM runtime_events WHERE session_id=? AND json_extract(event_json,'$.type')='turn_finished'",
            )
            .get(sessionId).n > 0,
      ),
    15000,
    "legacy event durable",
  );
  const before = withDb((db) => ({
    events: db
      .query("SELECT seq,event_json FROM runtime_events WHERE session_id=? ORDER BY seq")
      .all(sessionId),
    approvals: db.query("SELECT * FROM session_approvals WHERE session_id=?").all(sessionId),
    usage: db.query("SELECT * FROM session_usage WHERE session_id=?").all(sessionId),
    profile: db.query("SELECT * FROM provider_instances WHERE id=?").get(instanceId),
    binding: db.query("SELECT * FROM provider_session_bindings WHERE session_id=?").get(sessionId),
  }));
  assert.equal(before.binding.provider_instance_id, instanceId);
  assert.equal(before.binding.adapter_session_id, beforeSession.adapterSessionId);
  assert.equal(before.profile.transport, "codex-app-server");
  assert.ok(
    before.approvals.some((row) => {
      const record = JSON.parse(row.record_json);
      return record.state === "resolved" && record.decision === "allow";
    }),
    "The real command permission has a durable resolved approval",
  );
  assert.ok(
    before.events.some((row) => {
      const event = JSON.parse(row.event_json);
      return event.type === "tool_call" && /QUINCE/.test(event.output ?? "");
    }),
    "The baseline captured actual command output",
  );
  assert.ok(
    before.usage.some((row) => row.total_tokens > 0),
    "Real usage is recorded before upgrade",
  );
  evidence.before = {
    runtimeEvents: before.events.length,
    approvals: before.approvals.length,
    usageRows: before.usage.length,
  };
  evidence.scenarios.push(
    "Pinned baseline daemon completes real Codex command with actual scoped approval and persists usage/history",
  );
  // Emulate replacing a stopped daemon binary after a crash, with no provider
  // left behind and no final lifecycle rewrite masking restart recovery.
  await stop(old, "SIGKILL");
  console.log("Starting current compiled daemon against the same old database and native profile.");
  const upgraded = start(binary, [], process.cwd());
  await ready(upgraded);
  const retained = await currentSession();
  assert.equal(retained.adapterSessionId, beforeSession.adapterSessionId);
  assert.equal(retained.providerInstanceId, beforeSession.providerInstanceId);
  assert.equal(retained.transport, beforeSession.transport);
  for (const [key, value] of Object.entries(beforeSession.launchOptions))
    assert.deepEqual(retained.launchOptions[key], value, `Saved launch option ${key} survives`);
  for (const key of Object.keys(retained.launchOptions).filter(
    (key) => !(key in beforeSession.launchOptions),
  )) {
    assert.equal(key, "libraryOverlay", "Only explicit empty Library isolation is added");
    assert.deepEqual(retained.launchOptions.libraryOverlay, { items: [] });
  }
  const migrated = withDb((db) => ({
    items: db
      .query(
        "SELECT item_key,first_sequence,event_json FROM conversation_items WHERE session_id=? AND item_key LIKE 'legacy:%' ORDER BY first_sequence",
      )
      .all(sessionId),
    approvals: db.query("SELECT * FROM session_approvals WHERE session_id=?").all(sessionId),
    usage: db.query("SELECT * FROM session_usage WHERE session_id=?").all(sessionId),
    profile: db.query("SELECT * FROM provider_instances WHERE id=?").get(instanceId),
    binding: db.query("SELECT * FROM provider_session_bindings WHERE session_id=?").get(sessionId),
  }));
  for (const key of ["session_id", "provider_instance_id", "adapter_session_id", "resume_cursor"])
    assert.equal(migrated.binding[key], before.binding[key], `Native binding ${key} survives`);
  for (const previous of before.events.filter((row) =>
    retainConversationEvent(JSON.parse(row.event_json)),
  )) {
    const item = migrated.items.find((row) => row.item_key === `legacy:${previous.seq}`);
    assert.ok(item, `Legacy event ${previous.seq} imported without invented identity`);
    assert.deepEqual(JSON.parse(item.event_json), JSON.parse(previous.event_json));
  }
  for (const previous of before.approvals)
    assert.deepEqual(
      migrated.approvals.find((row) => row.approval_id === previous.approval_id),
      previous,
    );
  for (const previous of before.usage)
    assert.deepEqual(
      migrated.usage.find((row) => row.id === previous.id),
      previous,
    );
  assert.deepEqual(migrated.profile, before.profile);
  let cursor,
    pages = 0;
  const seen = new Map();
  do {
    const page = await json(
      `/api/sessions/${sessionId}/conversation/history?limit=10${cursor ? `&beforeSequence=${cursor}` : ""}`,
    );
    for (const row of page.events) {
      assert.ok(!seen.has(row.sequence), "Pagination cannot repeat a row");
      seen.set(row.sequence, row.event);
    }
    pages++;
    cursor = page.hasMore ? page.beforeSequence : undefined;
    assert.ok(pages < 100, "Pagination terminates");
  } while (cursor);
  for (const previous of before.events.filter((row) =>
    retainConversationEvent(JSON.parse(row.event_json)),
  ))
    assert.deepEqual(seen.get(previous.seq), JSON.parse(previous.event_json));
  evidence.scenarios.push(
    "Policy migration retains meaningful legacy items, resolved approvals, usage rows, provider config, transport and permission choice; paginated HTTP history is readable",
  );
  const state = await wait(
    async () => {
      const value = await json(`/api/sessions/${sessionId}/conversation`);
      return (
        value.catalog?.capabilities?.structuredInput &&
        !value.recovery &&
        !value.activeTurnId &&
        value
      );
    },
    60000,
    "native recovery and catalog",
  );
  assert.equal(state.protocolVersion, 1);
  const submissionId = randomUUID();
  await json(
    `/api/sessions/${sessionId}/conversation/turns`,
    post({
      id: submissionId,
      input: {
        text: "What verification fruit did the earlier command return? Reply with that fruit only. Do not use tools or read files.",
      },
    }),
  );
  const followup = await wait(
    async () => {
      const value = await json(
        `/api/sessions/${sessionId}/conversation/submissions/${submissionId}`,
      );
      return value.submission?.state === "sent" && value.submission;
    },
    90000,
    "upgraded structured follow-up",
  );
  assert.ok(followup.providerTurnId);
  const history = await wait(
    async () => {
      const value = await json(`/api/sessions/${sessionId}/conversation/history?limit=100`);
      return (
        value.events.some(
          ({ event }) => event.type === "turn_finished" && event.turnId === followup.providerTurnId,
        ) && value
      );
    },
    90000,
    "upgraded native turn completed",
  );
  assert.ok(
    history.events.some(
      ({ event }) =>
        event.type === "message_chunk" &&
        event.role === "assistant" &&
        event.turnId === followup.providerTurnId &&
        /QUINCE/i.test(event.text),
    ),
    "Same native thread recalls pre-upgrade command output without tools",
  );
  assert.equal((await currentSession()).adapterSessionId, beforeSession.adapterSessionId);
  assert.equal(
    history.events.filter(
      ({ event }) => event.turnId === followup.providerTurnId && event.type === "tool_call",
    ).length,
    0,
  );
  evidence.followupTurnId = followup.providerTurnId;
  evidence.scenarios.push(
    "Current structured turn resumes exact old native thread and recalls prior command result without re-reading files",
  );
  await stop(upgraded);
  const restarted = start(binary, [], process.cwd());
  await ready(restarted);
  const final = await json(`/api/sessions/${sessionId}/conversation/submissions/${submissionId}`);
  assert.equal(final.submission.state, "sent");
  assert.equal(final.submission.providerTurnId, followup.providerTurnId);
  assert.equal((await currentSession()).adapterSessionId, beforeSession.adapterSessionId);
  evidence.scenarios.push(
    "Second current-daemon restart preserves migrated history, native identity and acknowledged new submission",
  );
  evidence.result = "passed";
} catch (error) {
  evidence.result = "failed";
  evidence.error = error instanceof Error ? error.message : String(error);
  if (sessionId) {
    const runtime = await runtimeEvents().catch(() => undefined);
    evidence.failureEvents = runtime?.events.map(({ sequence, event }) => ({
      sequence,
      type: event.type,
      tool: event.tool,
      requestId: event.requestId,
      approvalId: event.approvalId,
      bindingId: event.bindingId,
      approvalState: event.approval?.state,
      sessionStatus: event.status,
    }));
  }
  console.error(evidence.error);
  process.exitCode = 1;
} finally {
  for (const proc of processes) await stop(proc);
  evidence.finishedAt = new Date().toISOString();
  const output =
    process.env.AGENT_CANVAS_UPGRADE_EVIDENCE ?? "/tmp/agent-canvas-native-upgrade-evidence.json";
  await writeFile(output, JSON.stringify(evidence, null, 2));
  await rm(root, { recursive: true, force: true });
  console.log(JSON.stringify(evidence, null, 2));
  console.log(`Sanitized evidence: ${output}; owned processes and data cleaned.`);
}
function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}
function sync(args) {
  const r = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode) throw Error(`Owned command failed: ${args[0]} (${r.exitCode})`);
  return r.stdout;
}
async function run(args, cwd) {
  const r = Bun.spawn(args, { cwd, stdout: "ignore", stderr: "ignore" });
  if (await r.exited) throw Error("Frozen baseline dependency installation failed");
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
