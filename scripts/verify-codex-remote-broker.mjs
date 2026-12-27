// Real Codex subscription acceptance over SSH. The worker receives access
// tokens on stdin only; the refresh credential remains in the local Codex home.
// Set AGENT_CANVAS_LIVE_CODEX_REMOTE_BROKER=1 and AGENT_CANVAS_CODEX_BROKER_SSH.
// Optional: AGENT_CANVAS_CODEX_BROKER_SECOND_HOME for a distinct account test.
// Prerequisites: local managed Codex login; remote ~/.local/bin/codex and python3.
// Herald also requires AGENT_CANVAS_CODEX_BROKER_CONTAINER_IMAGE=ubuntu:24.04,
// a previously pulled image and Docker access. Docker supplies outer isolation;
// danger-full-access applies only to Codex inside that nonprivileged container.
// This trial serializes its own refreshes, not other clients using the same login.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { JsonRpcStdioClient } from "../packages/daemon/src/sessions/provider-runtime/codex-app-server/json-rpc-stdio-client.ts";
import { commandPath } from "../packages/daemon/src/system/commands.ts";

if (process.env.AGENT_CANVAS_LIVE_CODEX_REMOTE_BROKER !== "1") {
  console.log("Skipped: opt in to actual remote Codex subscription requests.");
  process.exit(0);
}
const target = process.env.AGENT_CANVAS_CODEX_BROKER_SSH;
assert.ok(target && /^[\w.@:-]+$/.test(target), "Provide a plain SSH user@host target.");
const firstHome = resolve(process.env.CODEX_HOME ?? join(homedir(), ".codex"));
const secondHome = process.env.AGENT_CANVAS_CODEX_BROKER_SECOND_HOME;
const evidenceDirectory = resolve(
  process.env.AGENT_CANVAS_CODEX_BROKER_EVIDENCE ?? ".tmp/codex-remote-broker",
);
const trialId = randomUUID();
const containerImage = process.env.AGENT_CANVAS_CODEX_BROKER_CONTAINER_IMAGE;
assert.ok(
  !containerImage || /^[\w./:@-]+$/.test(containerImage),
  "Provide a plain container image name.",
);
const sandbox = containerImage ? "danger-full-access" : "read-only";
const remoteRelative = `.agent-canvas/codex-broker-trials/${trialId}`;
const sshArgs = [
  "-T",
  "-o",
  "BatchMode=yes",
  "-o",
  "ControlPath=none",
  "-o",
  "ConnectTimeout=10",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=2",
  target,
];
const processes = new Set();
const secrets = new Set();
let currentHome = firstHome;
let refreshOwner;
let worker;
let remote;
const evidence = {
  provider: "OpenAI Codex with ChatGPT subscription (chatgptAuthTokens)",
  target,
  trialId,
  startedAt: new Date().toISOString(),
  scenarios: [],
  refreshRequests: 0,
  refreshOperations: 0,
  sandbox,
  isolation: containerImage
    ? "nonprivileged Docker container"
    : "Codex read-only bubblewrap sandbox",
  containerImage,
  distinctAccountRotation: "not attempted: no second account supplied",
};

function quote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
function safe(error) {
  let value = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) if (secret) value = value.replaceAll(secret, "[REDACTED]");
  return value
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[REDACTED]")
    .slice(0, 1500);
}
function announce(message) {
  console.log(message);
}
async function ssh(command) {
  const child = spawn("ssh", [...sshArgs, command], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "",
    stderr = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  const timer = setTimeout(() => child.kill("SIGTERM"), 30000);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    if (code !== 0) throw new Error(`Remote command failed (${code}): ${safe(stderr)}`);
    return output;
  } finally {
    clearTimeout(timer);
  }
}
function connection(child) {
  processes.add(child);
  const rpc = new JsonRpcStdioClient({
    stdin: child.stdin,
    stdout: child.stdout,
    onExit: (handler) => child.once("exit", handler),
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + safe(String(chunk))).slice(-2500);
  });
  child.on("error", (error) => rpc.dispose(error));
  child.on("exit", () => processes.delete(child));
  const notifications = [];
  rpc.onNotification((method, params) => notifications.push({ method, params }));
  rpc.onServerRequest((method, id) =>
    rpc.respondError(id, { code: -32601, message: `Unsupported request: ${method}` }),
  );
  return { child, rpc, notifications, diagnostic: () => stderr };
}
async function initialize(value) {
  const result = await value.rpc.request(
    "initialize",
    {
      clientInfo: { name: "agent-canvas-broker-trial", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    },
    { timeoutMs: 20000 },
  );
  value.rpc.notify("initialized");
  return result;
}
async function loadAuth(home) {
  const auth = JSON.parse(await readFile(join(home, "auth.json"), "utf8"));
  const token = auth.tokens?.access_token;
  assert.ok(
    auth.auth_mode === "chatgpt" && token,
    "The selected local home must contain a managed ChatGPT login.",
  );
  secrets.add(token);
  secrets.add(auth.tokens.refresh_token);
  secrets.add(auth.tokens.id_token);
  const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
  const claims = payload["https://api.openai.com/auth"] ?? {};
  const accountId = auth.tokens.account_id ?? claims.chatgpt_account_id;
  assert.ok(
    accountId && payload.exp,
    "The selected login must have an account ID and token expiry.",
  );
  return {
    accessToken: token,
    chatgptAccountId: accountId,
    chatgptPlanType: claims.chatgpt_plan_type,
    expiresAt: payload.exp * 1000,
  };
}
async function tokenFor(home, force = false) {
  // Serialize refreshes within this trial. The worker never receives a refresh token.
  const refresh = async () => {
    let auth = await loadAuth(home);
    if (force || auth.expiresAt <= Date.now() + 120000) {
      const binary = commandPath("codex");
      assert.ok(binary, "A local Codex executable is required to own managed refreshes.");
      const env = { ...process.env, CODEX_HOME: home };
      for (const key of [
        "OPENAI_API_KEY",
        "CODEX_API_KEY",
        "CODEX_ACCESS_TOKEN",
        "OPENAI_IDENTITY_TOKEN_FILE",
        "OPENAI_IDENTITY_PROVIDER_ID",
        "OPENAI_IDENTITY_FEDERATION_RULE_ID",
      ])
        delete env[key];
      const local = connection(
        spawn(binary, ["app-server", "--listen", "stdio://"], {
          env,
          stdio: ["pipe", "pipe", "pipe"],
        }),
      );
      try {
        await initialize(local);
        await local.rpc.request("account/read", { refreshToken: true }, { timeoutMs: 20000 });
        evidence.refreshOperations++;
        auth = await loadAuth(home);
      } finally {
        await stop(local);
      }
    }
    assert.ok(auth.expiresAt > Date.now() + 30000, "No usable access token remains.");
    return auth;
  };
  const pending = (refreshOwner ?? Promise.resolve()).then(refresh);
  refreshOwner = pending.catch(() => undefined);
  return pending;
}
async function startWorker() {
  const workerName = `canvas-codex-broker-${trialId}`;
  const mounts = [
    `type=bind,src=${remote.package},dst=/opt/codex,readonly`,
    `type=bind,src=${remote.home},dst=/codex-home`,
    `type=bind,src=${remote.workspace},dst=/workspace`,
    "type=bind,src=/etc/ssl/certs,dst=/etc/ssl/certs,readonly",
  ];
  const docker = [
    "docker",
    "run",
    "--rm",
    "--pull=never",
    "-i",
    "--name",
    workerName,
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--memory=512m",
    "--cpus=1",
    "--pids-limit=128",
    "--user",
    `${remote.uid}:${remote.gid}`,
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=128m",
    ...mounts.flatMap((value) => ["--mount", value]),
    "--env",
    "HOME=/workspace",
    "--env",
    "CODEX_HOME=/codex-home",
    "--workdir",
    "/workspace",
    "--entrypoint",
    "/opt/codex/bin/codex",
    containerImage ?? "unused",
    "app-server",
    "--listen",
    "stdio://",
    "-c",
    'cli_auth_credentials_store="ephemeral"',
  ]
    .map(quote)
    .join(" ");
  const command = containerImage
    ? `exec ${docker}`
    : `umask 077; unset OPENAI_API_KEY CODEX_API_KEY CODEX_ACCESS_TOKEN OPENAI_IDENTITY_TOKEN_FILE OPENAI_IDENTITY_PROVIDER_ID OPENAI_IDENTITY_FEDERATION_RULE_ID; export CODEX_HOME=${quote(remote.home)}; exec "$HOME/.local/bin/codex" app-server --listen stdio:// -c 'cli_auth_credentials_store="ephemeral"'`;
  const value = connection(
    spawn("ssh", [...sshArgs, command], { stdio: ["pipe", "pipe", "pipe"] }),
  );
  value.rpc.onServerRequest((method, id, params) => {
    if (method !== "account/chatgptAuthTokens/refresh") {
      value.rpc.respondError(id, {
        code: -32601,
        message: "Tools requiring approval are disabled in this trial.",
      });
      return;
    }
    evidence.refreshRequests++;
    const assignedHome = currentHome;
    void (async () => {
      const prior = await loadAuth(assignedHome);
      assert.ok(
        !params.previousAccountId || params.previousAccountId === prior.chatgptAccountId,
        "Refresh cannot silently switch accounts.",
      );
      const token = await tokenFor(assignedHome, true);
      await value.rpc.respond(id, {
        accessToken: token.accessToken,
        chatgptAccountId: token.chatgptAccountId,
        chatgptPlanType: token.chatgptPlanType,
      });
    })().catch((error) => value.rpc.respondError(id, { code: -32000, message: safe(error) }));
  });
  const initialized = await initialize(value);
  evidence.remoteAppServer = initialized;
  await login(value);
  return value;
}
async function login(value) {
  const token = await tokenFor(currentHome);
  await value.rpc.request(
    "account/login/start",
    {
      type: "chatgptAuthTokens",
      accessToken: token.accessToken,
      chatgptAccountId: token.chatgptAccountId,
      chatgptPlanType: token.chatgptPlanType,
    },
    { timeoutMs: 20000 },
  );
  const account = await value.rpc.request("account/read", { refreshToken: false });
  assert.equal(account.account?.type, "chatgpt");
  evidence.accountFingerprint = createHash("sha256")
    .update(token.chatgptAccountId)
    .digest("hex")
    .slice(0, 16);
  evidence.plan = account.account.planType;
}
async function turn(value, threadId, text) {
  const from = value.notifications.length;
  const started = await value.rpc.request(
    "turn/start",
    { threadId, input: [{ type: "text", text, text_elements: [] }], effort: "low" },
    { timeoutMs: 20000 },
  );
  const turnId = started.turn.id;
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const events = value.notifications.slice(from);
    const completed = events.find(
      (event) => event.method === "turn/completed" && event.params.turn?.id === turnId,
    );
    if (completed) {
      assert.equal(
        completed.params.turn.status,
        "completed",
        `Turn failed: ${safe(completed.params.turn.error?.message ?? value.diagnostic())}`,
      );
      const items = events
        .filter((event) => event.method === "item/completed")
        .map((event) => event.params.item);
      const text = items
        .filter((item) => item.type === "agentMessage")
        .map((item) => item.text)
        .join("\n");
      return { turnId, text, items };
    }
    if (value.child.exitCode !== null) throw new Error(`Worker exited: ${value.diagnostic()}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await value.rpc.request("turn/interrupt", { threadId, turnId }).catch(() => undefined);
  throw new Error("Remote turn timed out; no automatic retry was attempted.");
}
async function stop(value) {
  value.rpc.dispose();
  if (value.child.exitCode !== null) return;
  const closed = new Promise((resolve) => value.child.once("close", resolve));
  value.child.stdin.end();
  const timer = setTimeout(() => value.child.kill("SIGTERM"), 3000);
  try {
    await closed;
  } finally {
    clearTimeout(timer);
  }
}

try {
  await mkdir(evidenceDirectory, { recursive: true, mode: 0o700 });
  const prepare = `import json,os,pathlib,platform,subprocess
root=pathlib.Path.home()/${JSON.stringify(remoteRelative)}
home=root/'codex'
workspace=root/'workspace'
for p in [root,home,workspace]: p.mkdir(parents=True,exist_ok=True,mode=0o700)
print(json.dumps({'home':str(home),'workspace':str(workspace),'uid':os.getuid(),'gid':os.getgid(),'package':str((pathlib.Path.home()/'.local/bin/codex').resolve().parent.parent),'platform':platform.platform(),'codexVersion':subprocess.check_output([str(pathlib.Path.home()/'.local/bin/codex'),'--version'],text=True).strip()}))`;
  remote = JSON.parse(await ssh(`python3 -c ${quote(prepare)}`));
  evidence.remote = remote;
  const cwd = containerImage ? "/workspace" : remote.workspace;
  announce(`Starting remote Codex ${remote.codexVersion}; refresh credentials stay local.`);
  worker = await startWorker();
  const limits = await worker.rpc.request("account/rateLimits/read", {}, { timeoutMs: 20000 });
  evidence.rateLimits = Object.entries(
    limits.rateLimitsByLimitId ?? { default: limits.rateLimits },
  ).map(([id, bucket]) => ({
    id,
    planType: bucket.planType,
    primary: bucket.primary,
    secondary: bucket.secondary,
    rateLimitReachedType: bucket.rateLimitReachedType,
  }));
  evidence.scenarios.push(
    "Real remote account and usage-window readings with external access-token authentication",
  );
  const models = await worker.rpc.request("model/list", { includeHidden: false });
  const model =
    process.env.AGENT_CANVAS_CODEX_BROKER_MODEL ??
    models.data.find((value) => value.isDefault)?.model;
  assert.ok(model, "No default model was returned by the actual remote app-server.");
  evidence.model = model;
  const started = await worker.rpc.request("thread/start", {
    cwd,
    model,
    sandbox,
    approvalPolicy: "never",
    developerInstructions:
      "This is a minimal authentication acceptance run. Use a shell tool only when explicitly requested; do not use web, MCP, plugins, or child agents.",
  });
  const threadId = started.thread.id;
  evidence.nativeThreadId = threadId;
  const phrase = `CANVAS-BROKER-${randomUUID()}`;
  announce(`Running a real inference and remote shell turn with ${model}.`);
  const initial = await turn(
    worker,
    threadId,
    `Remember ${phrase} for later in this conversation. Run uname -sm once in the shell, then reply with its output and READY. Do not write files.`,
  );
  const commands = initial.items.filter((item) => item.type === "commandExecution");
  evidence.initialTurnId = initial.turnId;
  evidence.initialReply = initial.text;
  evidence.initialItems = initial.items.map((item) => ({
    type: item.type,
    command: item.command,
    exitCode: item.exitCode,
    aggregatedOutput: item.aggregatedOutput,
    status: item.status,
  }));
  assert.ok(
    commands.some(
      (item) => item.exitCode === 0 && item.aggregatedOutput?.includes("Linux aarch64"),
    ),
    "The actual Codex shell must execute on the Linux ARM64 host.",
  );
  evidence.shellOutput = commands.map((item) => item.aggregatedOutput).join("\n");
  evidence.scenarios.push("Actual model inference and Codex shell execution on the Herald host");
  await stop(worker);
  worker = undefined;
  if (secondHome) {
    const first = await loadAuth(firstHome);
    const second = await loadAuth(resolve(secondHome));
    assert.notEqual(
      first.chatgptAccountId,
      second.chatgptAccountId,
      "Account rotation requires two distinct accounts.",
    );
    currentHome = resolve(secondHome);
    evidence.distinctAccountRotation = "attempted";
  }
  announce(
    secondHome
      ? "Resuming the same remote thread with a distinct account."
      : "Restarting the remote worker and reinjecting its access token.",
  );
  worker = await startWorker();
  const resumed = await worker.rpc.request("thread/resume", {
    threadId,
    cwd,
    model,
    sandbox,
    approvalPolicy: "never",
  });
  assert.equal(resumed.thread.id, threadId);
  const recall = await turn(
    worker,
    threadId,
    "Reply only with the verification phrase I gave you earlier in this conversation. Do not use tools or read files.",
  );
  assert.ok(
    recall.text.includes(phrase),
    "The restarted native thread must recall the original phrase without resending it.",
  );
  assert.ok(
    !recall.items.some((item) => item.type === "commandExecution"),
    "Recall must use conversation history, not shell access.",
  );
  evidence.restartTurnId = recall.turnId;
  evidence.scenarios.push(
    "Worker restart, external-token reinjection, exact native thread resume, and conversation recall",
  );
  if (secondHome) evidence.distinctAccountRotation = "passed with two distinct real accounts";
  await stop(worker);
  worker = undefined;
  const credentialCheck = `import json,pathlib
p=pathlib.Path(${JSON.stringify(remote.home)})
files=list(p.rglob('auth.json'))
print(json.dumps({'authFiles':[str(f) for f in files],'savedAuthAbsent':not files}))`;
  evidence.remoteCredentialCheck = JSON.parse(await ssh(`python3 -c ${quote(credentialCheck)}`));
  assert.ok(
    evidence.remoteCredentialCheck.savedAuthAbsent,
    "The worker must not persist authentication credentials.",
  );
  evidence.scenarios.push("No saved auth.json on the remote worker after both processes exit");
  evidence.result = "passed";
} catch (error) {
  evidence.result = "failed";
  evidence.error = safe(error);
  process.exitCode = 1;
} finally {
  if (worker) await stop(worker).catch(() => undefined);
  for (const child of processes) child.kill("SIGTERM");
  if (containerImage && remote) {
    await ssh(
      `docker rm -f ${quote(`canvas-codex-broker-${trialId}`)} >/dev/null 2>&1 || true`,
    ).catch(() => undefined);
  }
  evidence.finishedAt = new Date().toISOString();
  await mkdir(evidenceDirectory, { recursive: true, mode: 0o700 });
  const path = join(evidenceDirectory, `remote-broker-${trialId}.json`);
  await writeFile(path, JSON.stringify(evidence, null, 2) + "\n", { mode: 0o600 });
  announce(
    JSON.stringify({
      result: evidence.result,
      evidence: path,
      scenarios: evidence.scenarios,
      error: evidence.error,
      distinctAccountRotation: evidence.distinctAccountRotation,
    }),
  );
}
