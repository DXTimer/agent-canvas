import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, copyFile, chmod, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { persistContext } from "../packages/daemon/src/contexts/store";
import { insertProviderInstance } from "../packages/daemon/src/sessions/store";
import { commandPath } from "../packages/daemon/src/system/commands";

import { JsonRpcStdioClient } from "../packages/daemon/src/sessions/provider-runtime/codex-app-server/json-rpc-stdio-client";

if (process.env.AGENT_CANVAS_LIVE_HTTP_DELIVERY_UNCERTAINTY !== "1")
  throw new Error(
    "Set AGENT_CANVAS_LIVE_HTTP_DELIVERY_UNCERTAINTY=1 for this opt-in actual-provider acceptance.",
  );

// Actual native Codex, isolated daemon and Git workspace. No mock provider is used.
const root = await mkdtemp(join(tmpdir(), "canvas-http-delivery-"));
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
const tracePath = join(root, "native-proof.ndjson");
const proxyPath = join(root, "native-fault.mjs");
const markerPath = join(root, "fault-used");
async function proof() {
  try {
    return (await readFile(tracePath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}
let sessionId;
let accepted = false;
const evidence = {
  acceptance: "actual-Codex-compiled-HTTP-delivery-uncertainty",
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
    if (daemon.child.exitCode !== null)
      throw new Error(`Owned daemon exited with code ${daemon.child.exitCode}`);
    try {
      return !!(await json("/api/identity")).host?.id;
    } catch {
      return false;
    }
  }, 45_000);
}
const conversation = () => `/api/sessions/${sessionId}/conversation`;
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
    config: { command: proxyPath, homePath: home, approvalPolicy: "never", sandbox: "read-only" },
    createdAt: at,
    updatedAt: at,
  });
  db.close();
  const node = commandPath("node");
  assert.ok(node);
  // Native proxy only delays/discards actual frames. It creates no reply or lifecycle ID.
  await writeFile(
    proxyPath,
    `#!${node}
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const native = spawn(${JSON.stringify(binary)}, process.argv.slice(2), { cwd: process.cwd(), env: process.env, stdio: ['pipe','pipe','pipe'] });
const trace = (record) => appendFileSync(${JSON.stringify(tracePath)}, JSON.stringify(record)+'\\n', { mode: 0o600 });
let armed = !existsSync(${JSON.stringify(markerPath)}), holding = false, requestId, threadId, incoming = '', outgoing = '';
trace({ type: 'process', pid: native.pid, codexHome: process.env.CODEX_HOME, sqliteHome: process.env.CODEX_SQLITE_HOME });
process.stdin.on('data', (chunk) => {
 outgoing += chunk.toString();
 let end;
 while ((end=outgoing.indexOf('\\n'))>=0) {
  const frame=JSON.parse(outgoing.slice(0,end)); outgoing=outgoing.slice(end+1);
  if(frame.method==='turn/start') {
   trace({type:'turn-start',threadId:frame.params.threadId});
   if(armed) {armed=false;holding=true;requestId=frame.id;threadId=frame.params.threadId;writeFileSync(${JSON.stringify(markerPath)},'used',{mode:0o600});}
  }
 }
 native.stdin.write(chunk);
});
native.stdout.setEncoding('utf8');
native.stdout.on('data',(chunk)=>{
 incoming+=chunk;let end;
 while((end=incoming.indexOf('\\n'))>=0){
  const line=incoming.slice(0,end);incoming=incoming.slice(end+1);const frame=JSON.parse(line);
  if(holding && frame.id===requestId && frame.result?.turn?.id){trace({type:'accepted',threadId,turnId:frame.result.turn.id});continue;}
  if(holding && frame.method){if(frame.method==='turn/completed')trace({type:'completed',turnId:frame.params?.turn?.id,status:frame.params?.turn?.status});continue;}
  process.stdout.write(line+'\\n');
 }
});
native.stderr.resume();
native.stdin.on('error',()=>{});
process.stdin.on('end',()=>{native.stdin.end();});
native.on('exit',code=>process.exit(code??0));
process.on('SIGTERM',()=>native.kill('SIGTERM'));
`,
    { mode: 0o700 },
  );
  const first = start();
  await ready(first);
  const queuedId = randomUUID();
  const prompt = "Reply exactly HTTP DELIVERY PROOF. Do not use tools.";
  const created = await json(
    "/api/sessions",
    post({
      hostId,
      contextId: "recovery-context",
      runtimeAdapter: "codex-cli",
      providerInstanceId: "recovery-codex",
      title: "Disposable uncertain HTTP delivery",
      mode: "real",
      prompt,
      initialInput: { text: prompt },
    }),
  );
  sessionId = created.session.id;
  const firstId = `initial:${sessionId}`;
  const admitted = await wait(async () =>
    (await proof()).find((entry) => entry.type === "accepted"),
  );
  const initial = await json(`${conversation()}/submissions/${firstId}`);
  assert.equal(initial.submission.state, "dispatching");
  assert.equal(initial.submission.providerTurnId, undefined);
  await json(
    `${conversation()}/turns`,
    post({ id: queuedId, input: { text: "Reply exactly HTTP QUEUED PROOF. Do not use tools." } }),
  );
  assert.equal(
    (await json(`${conversation()}/submissions/${queuedId}`)).submission.state,
    "queued",
  );
  await wait(async () =>
    (await proof()).find((entry) => entry.type === "completed" && entry.turnId === admitted.turnId),
  );
  assert.equal((await proof()).filter((entry) => entry.type === "turn-start").length, 1);
  assert.equal(
    (await json(`${conversation()}/submissions/${firstId}`)).submission.state,
    "dispatching",
  );
  evidence.nativeProcessHomes = (await proof())
    .filter((entry) => entry.type === "process")
    .map(({ codexHome, sqliteHome }) => ({ codexHome, sqliteHome }));
  evidence.nativeThreadId = admitted.threadId;
  evidence.nativeTurnId = admitted.turnId;
  evidence.assertions.push(
    "actual native turn accepted and completed behind held acknowledgement",
    "HTTP submission still dispatching without native identity; follow-up durably queued",
  );
  await Bun.sleep(1_000); // Allow native transcript persistence; the acknowledgement is still held.
  const exited = new Promise((resolve) => first.child.once("exit", resolve));
  first.child.kill("SIGKILL");
  await exited;
  // Terminate only the detached process group created by this runner. This
  // permanently loses the held reply and prevents an orphan from retaining it.
  try {
    process.kill(-first.child.pid, "SIGKILL");
  } catch {
    /* only this runner-owned group, already exited */
  }
  const restarted = start();
  await ready(restarted);
  await wait(
    async () =>
      (await json(`${conversation()}/submissions/${firstId}`)).submission.state ===
      "delivery_unknown",
  );
  const recovered = await json(conversation());
  assert.equal(
    recovered.submissions.find((entry) => entry.id === firstId).state,
    "delivery_unknown",
  );
  assert.equal(
    (await json(`${conversation()}/submissions/${firstId}`)).submission.providerTurnId,
    undefined,
  );
  await json(
    `${conversation()}/turns`,
    post({ id: queuedId, input: { text: "Reply exactly HTTP QUEUED PROOF. Do not use tools." } }),
  );
  const refused = await fetch(`${url}${conversation()}/submissions/${firstId}/send`, {
    ...post({}),
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /uncertain/i);
  await json(`${conversation()}/submissions/${queuedId}/send`, post({}));
  await Bun.sleep(500);
  assert.equal(
    (await json(`${conversation()}/submissions/${queuedId}`)).submission.state,
    "queued",
  );
  assert.equal((await proof()).filter((entry) => entry.type === "turn-start").length, 1);
  // A separate real read-only app-server confirms native history, independently
  // of Canvas projection and the proxy's outbound request counter.
  const reader = spawn(binary, ["app-server", "--listen", "stdio://"], {
    cwd: workspace,
    env: { ...process.env, CODEX_HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  reader.stderr.resume();
  const rpc = new JsonRpcStdioClient({
    stdin: reader.stdin,
    stdout: reader.stdout,
    onExit: (handler) => reader.on("exit", handler),
  });
  let nativeIds = [];
  try {
    await rpc.request(
      "initialize",
      {
        clientInfo: { name: "canvas_delivery_acceptance", version: "1" },
        capabilities: { experimentalApi: true },
      },
      { timeoutMs: 10_000 },
    );
    rpc.notify("initialized");
    const result = await rpc.request(
      "thread/read",
      { threadId: admitted.threadId, includeTurns: true },
      { timeoutMs: 10_000 },
    );
    nativeIds = (result.thread?.turns ?? []).map((turn) => turn.id);
    evidence.nativeRead = {
      historyMode: result.thread?.historyMode,
      turnCount: nativeIds.length,
      threadKeys: Object.keys(result.thread ?? {}),
    };
    if (result.thread?.historyMode === "paginated" || nativeIds.length === 0) {
      nativeIds = [];
      let cursor;
      do {
        const page = await rpc.request(
          "thread/turns/list",
          { threadId: admitted.threadId, sortDirection: "asc", limit: 100, cursor },
          { timeoutMs: 10_000 },
        );
        evidence.nativePage = { keys: Object.keys(page), count: page.data?.length };
        nativeIds.push(...page.data.map((turn) => turn.id));
        cursor = page.nextCursor;
      } while (cursor);
    }
  } finally {
    rpc.dispose();
    reader.kill("SIGTERM");
    await new Promise((resolve) => reader.once("exit", resolve));
  }
  assert.deepEqual(nativeIds, [admitted.turnId]);
  assert.equal(
    (await json(`${conversation()}/submissions/${firstId}`)).submission.state,
    "delivery_unknown",
  );
  assert.equal(
    (await json(`${conversation()}/submissions/${queuedId}`)).submission.state,
    "queued",
  );
  evidence.nativeTurnCount = nativeIds.length;
  evidence.assertions.push(
    "owned compiled daemon SIGKILL and same-data restart",
    "dispatching recovered as delivery_unknown, without guessed native identity",
    "queued idempotent retry did not resend and uncertain initial resend returned HTTP409",
    "explicit queued send remained fenced",
    "real native thread/read confirmed exactly one original turn",
  );
  accepted = true;
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  console.error(JSON.stringify({ error: String(error), sessionId, evidence }, null, 2));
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
  if (accepted || process.env.AGENT_CANVAS_KEEP_HTTP_DELIVERY_DIAGNOSTICS !== "1")
    await rm(root, { recursive: true, force: true });
}
