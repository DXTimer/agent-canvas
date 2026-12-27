import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

// Actual Claude SDK, two daemon acceptance. Never uses a mock provider.
const root = await mkdtemp(join(tmpdir(), "workflow-authoring-claude-"));
const nodes = await Promise.all(
  ["control", "provider"].map(async (name) => {
    const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = socket.port;
    await socket.stop(true);
    const node = {
      id: `${name}-${randomUUID()}`,
      port,
      data: join(root, name),
      url: `http://127.0.0.1:${port}`,
    };
    await mkdir(node.data, { recursive: true, mode: 0o700 });
    return node;
  }),
);
const [control, provider] = nodes;
const uiPortSocket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const uiPort = uiPortSocket.port;
await uiPortSocket.stop(true);
console.log(`Acceptance daemons: ${control.url} ${provider.url}`);
const daemons = [];
let browser;
const json = async (url, init) => {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const body = await response.text();
  if (!response.ok)
    throw new Error(`${init?.method ?? "GET"} ${url}: ${response.status} ${body.slice(0, 700)}`);
  return body ? JSON.parse(body) : {};
};
const post = (body) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const wait = async (read, timeout = 180_000) => {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      const result = await read();
      if (result) return result;
    } catch (error) {
      last = error;
    }
    await Bun.sleep(1500);
  }
  throw last ?? new Error(`Timed out after ${timeout}ms`);
};
const start = (node) => {
  let logs = "";
  const proc = Bun.spawn([process.execPath, "packages/daemon/src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      AGENT_CANVAS_DATA_DIR: node.data,
      AGENT_CANVAS_HOST_ID: node.id,
      AGENT_CANVAS_DAEMON_PORT: String(node.port),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_ALLOWED_ROOTS: root,
      AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: `http://localhost:${uiPort},http://127.0.0.1:${uiPort}`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  for (const stream of [proc.stdout, proc.stderr])
    void (async () => {
      for await (const chunk of stream)
        logs = (logs + Buffer.from(chunk).toString("utf8")).slice(-12000);
    })();
  daemons.push({ proc, logs: () => logs });
};
try {
  nodes.forEach(start);
  await Promise.all(
    nodes.map((node) =>
      wait(async () => (await json(`${node.url}/api/identity`)).host?.id, 45_000),
    ),
  );
  const token = await json(`${provider.url}/api/pairing/token`, post({}));
  const paired = await json(
    `${control.url}/api/hosts`,
    post({
      address: provider.url,
      user: "acceptance",
      auth: { kind: "key", keyPathOrValue: "acceptance-pairing" },
      pairingToken: token.token,
      trust: {
        approvedRoots: [root],
        allowedRuntimeAdapters: ["claude-code"],
        terminalPermission: true,
        readOnly: false,
        allowedSourceSensitivities: ["public", "internal"],
      },
    }),
  );
  assert.equal(paired.host.id, provider.id);
  const created = await json(
    `${control.url}/api/workflows/authoring-proposals`,
    post({
      goal: "Create a reusable workflow with exactly one human decision step to approve, deny, or cancel a request. Use no data bindings or ports. Submit a coherent candidate graph with the workflow proposal tool immediately. Do not activate it.",
      hostId: provider.id,
      runtimeAdapter: "claude-code",
      providerInstanceId: "claude-sdk",
    }),
  );
  assert.ok(created.proposal.id);
  const id = created.proposal.id;
  assert.equal((await json(`${control.url}/api/workflows`)).workflows.length, 0);
  const launched = await json(
    `${control.url}/api/workflows/authoring-proposals/${id}/launch`,
    post({ idempotencyKey: randomUUID() }),
  );
  assert.ok(launched.operation.reservedSessionId);
  let lastState = "";
  let inspectedAttention = false;
  const result = await wait(async () => {
    const proposal = (await json(`${control.url}/api/workflows/authoring-proposals/${id}`))
      .proposal;
    if (
      proposal.executable &&
      !proposal.issues.some(
        (issue) =>
          issue.severity === "error" && issue.code !== "workflow_schema_v4_runtime_unavailable",
      )
    )
      return proposal;
    const operation = (await json(`${control.url}/api/session-launches/${launched.operation.id}`))
      .operation;
    if (operation.phase === "failed") throw new Error(`Launch failed: ${operation.error}`);
    const session = (await json(`${provider.url}/api/sessions?scope=local`)).find(
      (item) => item.id === launched.operation.reservedSessionId,
    );
    const state = `${operation.phase}/${session?.status ?? "not-created"}/proposal-${proposal.revision}`;
    if (state !== lastState) {
      console.log(state);
      lastState = state;
    }
    if (session?.status === "needs_attention" && !inspectedAttention) {
      inspectedAttention = true;
      const history = await json(
        `${provider.url}/api/sessions/${session.id}/conversation/history?limit=20`,
      );
      console.log("Claude conversation:", JSON.stringify(history.events.slice(-8)).slice(-6000));
    }
    if (session?.status === "failed") throw new Error(`Claude session failed: ${session.id}`);
    return undefined;
  });
  assert.equal(result.hostId, provider.id);
  assert.equal(result.sessionId, launched.operation.reservedSessionId);
  assert.ok(result.executable.steps.length);
  assert.equal((await json(`${control.url}/api/workflows`)).workflows.length, 0);
  const ui = Bun.spawn(
    [
      process.execPath,
      "node_modules/vite/bin/vite.js",
      "packages/control",
      "--config",
      "packages/control/vite.config.ts",
      "--host",
      "127.0.0.1",
      "--port",
      String(uiPort),
      "--strictPort",
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        AGENT_CANVAS_DAEMON_PORT: String(control.port),
        AGENT_CANVAS_CONTROL_PORT: String(uiPort),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  let uiLogs = "";
  for (const stream of [ui.stdout, ui.stderr])
    void (async () => {
      for await (const chunk of stream)
        uiLogs = (uiLogs + Buffer.from(chunk).toString("utf8")).slice(-12000);
    })();
  daemons.push({ proc: ui, logs: () => uiLogs });
  await wait(async () => (await fetch(`http://127.0.0.1:${uiPort}/`)).ok, 45_000);
  console.log("Browser workspace: Vite ready");
  browser = await chromium.launch({
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
    timeout: 20_000,
  });
  console.log("Browser workspace: Chromium ready");
  const page = await browser.newPage();
  console.log("Browser workspace: opening proposal");
  await page.goto(`http://localhost:${uiPort}/?view=workflows&proposalId=${id}`, {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });
  console.log("Browser workspace: page loaded");
  await page.getByText(`Proposal revision ${result.revision}`).waitFor({ timeout: 30_000 });
  await page.getByText(result.executable.title).first().waitFor();
  console.log("Browser workspace: proposal visible");
  await page.reload();
  await page.getByText(`Proposal revision ${result.revision}`).waitFor({ timeout: 30_000 });
  console.log("Browser workspace: reload restored proposal");
  await page.getByRole("button", { name: "Save workflow" }).click();
  await wait(
    async () =>
      (await json(`${control.url}/api/workflows/authoring-proposals/${id}`)).proposal
        .savedWorkflowId,
  );
  const saved = await json(`${control.url}/api/workflows/authoring-proposals/${id}`);
  assert.ok(saved.proposal.savedWorkflowId);
  assert.equal((await json(`${control.url}/api/workflows`)).workflows.length, 1);
  console.log(
    JSON.stringify({
      provider: "real Claude SDK",
      remoteHost: provider.id,
      sessionId: result.sessionId,
      proposalId: id,
      candidateSteps: result.executable.steps.length,
      savedWorkflowId: saved.proposal.savedWorkflowId,
      evidence: [
        "paired daemons",
        "remote SDK proposal tool",
        "unsaved graph preview",
        "browser direct resume and reload",
        "explicit UI save",
      ],
    }),
  );
} catch (error) {
  console.error(error);
  for (const daemon of daemons) console.error(daemon.logs());
  process.exitCode = 1;
} finally {
  if (browser) await Promise.race([browser.close(), Bun.sleep(5000)]);
  for (const daemon of daemons) {
    daemon.proc.kill("SIGTERM");
    await Promise.race([daemon.proc.exited, Bun.sleep(3000)]);
    if (daemon.proc.exitCode === null) daemon.proc.kill("SIGKILL");
  }
  await rm(root, { recursive: true, force: true });
}
