import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, copyFile, chmod, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { persistContext } from "../packages/daemon/src/contexts/store";
import { insertProviderInstance } from "../packages/daemon/src/sessions/store";
import { commandPath } from "../packages/daemon/src/system/commands";

// Real two-daemon / real Codex acceptance. All data, history and Git writes are temporary.
const root = await mkdtemp(join(tmpdir(), "canvas-conversation-two-daemon-"));
const binary = commandPath("codex");
if (!binary) throw new Error("Actual Codex executable required.");
const auth = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
const controller = {
  id: `conversation-controller-${randomUUID()}`,
  data: join(root, "controller-data"),
  home: join(root, "controller-home"),
  port: await freePort(),
};
const owner = {
  id: `conversation-owner-${randomUUID()}`,
  data: join(root, "owner-data"),
  home: join(root, "owner-home"),
  port: await freePort(),
};
for (const node of [controller, owner]) node.url = `http://127.0.0.1:${node.port}`;
const workspace = join(root, "workspace");
let sessionId;
let ownerDaemon, controllerDaemon;
const evidence = {
  acceptance: "actual-two-daemon-Codex-conversation",
  root,
  ports: [controller.port, owner.port],
  scenarios: [],
};
try {
  for (const path of [workspace, controller.data, controller.home, owner.data, owner.home])
    await mkdir(path, { recursive: true, mode: 0o700 });
  for (const node of [controller, owner]) {
    await copyFile(auth, join(node.home, "auth.json"));
    await chmod(join(node.home, "auth.json"), 0o600);
  }
  git(["init", "--initial-branch=main", workspace]);
  git(["-C", workspace, "config", "user.name", "Controlled Acceptance"]);
  git(["-C", workspace, "config", "user.email", "acceptance@example.test"]);
  git(["-C", workspace, "config", "commit.gpgsign", "false"]);
  await writeFile(join(workspace, "README.md"), "Controlled native conversation workspace.\n");
  git(["-C", workspace, "add", "README.md"]);
  git(["-C", workspace, "commit", "-m", "Controlled baseline"]);
  const db = new Database(join(owner.data, "agent-canvas.sqlite"));
  initializeDaemonDatabase(db);
  const at = new Date().toISOString();
  persistContext(db, {
    id: "native-context",
    hostId: owner.id,
    path: workspace,
    type: "repo_main",
    label: "Controlled native",
    repo: { root: workspace, branch: "main" },
    managedBy: "user",
    cleanupPolicy: "retain",
    createdAt: at,
    lastUsedAt: at,
  });
  insertProviderInstance(db, {
    id: "codex-native",
    hostId: owner.id,
    kind: "codex-cli",
    transport: "codex-app-server",
    enabled: true,
    label: "Native acceptance",
    config: { binaryPath: binary, homePath: owner.home },
    createdAt: at,
    updatedAt: at,
  });
  db.close();
  ownerDaemon = start(owner);
  controllerDaemon = start(controller);
  await Promise.all([ready(owner), ready(controller)]);
  const token = await json(`${owner.url}/api/pairing/token`, post());
  const paired = await json(
    `${controller.url}/api/hosts`,
    post({
      address: owner.url,
      user: "acceptance",
      auth: { kind: "key", keyPathOrValue: "unused-token-pairing" },
      pairingToken: token.token,
      trust: {
        approvedRoots: [root],
        allowedRuntimeAdapters: ["codex-cli"],
        terminalPermission: true,
        readOnly: false,
        allowedSourceSensitivities: ["public", "internal"],
      },
    }),
  );
  assert.equal(paired.host.id, owner.id);
  evidence.scenarios.push("real daemon pairing");
  const bad = await fetch(
    `${owner.url}/api/conversation/drafts/${randomUUID()}/attachments?name=bad.txt`,
    {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "x-agent-canvas-host-id": controller.id,
        "x-agent-canvas-timestamp": new Date().toISOString(),
        "x-agent-canvas-nonce": randomUUID(),
        "x-agent-canvas-signature": "invalid",
      },
      body: "must not store",
    },
  );
  assert.equal(bad.status, 401);
  evidence.scenarios.push("owner rejects forged signed upload");
  const catalog = await json(
    `${controller.url}/api/provider-instances/codex-native/conversation-catalog?contextId=native-context&hostId=${encodeURIComponent(owner.id)}`,
  );
  const model = catalog.currentModel ?? catalog.models[0]?.id;
  assert.ok(model);
  evidence.model = model;
  const draft = randomUUID();
  const upload = await json(
    `${controller.url}/api/conversation/drafts/${draft}/attachments?hostId=${encodeURIComponent(owner.id)}&name=notes.txt`,
    {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "A controlled attachment with no credentials.\n",
    },
  );
  assert.ok(upload.attachment.id);
  assert.equal(upload.attachment.path, undefined);
  evidence.scenarios.push("signed draft upload and native catalog discovery");
  const created = await json(
    `${controller.url}/api/sessions`,
    post({
      hostId: owner.id,
      contextId: "native-context",
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-native",
      title: "Actual two daemon conversation",
      mode: "real",
      prompt: "Remember the word POMELO. Reply only: remembered. Do not use tools.",
      launchOptions: { runtimeMode: "approval-required", model },
      initialDraftId: draft,
      initialInput: {
        text: "Remember the word POMELO. Reply only: remembered. Do not use tools.",
        model,
        attachments: [upload.attachment],
      },
    }),
  );
  sessionId = created.session.id;
  assert.equal(created.session.hostId, owner.id);
  await waitEvents(
    (events) =>
      events.some(
        (event) =>
          event.type === "message_chunk" &&
          event.role === "assistant" &&
          /remembered/i.test(event.text),
      ) && completed(events) >= 1,
  );
  const state = await json(conversation());
  assert.equal(state.protocolVersion, 1);
  assert.equal(state.submissions.length, 1);
  const initial = state.submissions[0];
  assert.equal(initial.state, "sent");
  assert.ok(initial.providerTurnId);
  evidence.scenarios.push(
    "signed remote create with claimed attachment and actual initial model turn",
  );
  const ownerSessions = await json(`${owner.url}/api/sessions?scope=local`);
  const nativeId = ownerSessions.find((value) => value.id === sessionId)?.adapterSessionId;
  assert.ok(nativeId);
  evidence.nativeSessionId = nativeId;
  const attachment = initial.input.attachments[0];
  const bytes = await fetch(`${controller.url}${attachment.url}`);
  assert.equal(bytes.status, 200);
  assert.equal(bytes.headers.get("content-security-policy"), "sandbox");
  assert.equal(await bytes.text(), "A controlled attachment with no credentials.\n");
  const ownerDb = new Database(join(owner.data, "agent-canvas.sqlite"), { readonly: true });
  assert.equal(
    ownerDb
      .prepare("SELECT COUNT(*) AS n FROM conversation_attachments WHERE session_id=?")
      .get(sessionId).n,
    1,
  );
  ownerDb.close();
  evidence.scenarios.push("owner-only attachment storage and signed scoped download");
  await terminalWebsocket();
  const longId = randomUUID();
  await json(
    `${conversation()}/turns`,
    post({
      id: longId,
      input: { text: "Print the integers from 1 to 1000, one per line. Do not use tools.", model },
    }),
  );
  const running = await waitEvents((events) => {
    const started = events.filter((event) => event.type === "turn_started").at(-1);
    return (
      started &&
      !events.some((event) => event.type === "turn_finished" && event.turnId === started.turnId) &&
      started.turnId !== initial.providerTurnId
    );
  });
  const turn = running.filter((event) => event.type === "turn_started").at(-1).turnId;
  const queuedId = randomUUID();
  await json(
    `${conversation()}/turns`,
    post({
      id: queuedId,
      input: { text: "This queued turn must be cancelled before dispatch.", model },
    }),
  );
  const stale = await fetch(`${conversation()}/interrupt`, post({ expectedTurnId: "stale-turn" }));
  assert.equal(stale.status, 409);
  const interrupted = await json(`${conversation()}/interrupt`, post({ expectedTurnId: turn }));
  assert.equal(interrupted.ok, true);
  assert.ok(interrupted.cancelledSubmissions.some((value) => value.id === queuedId));
  await waitEvents((events) =>
    events.some(
      (event) =>
        event.type === "turn_finished" &&
        event.turnId === turn &&
        event.stopReason === "interrupted",
    ),
  );
  evidence.scenarios.push("signed native exact-turn interrupt and queue cancellation");
  const before = await json(`${conversation()}/history`);
  const known = before.events.map(
    (value) => `${value.firstSequence}:${value.event.type}:${value.event.itemId ?? ""}`,
  );
  assert.equal(new Set(known).size, known.length);
  await stop(ownerDaemon);
  ownerDaemon = start(owner);
  await ready(owner);
  await wait(async () => {
    try {
      const resumed = await json(conversation());
      return resumed.catalog.models.length > 0;
    } catch {
      return false;
    }
  }, 45000);
  const after = await json(`${conversation()}/history`);
  assert.ok(after.lastSequence >= before.lastSequence);
  for (const previous of before.events)
    assert.ok(
      after.events.some(
        (value) =>
          value.firstSequence === previous.firstSequence &&
          value.event.type === previous.event.type,
      ),
    );
  const ownerSessionsAfter = await json(`${owner.url}/api/sessions?scope=local`);
  assert.equal(
    ownerSessionsAfter.find((value) => value.id === sessionId)?.adapterSessionId,
    nativeId,
  );
  evidence.scenarios.push("owner restart and durable identified replay/native identity");
  await stop(controllerDaemon);
  controllerDaemon = start(controller);
  await ready(controller);
  await json(`${controller.url}/api/sessions`);
  const recallId = randomUUID();
  await json(
    `${conversation()}/turns`,
    post({
      id: recallId,
      input: {
        text: "What word did I ask you to remember at the start? Reply only that word. Do not use tools.",
        model,
      },
    }),
  );
  await waitEvents((events) =>
    events.some(
      (event) =>
        event.type === "message_chunk" &&
        event.role === "assistant" &&
        event.text.includes("POMELO") &&
        !before.events.some(
          (previous) => previous.event.itemId && previous.event.itemId === event.itemId,
        ),
    ),
  );
  const finalState = await json(conversation());
  assert.equal(finalState.submissions.find((value) => value.id === queuedId)?.state, "cancelled");
  assert.equal(finalState.submissions.filter((value) => value.id === recallId).length, 1);
  evidence.scenarios.push("controller restart/reconnect and actual remembered-context follow-up");
  // Exercise the same client generation path used by the editable commit/PR forms.
  await wait(async () => !(await json(conversation())).activeTurnId);
  const { submitCodeDraft, waitForCodeDraft } =
    await import("../packages/control/src/data/client-code-draft.ts");
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = (input, init) =>
    nativeFetch(
      typeof input === "string" && input.startsWith("/") ? `${controller.url}${input}` : input,
      init,
    );
  try {
    for (const kind of ["commit", "pull-request"]) {
      const pending = {
        id: crypto.randomUUID(),
        kind,
        revision: "controlled-diff-1",
        original: { title: "", body: "" },
      };
      await submitCodeDraft(
        sessionId,
        pending,
        "diff --git a/greeting.txt b/greeting.txt\n--- a/greeting.txt\n+++ b/greeting.txt\n@@ -1 +1 @@\n-helo\n+hello\nNo tests have been run. This is supplied text only; do not edit files or use tools.",
      );
      const draft = await waitForCodeDraft(sessionId, pending);
      assert.ok(draft.title.length > 0 && typeof draft.body === "string");
      assert.ok(draft.title.length <= 250);
    }
  } finally {
    globalThis.fetch = nativeFetch;
  }
  evidence.scenarios.push(
    "actual selected-provider commit and PR draft JSON through durable correlated submissions",
  );
  // Simulate only the advertised protocol of an older paired owner, not an old provider implementation.
  const controllerDb = new Database(join(controller.data, "agent-canvas.sqlite"));
  const capabilities = controllerDb
    .prepare("SELECT capabilities_json FROM hosts WHERE id=?")
    .get(owner.id).capabilities_json;
  controllerDb.prepare("UPDATE hosts SET capabilities_json='[]' WHERE id=?").run(owner.id);
  const unsupported = await fetch(
    `${controller.url}/api/provider-instances/codex-native/conversation-catalog?contextId=native-context&hostId=${encodeURIComponent(owner.id)}`,
  );
  assert.equal(unsupported.status, 409);
  assert.match(await unsupported.text(), /does not advertise/);
  controllerDb
    .prepare("UPDATE hosts SET capabilities_json=? WHERE id=?")
    .run(capabilities, owner.id);
  controllerDb.close();
  evidence.scenarios.push("missing owning-host advertisement rejected before forwarding");
  evidence.codexVersion = Bun.spawnSync([binary, "--version"], { stdout: "pipe" })
    .stdout.toString()
    .trim();
  evidence.result = "passed";
  await writeFile(
    "/tmp/agent-canvas-conversation-two-daemon-evidence.json",
    JSON.stringify(evidence, null, 2),
  );
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  console.error("Two-daemon conversation acceptance failed:", error);
  console.error(
    "Owned daemon diagnostics:",
    ownerDaemon?.logs().slice(-5000),
    controllerDaemon?.logs().slice(-3000),
  );
  process.exitCode = 1;
} finally {
  if (sessionId && ownerDaemon?.proc.exitCode === null)
    await fetch(`${owner.url}/api/sessions/${sessionId}/stop`, post()).catch(() => {});
  await Promise.all([stop(ownerDaemon), stop(controllerDaemon)]);
  await rm(root, { recursive: true, force: true });
}
function conversation() {
  return `${controller.url}/api/sessions/${sessionId}/conversation`;
}
function completed(events) {
  return events.filter(
    (event) => event.type === "turn_finished" && event.stopReason === "completed",
  ).length;
}
async function waitEvents(predicate) {
  let latest = [];
  await wait(async () => {
    const page = await json(`${conversation()}/history`);
    latest = page.events.map((value) => value.event);
    const fatal = latest.find((event) => event.type === "error" && event.fatal);
    if (fatal) throw new Error(fatal.message);
    return predicate(latest);
  }, 90000);
  return latest;
}
async function wait(predicate, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(200);
  }
  throw new Error("Acceptance condition timed out.");
}
function post(body) {
  return {
    method: "POST",
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  };
}
async function json(url, init) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(90000) });
  const text = await response.text();
  if (!response.ok)
    throw new Error(
      `${init?.method ?? "GET"} ${new URL(url).pathname}: ${response.status} ${text.slice(0, 1200)}`,
    );
  return text ? JSON.parse(text) : {};
}
async function freePort() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port;
  await server.stop(true);
  assert.ok(![4127, 43187, 5173, 5417, 5418, 5733].includes(port));
  return port;
}
function git(args) {
  const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode) throw new Error(result.stderr.toString());
}
function start(node) {
  let output = "";
  const proc = Bun.spawn([process.execPath, "packages/daemon/src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      AGENT_CANVAS_DATA_DIR: node.data,
      AGENT_CANVAS_HOST_ID: node.id,
      AGENT_CANVAS_DAEMON_PORT: String(node.port),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_ALLOWED_ROOTS: root,
      CODEX_HOME: node.home,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  for (const stream of [proc.stdout, proc.stderr])
    void (async () => {
      for await (const chunk of stream)
        output = (output + Buffer.from(chunk).toString("utf8")).slice(-16000);
    })();
  return { proc, logs: () => output };
}
async function ready(node) {
  await wait(async () => {
    try {
      return Boolean((await json(`${node.url}/api/identity`)).host?.id);
    } catch {
      return false;
    }
  }, 45000);
}
async function stop(daemon) {
  if (!daemon || daemon.proc.exitCode !== null) return;
  daemon.proc.kill("SIGTERM");
  await Promise.race([daemon.proc.exited, Bun.sleep(3000)]);
  if (daemon.proc.exitCode === null) {
    daemon.proc.kill("SIGKILL");
    await daemon.proc.exited;
  }
}

async function terminalWebsocket() {
  const replayDirectory = join(
    owner.data,
    "runtime",
    "codex-cli",
    sessionId,
    "controlled-websocket-replay",
  );
  await mkdir(replayDirectory, { recursive: true });
  await writeFile(join(replayDirectory, "terminal.log"), "CONTROLLED-SIGNED-WS\n");
  const url = `${controller.url.replace("http:", "ws:")}/ws/hosts/${encodeURIComponent(owner.id)}/sessions/${sessionId}/terminal`;
  await new Promise((resolve, reject) => {
    const client = new WebSocket(url);
    let opened = false;
    const timer = setTimeout(() => {
      client.terminate();
      reject(new Error("Signed terminal WebSocket upstream acceptance timed out"));
    }, 12000);
    client.on("open", () => {
      opened = true;
      client.send(JSON.stringify({ type: "resize", cols: 80, rows: 24 }));
    });
    client.on("message", (data) => {
      if (String(data).includes("CONTROLLED-SIGNED-WS")) {
        client.close(1000, "Acceptance complete");
      }
    });
    client.on("close", (code) => {
      clearTimeout(timer);
      if (opened && code === 1000) {
        evidence.scenarios.push(
          "signed controller-to-owner terminal WebSocket upgrade, replay and graceful close",
        );
        resolve();
      } else reject(new Error(`Terminal WebSocket closed ${code}`));
    });
    client.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}
