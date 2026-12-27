import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

// Build the actual pre-adoption source/dependency graph in a disposable archive.
// This proves daemon protocol compatibility, not native model generation.
const revision = "e7981ac577c0732075e21da7ca3941f4a3f21198";
const root = await mkdtemp(join(tmpdir(), "canvas-legacy-daemon-"));
const checkout = join(root, "old-source");
const workspace = join(root, "workspace");
const legacy = {
  id: `legacy-${randomUUID()}`,
  data: join(root, "legacy-data"),
  port: await freePort(),
  cwd: checkout,
};
const current = {
  id: `current-${randomUUID()}`,
  data: join(root, "current-data"),
  port: await freePort(),
  cwd: process.cwd(),
};
for (const node of [legacy, current]) node.url = `http://127.0.0.1:${node.port}`;
const sessionId = randomUUID();
const evidence = { baseline: revision, runtime: `Bun ${Bun.version}`, scenarios: [] };
let oldProcess, newProcess;
try {
  for (const path of [checkout, workspace, legacy.data, current.data])
    await mkdir(path, { recursive: true, mode: 0o700 });
  const archive = Bun.spawnSync(["git", "archive", "--format=tar", revision], {
    stdout: "pipe",
    stderr: "pipe",
  });
  assert.equal(archive.exitCode, 0, "Pinned baseline must exist locally.");
  const archivePath = join(root, "old-source.tar");
  await Bun.write(archivePath, archive.stdout);
  const extracted = Bun.spawnSync(["tar", "-xf", archivePath, "-C", checkout], {
    stdout: "pipe",
    stderr: "pipe",
  });
  assert.equal(extracted.exitCode, 0, extracted.stderr.toString());
  await run(
    [process.execPath, "--no-env-file", "install", "--frozen-lockfile", "--ignore-scripts"],
    checkout,
  );
  const { initializeDaemonDatabase } = await import(
    join(checkout, "packages/daemon/src/db/schema.ts")
  );
  const { persistContext } = await import(join(checkout, "packages/daemon/src/contexts/store.ts"));
  const { insertSession, upsertProviderSessionBinding } = await import(
    join(checkout, "packages/daemon/src/sessions/store.ts")
  );
  const db = new Database(join(legacy.data, "agent-canvas.sqlite"));
  initializeDaemonDatabase(db);
  const at = new Date().toISOString();
  persistContext(db, {
    id: "old-context",
    hostId: legacy.id,
    path: workspace,
    type: "folder",
    label: "Compatibility workspace",
    managedBy: "user",
    cleanupPolicy: "retain",
    createdAt: at,
    lastUsedAt: at,
  });
  insertSession(db, {
    id: sessionId,
    hostId: legacy.id,
    placement: { ownerHostId: legacy.id, epoch: 0 },
    contextId: "old-context",
    runtimeAdapter: "codex-cli",
    status: "stopped",
    title: "Existing legacy session",
    prompt: "Compatibility fixture; no model generation claimed.",
    createdAt: at,
    updatedAt: at,
    stoppedAt: at,
  });
  upsertProviderSessionBinding(db, {
    sessionId,
    providerInstanceId: "codex-app-server",
    status: "stopped",
  });
  db.close();
  oldProcess = start(legacy);
  newProcess = start(current);
  await Promise.all([ready(legacy), ready(current)]);
  const token = await json(`${legacy.url}/api/pairing/token`, post());
  const paired = await json(
    `${current.url}/api/hosts`,
    post({
      address: legacy.url,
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
  assert.equal(paired.host.id, legacy.id);
  evidence.scenarios.push("current daemon pairs with real pinned legacy daemon");
  const sessions = await json(`${current.url}/api/sessions`);
  const retained = sessions.find((session) => session.id === sessionId);
  assert.equal(retained?.hostId, legacy.id);
  assert.equal(retained.status, "stopped");
  evidence.scenarios.push("existing legacy session remains visible through current fleet reads");
  const targets = [
    [
      `/api/provider-instances/codex-app-server/conversation-catalog?contextId=old-context&hostId=${encodeURIComponent(legacy.id)}`,
      undefined,
    ],
    [
      `/api/conversation/drafts/${randomUUID()}/attachments?hostId=${encodeURIComponent(legacy.id)}&name=refused.txt`,
      {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "must not upload to old owner",
      },
    ],
    [
      `/api/sessions/${sessionId}/conversation/turns`,
      post({ id: randomUUID(), input: { text: "must not dispatch on an old owner" } }),
    ],
  ];
  for (const [path, init] of targets) {
    const response = await fetch(`${current.url}${path}`, init);
    assert.equal(response.status, 409, `${path}: ${await response.clone().text()}`);
    assert.match(await response.text(), /does not advertise coding\.conversation\.v1/u);
  }
  evidence.scenarios.push(
    "catalog, attachment upload and structured turn refuse absent owner contract before forwarding",
  );
  const after = await json(`${legacy.url}/api/sessions?scope=local`);
  assert.equal(after.find((session) => session.id === sessionId)?.status, "stopped");
  assert.equal((await fetch(`${legacy.url}/health`)).status, 200);
  evidence.scenarios.push("refused new operations leave legacy owner and session healthy");
  evidence.result = "passed";
  await writeFile(
    "/tmp/agent-canvas-legacy-daemon-evidence.json",
    JSON.stringify(evidence, null, 2),
  );
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  console.error(error);
  console.error("Legacy daemon:", oldProcess?.logs().slice(-2500));
  console.error("Current daemon:", newProcess?.logs().slice(-2500));
  process.exitCode = 1;
} finally {
  await Promise.all([stop(oldProcess), stop(newProcess)]);
  await rm(root, { recursive: true, force: true });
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
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const text = await response.text();
  if (!response.ok)
    throw new Error(`${response.status} ${new URL(url).pathname}: ${text.slice(0, 1000)}`);
  return text ? JSON.parse(text) : {};
}
async function freePort() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port;
  await server.stop(true);
  return port;
}
async function run(argv, cwd) {
  const process = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  if (code)
    throw new Error(
      `Baseline dependency setup failed (${code}): ${stdout.slice(-1000)} ${stderr.slice(-1000)}`,
    );
}
function start(node) {
  let output = "";
  const proc = Bun.spawn([process.execPath, "--no-env-file", "packages/daemon/src/index.ts"], {
    cwd: node.cwd,
    env: {
      ...process.env,
      AGENT_CANVAS_DATA_DIR: node.data,
      AGENT_CANVAS_HOST_ID: node.id,
      AGENT_CANVAS_DAEMON_PORT: String(node.port),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_ALLOWED_ROOTS: workspace,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  for (const stream of [proc.stdout, proc.stderr])
    void (async () => {
      for await (const chunk of stream)
        output = (output + Buffer.from(chunk).toString()).slice(-12_000);
    })();
  return { proc, logs: () => output };
}
async function ready(node) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${node.url}/health`, { signal: AbortSignal.timeout(1_000) })).ok) return;
    } catch {
      /* starting */
    }
    await Bun.sleep(200);
  }
  throw new Error(`Daemon ${node.id} did not become ready.`);
}
async function stop(child) {
  if (child && child.proc.exitCode === null) {
    child.proc.kill("SIGTERM");
    await Promise.race([child.proc.exited, Bun.sleep(3_000)]);
    if (child.proc.exitCode === null) {
      child.proc.kill("SIGKILL");
      await child.proc.exited;
    }
  }
}
