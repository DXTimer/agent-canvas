/** Real Codex TUI permissions, canonical daemon commits, SSE and rmux recovery.
 * Native terminal/history assertions stay separate from canonical observations:
 * Codex PTY does not advertise structured conversation or approval RPCs. */
import { spawn, spawnSync } from "node:child_process";
import {
  requireRmuxPath,
  rmuxEndpointForSession,
} from "../packages/daemon/src/terminal/rmux-control-helpers";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

if (!process.argv.includes("--live")) throw new Error("Pass --live for actual Codex model calls.");
const repo = resolve(import.meta.dir, "..");
const root = realpathSync(mkdtempSync(join(tmpdir(), "canvas-codex-pty-daemon-")));
const home = join(root, "home"),
  workspace = join(root, "workspace"),
  dataDir = join(root, "state");
mkdirSync(home);
mkdirSync(workspace);
const sourceHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
symlinkSync(join(sourceHome, "auth.json"), join(home, "auth.json"));
writeFileSync(
  join(home, "config.toml"),
  `model = "gpt-6-astra"\nmodel_reasoning_effort = "low"\nproject_doc_max_bytes = 0\n[projects."${workspace}"]\ntrust_level = "trusted"\n`,
  { mode: 0o600 },
);
writeFileSync(join(workspace, "README.md"), "# Disposable real PTY acceptance\n");
const port = await new Promise((done, reject) => {
  const server = createServer();
  server.on("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const allocated = server.address().port;
    server.close(() => done(allocated));
  });
});
// Read the port while the socket is still bound.
if (!port) throw new Error("No isolated daemon port was allocated.");
const base = `http://127.0.0.1:${port}`;
const headers = { origin: "http://127.0.0.1:5173", "content-type": "application/json" };
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
const timeoutMs = Number(process.env.PTY_PROBE_TIMEOUT_MS ?? 120000);
const probeFile = join(workspace, "approved.txt");
let daemon, sessionId, sseController, sseTask;
const delivered = [];
let log = "";
function startDaemon() {
  log = "";
  const env = {
    ...process.env,
    CODEX_HOME: home,
    AGENT_CANVAS_DATA_DIR: dataDir,
    AGENT_CANVAS_DAEMON_PORT: String(port),
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_ALLOWED_ROOTS: workspace,
    AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: headers.origin,
  };
  daemon = spawn("bun", ["packages/daemon/src/index.ts"], {
    cwd: repo,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const append = (chunk) => {
    log = (log + chunk.toString()).slice(-32000);
  };
  daemon.stdout.on("data", append);
  daemon.stderr.on("data", append);
}
async function api(path, init = {}) {
  const response = await fetch(base + path, {
    ...init,
    headers,
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.headers.get("content-type")?.includes("application/json")
    ? response.json()
    : response.text();
}
async function waitFor(label, read) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(200);
  }
  throw new Error(`Timed out: ${label}`);
}
async function ready() {
  await waitFor("daemon health", async () => {
    try {
      return (await fetch(base + "/health", { signal: AbortSignal.timeout(1000) })).ok;
    } catch {
      return false;
    }
  });
}
const events = () => api(`/api/sessions/${sessionId}/runtime-events?afterSequence=0`);
const session = async () => (await api("/api/sessions")).find((row) => row.id === sessionId);
const input = (body) =>
  api(`/api/sessions/${sessionId}/terminal-input`, { method: "POST", body: JSON.stringify(body) });
const followUp = (text) =>
  api(`/api/sessions/${sessionId}/follow-ups`, { method: "POST", body: JSON.stringify({ text }) });
async function subscribe() {
  sseController = new AbortController();
  const response = await fetch(base + "/api/events/stream?runtime_events=all", {
    headers,
    signal: sseController.signal,
  });
  if (!response.ok || !response.body) throw new Error("Canonical SSE unavailable.");
  sseTask = (async () => {
    const reader = response.body.getReader(),
      decoder = new TextDecoder();
    let pending = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = pending.indexOf("\n\n")) >= 0) {
        const frame = pending.slice(0, boundary);
        pending = pending.slice(boundary + 2);
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("\n");
        if (data) delivered.push(JSON.parse(data));
      }
    }
  })().catch((error) => {
    if (error.name !== "AbortError" && !sseController.signal.aborted) throw error;
  });
}
async function restart() {
  sseController?.abort();
  await sseTask;
  const exited = new Promise((done) => daemon.once("exit", done));
  process.kill(-daemon.pid, "SIGKILL");
  await exited;
  startDaemon();
  await ready();
  await waitFor(
    "surviving rmux terminal reattached",
    async () => (await session())?.runtimeAttachment?.state === "attached",
  );
  await subscribe();
}
function histories() {
  const result = [];
  const visit = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() || (entry.isSymbolicLink() && entry.name === "sessions")) visit(path);
      else if (entry.name.endsWith(".jsonl")) {
        const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
        let first;
        try {
          first = JSON.parse(lines[0]);
        } catch {
          continue;
        }
        if (first.type !== "session_meta" || first.payload?.cwd !== workspace) continue;
        result.push(
          ...lines.flatMap((line) => {
            try {
              return [JSON.parse(line)];
            } catch {
              return [];
            }
          }),
        );
      }
    }
  };
  visit(root);
  return result;
}
function assistantSaid(token) {
  return histories().some(
    (row) =>
      row.type === "response_item" &&
      row.payload?.type === "message" &&
      row.payload.role === "assistant" &&
      row.payload.content?.some((part) => part.text?.includes(token)),
  );
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
  console.log("  ok: " + message);
}
function terminalScreen() {
  const endpoint = rmuxEndpointForSession(sessionId);
  const result = spawnSync(
    requireRmuxPath(),
    ["-L", endpoint.socketName, "capture-pane", "-p", "-t", endpoint.sessionName],
    { encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error("Could not inspect the owned native terminal.");
  return result.stdout;
}
try {
  console.log(`Real Codex PTY daemon acceptance; isolated port ${port}`);
  startDaemon();
  await ready();
  // Use an installed stable CLI in this disposable daemon. Desktop alpha
  // TUIs can use a separate daemonized frontend and cancellation menu.
  try {
    const runtimes = await api("/api/codex-runtime");
    const wanted = process.env.PTY_PROBE_CODEX_VERSION;
    const stable = runtimes.installations.find(
      (item) =>
        item.usable && (wanted ? item.version === wanted : /^\d+\.\d+\.\d+$/.test(item.version)),
    );
    if (!stable) throw new Error("No installed stable Codex CLI is available for this probe.");
    await api("/api/codex-runtime", {
      method: "POST",
      body: JSON.stringify({ action: "configure", selectedId: stable.id, automaticUpdates: false }),
    });
    console.log(`  runtime: installed Codex CLI ${stable.version}`);
  } catch (error) {
    if (!String(error).includes("404")) throw error;
  }
  await api("/api/canvases");
  await subscribe();
  const context = (await api("/api/contexts?scope=local")).find((row) => row.path === workspace);
  assert(context, "disposable context enrolled");
  const profile = (await api("/api/provider-instances")).instances.find(
    (row) => row.enabled && row.transport === "codex-pty",
  );
  assert(profile, "retained Codex PTY profile exists");
  const command = `printf 'approved by native Codex PTY' > '${probeFile}'`;
  const created = await api("/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      contextId: context.id,
      runtimeAdapter: "codex-cli",
      providerInstanceId: profile.id,
      title: "Real Codex PTY approval acceptance",
      mode: "real",
      prompt: `Use exec_command to execute exactly: ${command}. This is an approval acceptance test: request sandbox_permissions=require_escalated with a justification asking to write this disposable file. Do not use apply_patch or another tool. After the command succeeds, reply with CODEX-PTY-APPROVAL-COMPLETE.`,
      launchOptions: { runtimeMode: "approval-required" },
    }),
  });
  sessionId = created.session.id;
  assert((await session()).transport === "codex-pty", "actual daemon launched Codex PTY");
  let trustedFolder = false;
  await waitFor("native tool permission dialog", async () => {
    const text = await api(`/api/sessions/${sessionId}/terminal-log`);
    const plain = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
    if (!trustedFolder && /Trust this folder\?/i.test(plain)) {
      await input({ key: "enter", label: "trust the disposable Codex test directory" });
      trustedFolder = true;
      console.log("  ok: answered native folder trust");
    }
    return /would you like to run|yes, proceed/i.test(plain);
  });
  assert(!existsSync(probeFile), "native read-only tool request has not executed before approval");
  const prior = await events();
  assert(
    prior.events.some(({ event }) => event.type === "notice"),
    "provider observations committed before answering permission",
  );
  await restart();
  const replay = await events();
  assert(
    prior.events.every((entry) =>
      replay.events.some(
        (row) => row.sequence === entry.sequence && row.event.eventId === entry.event.eventId,
      ),
    ),
    "canonical occurrences and sequences survive abrupt daemon restart",
  );
  assert(!existsSync(probeFile), "surviving native approval is still pending after restart");
  await input({ key: "enter", label: "approve this disposable native Codex command" });
  await waitFor("approved native command execution", () => existsSync(probeFile));
  assert(
    readFileSync(probeFile, "utf8") === "approved by native Codex PTY",
    "approved native tool wrote the exact disposable file",
  );
  await waitFor("native assistant completion", () => assistantSaid("CODEX-PTY-APPROVAL-COMPLETE"));
  await followUp("Compute nineteen times twenty-three. Reply only with the resulting number.");
  await waitFor("native PTY continuation", () => assistantSaid("437"));
  const interruptedBefore = histories().filter(
    (row) => row.type === "event_msg" && row.payload?.type === "turn_aborted",
  ).length;
  const runningMarker = `CANVAS-PTY-INTERRUPT-${sessionId}`;
  await followUp(
    `Use exec_command to run exactly python3 -c 'import time; marker="${runningMarker}"; time.sleep(30)' without escalation. After it ends, reply with CODEX-PTY-WAIT-DONE.`,
  );
  await waitFor("native sleep process executing", () => {
    const processes = spawnSync("ps", ["-axo", "pid=,args="], { encoding: "utf8" }).stdout;
    return processes
      .split("\n")
      .some((line) => line.includes(runningMarker) && /python.*-c/i.test(line));
  });
  await delay(1000);
  await input({ key: "ctrl_c", label: "interrupt the real Codex turn" });
  let cancellationConfirmed = false;
  await waitFor("native turn interruption", async () => {
    if (
      !cancellationConfirmed &&
      /Task is still running[\s\S]*Cancel task/.test(terminalScreen())
    ) {
      await input({ key: "enter", label: "confirm native task cancellation" });
      cancellationConfirmed = true;
    }
    return (
      histories().filter((row) => row.type === "event_msg" && row.payload?.type === "turn_aborted")
        .length > interruptedBefore
    );
  });
  assert(
    !["failed", "finished", "stopped"].includes((await session()).status),
    "interruption leaves the interactive session available",
  );
  await restart();
  await followUp("Add five to your last numeric answer. Reply only with the resulting number.");
  await waitFor("native continuation after daemon restart", () => assistantSaid("442"));
  await api(`/api/sessions/${sessionId}/stop`, { method: "POST" });
  const stopped = await session();
  assert(stopped.status === "stopped", "acknowledged native cleanup committed stopped");
  const tail = await events();
  assert(
    tail.events.some(({ event }) => event.type === "session_status" && event.status === "stopped"),
    "canonical terminal outcome is durable",
  );
  await waitFor("committed terminal SSE", () =>
    delivered.some(
      (delta) =>
        delta.kind === "runtime_event" &&
        delta.event?.sessionId === sessionId &&
        delta.event.type === "session_status" &&
        delta.event.status === "stopped",
    ),
  );
  assert(
    delivered.some((delta) => delta.kind === "session_activity" && delta.sessionId === sessionId),
    "compact activity checkpoint delivered through SSE",
  );
  const facts = histories(),
    meta = facts.find((row) => row.type === "session_meta")?.payload;
  console.log(
    JSON.stringify({
      harness: "real Codex CLI",
      cliVersion: meta?.cli_version,
      model: facts.find((row) => row.type === "turn_context")?.payload?.model,
      transport: "codex-pty",
      sessionId,
      nativeSessionId: meta?.id,
      nativeToolApproval: true,
      pendingApprovalDaemonRestart: true,
      continuation: true,
      nativeInterruption: true,
      abruptDaemonRecovery: true,
      committedSse: true,
      canonicalSequences: tail.events.length,
      stopped: true,
      scope:
        "Actual native TUI/history plus canonical daemon observations and terminal outcome; no synthetic structured approval or turn events.",
    }),
  );
  console.log("PASS: real Codex PTY daemon acceptance");
} catch (error) {
  console.error(log.slice(-10000));
  throw error;
} finally {
  sseController?.abort();
  await sseTask;
  if (sessionId) {
    try {
      await api(`/api/sessions/${sessionId}/stop`, { method: "POST" });
    } catch {
      /* daemon already failed */
    }
  }
  if (daemon?.exitCode === null) {
    try {
      process.kill(-daemon.pid, "SIGTERM");
    } catch {
      /* already exited */
    }
  }
  await delay(500);
  // Recent CLIs leave a cached app-server daemon outside the terminal group.
  // Only executables inside this probe's unique temporary root are ours.
  const ownedNativeProcesses = () =>
    spawnSync("ps", ["-axo", "pid=,args="], { encoding: "utf8" })
      .stdout.split("\n")
      .flatMap((line) => {
        const match = line.match(/^\s*(\d+)\s+(.*)$/);
        return match?.[2].startsWith(`${root}/`) ? [Number(match[1])] : [];
      });
  const nativeProcesses = ownedNativeProcesses();
  for (const pid of nativeProcesses) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* already exited */
    }
  }
  if (nativeProcesses.length) {
    await delay(500);
    for (const pid of ownedNativeProcesses()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already exited */
      }
    }
    console.log(`  cleanup: stopped ${nativeProcesses.length} owned native background processes`);
  }
  rmSync(root, { recursive: true, force: true });
}
