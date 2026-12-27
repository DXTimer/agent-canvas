// Opt-in actual Claude SDK / compiled daemon restart and conservative queue recovery.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile, readFile, realpath, readdir } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { persistContext } from "../packages/daemon/src/contexts/store";
import { insertProviderInstance, getSession } from "../packages/daemon/src/sessions/store";

if (process.env.AGENT_CANVAS_LIVE_CLAUDE_RESTART !== "1") {
  console.log(
    "Skipped: AGENT_CANVAS_LIVE_CLAUDE_RESTART=1 uses actual Claude auth in an owned workspace.",
  );
  process.exit(0);
}
const root = await realpath(await mkdtemp(join(tmpdir(), "canvas-claude-restart-")));
const workspace = join(root, "workspace"),
  data = join(root, "data");
const configHome = resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
const projectRoot = join(configHome, "projects");
const projectsBefore = new Set(await readdir(projectRoot).catch(() => []));
const hostId = `claude-restart-${randomUUID()}`;
const compiled = resolve(
  process.env.AGENT_CANVAS_RECOVERY_DAEMON_BINARY || "dist/agent-canvas-daemon",
);
const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const port = listener.port;
await listener.stop(true);
assert.ok(![4127, 43187, 5173, 5417, 5418, 5733].includes(port));
const url = `http://127.0.0.1:${port}`;
const evidencePath = "/tmp/agent-canvas-claude-restart-evidence.json";
const evidence = {
  acceptance: "actual Claude SDK compiled-daemon restart with workspace-local hooks disabled",
  startedAt: new Date().toISOString(),
  assertions: [],
  observations: [],
};
const daemons = [],
  ownedDescendants = new Set();
let sessionId, nativeId;
function run(args) {
  const r = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
  assert.equal(r.exitCode, 0, r.stderr.toString());
  return r.stdout.toString();
}
const post = (body) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
async function json(path, init) {
  const r = await fetch(`${url}${path}`, { ...init, signal: AbortSignal.timeout(30000) });
  const b = await r.text();
  if (!r.ok) throw Error(`${path}: ${r.status} ${b.slice(0, 1000)}`);
  return b ? JSON.parse(b) : {};
}
async function wait(fn, label, ms = 90000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await Bun.sleep(200);
  }
  throw Error(`Timed out: ${label}`);
}
function rememberChildren(pid) {
  const rows = run(["ps", "-axo", "pid=,ppid="])
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const family = new Set([pid]);
  for (let i = 0; i < 10; i++)
    for (const [id, parent] of rows) if (family.has(parent)) family.add(id);
  for (const id of family) if (id !== pid) ownedDescendants.add(id);
}
function start() {
  const child = spawn(compiled, [], {
    cwd: process.cwd(),
    detached: true,
    env: {
      ...process.env,
      AGENT_CANVAS_DATA_DIR: data,
      AGENT_CANVAS_HOST_ID: hostId,
      AGENT_CANVAS_DAEMON_PORT: String(port),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_ALLOWED_ROOTS: workspace,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      logs = (logs + chunk.toString()).slice(-16000);
    });
  const daemon = { child, logs: () => logs };
  daemons.push(daemon);
  return daemon;
}
async function ready(daemon) {
  await wait(
    async () => {
      if (daemon.child.exitCode !== null) throw Error(`Owned daemon exited: ${daemon.logs()}`);
      try {
        return (await json("/api/identity")).host?.id === hostId;
      } catch {
        return false;
      }
    },
    "owned daemon readiness",
    45000,
  );
}
async function terminate(daemon, signal) {
  rememberChildren(daemon.child.pid);
  const exited = new Promise((resolve) => daemon.child.once("exit", resolve));
  daemon.child.kill(signal);
  await Promise.race([exited, Bun.sleep(5000)]);
  if (daemon.child.exitCode === null && daemon.child.signalCode === null) {
    daemon.child.kill("SIGKILL");
    await exited;
  }
}
const conversation = () => `/api/sessions/${sessionId}/conversation`;
const history = async () =>
  (await json(`${conversation()}/history?limit=500`)).events.map((row) => row.event);
function failOnNativeError(events) {
  if (!events.some((event) => event.type === "session_status" && event.status === "failed")) return;
  const error = events.findLast((event) => event.type === "error");
  throw Error(`Actual Claude session failed: ${error?.message ?? "native session failure"}`);
}
function identity() {
  const db = new Database(join(data, "agent-canvas.sqlite"), { readonly: true });
  try {
    return getSession(db, sessionId)?.adapterSessionId;
  } finally {
    db.close();
  }
}
try {
  for (const p of [workspace, data, join(workspace, ".claude")])
    await mkdir(p, { recursive: true, mode: 0o700 });
  await writeFile(
    join(workspace, ".claude", "settings.local.json"),
    JSON.stringify({ disableAllHooks: true }),
  );
  evidence.compiledSha256 = createHash("sha256")
    .update(await readFile(compiled))
    .digest("hex");
  evidence.sdkVersion = JSON.parse(
    await readFile("node_modules/@anthropic-ai/claude-agent-sdk/package.json", "utf8"),
  ).version;
  for (const args of [
    ["init", "--initial-branch=main", workspace],
    ["-C", workspace, "config", "user.name", "Claude Restart Acceptance"],
    ["-C", workspace, "config", "user.email", "acceptance@example.test"],
  ])
    run(["git", ...args]);
  await writeFile(join(workspace, "README.md"), "Disposable Claude restart workspace.\n");
  run(["git", "-C", workspace, "add", "."]);
  run([
    "git",
    "-C",
    workspace,
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "Controlled baseline",
  ]);
  const db = new Database(join(data, "agent-canvas.sqlite"));
  initializeDaemonDatabase(db);
  const at = new Date().toISOString();
  persistContext(db, {
    id: "claude-restart-context",
    hostId,
    path: workspace,
    type: "repo_main",
    label: "Claude restart",
    repo: { root: workspace, branch: "main" },
    managedBy: "user",
    cleanupPolicy: "retain",
    createdAt: at,
    lastUsedAt: at,
  });
  insertProviderInstance(db, {
    id: "claude-restart-profile",
    hostId,
    kind: "claude-code",
    transport: "claude-sdk",
    enabled: true,
    label: "Owned Claude restart",
    config: {},
    createdAt: at,
    updatedAt: at,
  });
  db.close();
  const first = start();
  await ready(first);
  const prompt =
    "Remember the marker MORNING-OTTER for this conversation. Reply exactly CLAUDE-RESTART-BASELINE. Do not use tools or edit files.";
  const created = await json(
    "/api/sessions",
    post({
      hostId,
      contextId: "claude-restart-context",
      runtimeAdapter: "claude-code",
      providerInstanceId: "claude-restart-profile",
      title: "Owned Claude restart acceptance",
      mode: "real",
      prompt,
      initialInput: { text: prompt },
      launchOptions: { runtimeMode: "full-access" },
    }),
  );
  sessionId = created.session.id;
  const completed = await wait(async () => {
    const events = await history();
    failOnNativeError(events);
    return (
      events.some((e) => e.type === "turn_finished" && !e.parentThreadId) &&
      events.some(
        (e) =>
          e.type === "message_chunk" &&
          e.role === "assistant" &&
          e.text.includes("CLAUDE-RESTART-BASELINE"),
      ) &&
      events
    );
  }, "actual initial Claude SDK result");
  console.log("Actual Claude initial turn completed; restarting owned daemon.");
  nativeId = identity();
  assert.ok(nativeId);
  evidence.reportedNativeSessionId = completed.find(
    (event) => event.type === "turn_finished" && !event.parentThreadId,
  )?.threadId;
  assert.ok(evidence.reportedNativeSessionId);
  assert.equal(
    nativeId,
    evidence.reportedNativeSessionId,
    "Persisted resume identity must match the actual native SDK session, not the Canvas session ID",
  );
  evidence.nativeSessionId = nativeId;
  evidence.sessionId = sessionId;
  const completedTurn = completed.find(
    (e) => e.type === "turn_finished" && !e.parentThreadId,
  ).turnId;
  const initialSubmission = (await json(conversation())).submissions.find(
    (s) => s.input.text === prompt,
  );
  assert.ok(initialSubmission?.providerTurnId === completedTurn);
  assert.ok(!(await json(conversation())).activeTurnId);
  evidence.assertions.push(
    "Actual Claude initial prompt completed with SDK terminal result and persisted native identity",
  );
  await terminate(first, "SIGTERM");
  let second = start();
  await ready(second);
  const restored = await history();
  assert.equal(identity(), nativeId);
  assert.equal(
    restored.filter((e) => e.type === "turn_finished" && e.turnId === completedTurn).length,
    1,
  );
  assert.ok(
    restored.some(
      (e) =>
        e.type === "message_chunk" &&
        e.role === "assistant" &&
        e.text.includes("CLAUDE-RESTART-BASELINE"),
    ),
  );
  assert.ok(!(await json(conversation())).recovery);
  assert.equal(
    (await json(`${conversation()}/submissions/${initialSubmission.id}`)).submission.providerTurnId,
    completedTurn,
  );
  evidence.assertions.push(
    "Completed session native identity, exact receipt and readable history survive owned daemon restart",
  );
  // Controlled legacy-state fixture: reproduce the historically persisted PTY
  // placeholder only after the pristine restart has independently passed.
  await terminate(second, "SIGTERM");
  const repairFixture = new Database(join(data, "agent-canvas.sqlite"));
  repairFixture
    .prepare("UPDATE sessions SET adapter_session_id = ? WHERE id = ?")
    .run(sessionId, sessionId);
  repairFixture
    .prepare(
      "UPDATE provider_session_bindings SET adapter_session_id = ?, resume_cursor = ? WHERE session_id = ?",
    )
    .run(sessionId, sessionId, sessionId);
  repairFixture.close();
  assert.equal(identity(), sessionId);
  second = start();
  await ready(second);
  assert.equal(
    identity(),
    nativeId,
    "Startup repairs the legacy placeholder from exact persisted completed SDK evidence",
  );
  const repairedBindingDb = new Database(join(data, "agent-canvas.sqlite"), { readonly: true });
  const repairedBinding = repairedBindingDb
    .prepare(
      "SELECT adapter_session_id, resume_cursor FROM provider_session_bindings WHERE session_id = ?",
    )
    .get(sessionId);
  repairedBindingDb.close();
  assert.deepEqual(repairedBinding, { adapter_session_id: nativeId, resume_cursor: nativeId });
  const repairedHistory = await history();
  assert.deepEqual(
    repairedHistory.filter(
      (event) => event.turnId === completedTurn && event.type === "message_chunk",
    ),
    restored.filter((event) => event.turnId === completedTurn && event.type === "message_chunk"),
  );
  assert.equal(
    (await json(`${conversation()}/submissions/${initialSubmission.id}`)).submission.providerTurnId,
    completedTurn,
  );
  evidence.assertions.push(
    "Controlled historical Canvas-ID placeholder in session/binding is repaired on restart without changing completed message or receipt identities",
  );

  const activeId = randomUUID(),
    activePrompt =
      "Run exactly the Bash command sleep 45. Wait for it to finish, then reply with the marker I asked you to remember. Do not edit files or start other commands.";
  await json(`${conversation()}/turns`, post({ id: activeId, input: { text: activePrompt } }));
  const active = await wait(async () => {
    const events = await history();
    failOnNativeError(events);
    const command = events.find(
      (e) =>
        e.type === "tool_call" &&
        e.status === "in_progress" &&
        /sleep\s+45/u.test(JSON.stringify(e.input)),
    );
    const state = await json(conversation());
    return (
      command &&
      state.activeTurnId &&
      command.turnId === state.activeTurnId && { events, state, command }
    );
  }, "resumed Claude exact active Bash sleep45");
  assert.equal(identity(), nativeId);
  evidence.activeTurnId = active.state.activeTurnId;
  console.log("Actual Claude resumed into active sleep45; queueing one owned follow-up.");
  assert.equal(
    active.events.some((e) => e.type === "turn_finished" && e.turnId === evidence.activeTurnId),
    false,
  );
  const queuedId = randomUUID(),
    queuedPrompt = "Reply exactly QUEUED-CLAUDE-MUST-NOT-ADVANCE. Do not use tools.";
  await json(
    `${conversation()}/turns`,
    post({ id: queuedId, input: { text: queuedPrompt }, delivery: "queue" }),
  );
  const queuedBefore = (await json(`${conversation()}/submissions/${queuedId}`)).submission;
  assert.equal(queuedBefore.state, "queued");
  assert.ok(!queuedBefore.providerTurnId);
  evidence.assertions.push(
    "Same native Claude session resumed into exact active command; follow-up durably queued before crash",
  );
  await terminate(second, "SIGKILL");
  evidence.assertions.push(
    "SIGKILL targeted only owned daemon; native history is not treated as terminal proof",
  );
  const third = start();
  await ready(third);
  const unknown = await wait(
    async () => {
      const state = await json(conversation());
      return state.recovery?.state === "unknown" && state;
    },
    "explicit Claude recovery uncertainty",
    45000,
  );
  assert.equal(unknown.activeTurnId, evidence.activeTurnId);
  assert.match(unknown.recovery.message, /queued|paused|not.*resent/i);
  for (let i = 0; i < 6; i++) {
    const state = await json(conversation()),
      queuedAfter = (await json(`${conversation()}/submissions/${queuedId}`)).submission,
      events = await history();
    assert.equal(state.recovery?.state, "unknown");
    assert.equal(state.activeTurnId, evidence.activeTurnId);
    assert.deepEqual(queuedAfter, queuedBefore);
    assert.ok(
      !events.some(
        (e) =>
          e.type === "message_chunk" &&
          e.role === "user" &&
          (e.submissionId === queuedId || e.text === queuedPrompt),
      ),
    );
    assert.ok(
      !events.some((e) => e.type === "turn_finished" && e.turnId === evidence.activeTurnId),
    );
    evidence.observations.push({
      at: new Date().toISOString(),
      recovery: state.recovery.state,
      queued: queuedAfter.state,
      providerTurnId: queuedAfter.providerTurnId ?? null,
    });
    await Bun.sleep(2000);
  }
  assert.equal(identity(), nativeId);
  const nativeHistory = JSON.parse(
    run([
      compiled,
      "__claude-history",
      "getSessionMessages",
      nativeId,
      Buffer.from(JSON.stringify({ dir: workspace, includeSystemMessages: true })).toString(
        "base64",
      ),
    ]),
  );
  const nativeUsers = nativeHistory.filter((message) => message.type === "user");
  assert.ok(
    nativeUsers.some((message) => JSON.stringify(message).includes(activePrompt)),
    "Native history contains the actually admitted active prompt",
  );
  assert.ok(
    !nativeUsers.some((message) => JSON.stringify(message).includes(queuedPrompt)),
    "Native history does not contain the queued follow-up",
  );
  evidence.nativeUserMessages = nativeUsers.length;
  evidence.recovery = unknown.recovery;
  evidence.assertions.push(
    "Repeated read-only reconciliation leaves exact active turn unknown and queued receipt unchanged; no queued user admission or fabricated completion",
  );
  // This is the explicit session lifecycle action, not exact-turn interrupt.
  await json(`/api/sessions/${sessionId}/stop`, post({}));
  await wait(
    async () => {
      const state = await json(conversation());
      const receipt = (await json(`${conversation()}/submissions/${queuedId}`)).submission;
      return !state.recovery && !state.activeTurnId && receipt.state === "cancelled";
    },
    "full Stop ends uncertain recovery and preserves unsent queue",
    30000,
  );
  const cancelled = (await json(`${conversation()}/submissions/${queuedId}`)).submission;
  assert.equal(cancelled.id, queuedBefore.id);
  assert.deepEqual(cancelled.input, queuedBefore.input);
  assert.ok(!cancelled.providerTurnId);
  assert.equal(identity(), nativeId);
  evidence.assertions.push(
    "Explicit full session Stop clears recovery and keeps the queued input as a cancelled receipt available for Return to draft",
  );
  await json(`/api/sessions/${sessionId}/resume`, post({}));
  assert.equal(identity(), nativeId);
  const resumedState = await json(conversation());
  assert.ok(!resumedState.recovery);
  assert.ok(!resumedState.activeTurnId);
  assert.deepEqual((await json(`${conversation()}/submissions/${queuedId}`)).submission, cancelled);
  const recoveryPromptId = randomUUID();
  await json(
    `${conversation()}/turns`,
    post({
      id: recoveryPromptId,
      input: {
        text: "Reply with only the marker I asked you to remember earlier. Do not use tools.",
      },
    }),
  );
  await wait(async () => {
    const events = await history();
    failOnNativeError(events);
    const receipt = (await json(`${conversation()}/submissions/${recoveryPromptId}`)).submission;
    return (
      receipt.providerTurnId &&
      events.some(
        (event) => event.type === "turn_finished" && event.turnId === receipt.providerTurnId,
      ) &&
      events.some(
        (event) =>
          event.type === "message_chunk" &&
          event.role === "assistant" &&
          event.turnId === receipt.providerTurnId &&
          event.text.includes("MORNING-OTTER"),
      )
    );
  }, "explicit Resume preserves native memory and accepts only the new prompt");
  assert.equal(identity(), nativeId);
  assert.deepEqual((await json(`${conversation()}/submissions/${queuedId}`)).submission, cancelled);
  assert.ok(
    !(await history()).some(
      (event) =>
        event.type === "message_chunk" &&
        event.role === "user" &&
        (event.submissionId === queuedId || event.text === queuedPrompt),
    ),
  );
  evidence.assertions.push(
    "Explicit Resume uses the same native session and recalls the original marker in a new requested turn; cancelled queued prompt is never admitted",
  );
  console.log(JSON.stringify(evidence));
} catch (error) {
  evidence.error = String(error);
  evidence.logs = daemons.map((d) => d.logs());
  if (sessionId)
    try {
      evidence.state = await json(conversation());
      const allEvents = await history();
      evidence.nativeThreadIds = [
        ...new Set(
          allEvents
            .filter((event) => !event.parentThreadId && event.threadId)
            .map((event) => event.threadId),
        ),
      ];
      evidence.events = allEvents.slice(-12);
    } catch {
      /* owned daemon unavailable */
    }
  throw error;
} finally {
  for (const daemon of daemons) {
    if (daemon.child.exitCode === null && daemon.child.signalCode === null)
      await terminate(daemon, "SIGTERM");
    try {
      process.kill(-daemon.child.pid, "SIGKILL");
    } catch {
      /* only owned detached group */
    }
  }
  for (const pid of ownedDescendants)
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* only captured owned descendants */
    }
  const candidates = await readdir(projectRoot).catch(() => []);
  for (const directory of candidates) {
    if (projectsBefore.has(directory)) continue;
    const expected = workspace.replace(/[^a-zA-Z0-9]/g, "-");
    if (directory !== expected) continue;
    const path = join(projectRoot, directory);
    if ((await realpath(path)) !== path) continue;
    const files = await readdir(path);
    const transcript = files.find((name) => name === `${nativeId}.jsonl`);
    if (!transcript) continue;
    const rows = (await readFile(join(path, transcript), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return {};
        }
      });
    if (
      !rows.some((row) => row.cwd === workspace) ||
      rows.some((row) => row.cwd && row.cwd !== workspace)
    )
      continue;
    if (evidence.error) {
      evidence.retainedOwnedTranscript = join(path, transcript);
      evidence.retainedWorkspaceIdentity = workspace;
    } else {
      await rm(path, { recursive: true, force: true });
      evidence.cleanedNativeProject = true;
    }
  }
  await rm(root, { recursive: true, force: true });
  evidence.finishedAt = new Date().toISOString();
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2));
  console.log(`Evidence: ${evidencePath}`);
}
