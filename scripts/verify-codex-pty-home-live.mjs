import { readRetainedRuntimeHistory } from "./retained-runtime-history.mjs";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { findCodexSessionFileById } from "../packages/daemon/src/terminal/codex-session-discovery.ts";
import { cleanupAcceptanceRuntimes } from "./maestro-acceptance-cleanup.mjs";

// Opt-in acceptance against the actual Codex PTY and canonical report APIs.
// All sessions, configuration, runtime files, and credentials are isolated.
const root = realpathSync(mkdtempSync(join(tmpdir(), "maestro-live-")));
const dataDir = join(root, "state");
const repo = join(root, "scratch");
const home = join(root, "custom-codex-home");
const auth = join(resolve(process.env.CODEX_HOME ?? join(homedir(), ".codex")), "auth.json");
const evidence = { startedAt: new Date().toISOString(), root, checks: [], versions: {}, trace: [] };
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let daemon;
let db;
let sessionId;
let base;
let output = "";
function check(value, label, detail) {
  if (!value) throw new Error(`Acceptance failed: ${label}`);
  evidence.checks.push({ label, detail });
  console.log(label);
}
async function api(path, body, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(base + path, {
    method,
    headers: { origin: "http://127.0.0.1:5173", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
}
async function wait(predicate, label, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    if (daemon?.exitCode !== null && daemon?.exitCode !== undefined)
      throw new Error(`Daemon exited: ${output.slice(-3000)}`);
    await delay(200);
  }
  throw new Error(`Timed out: ${label}. ${output.slice(-3000)}`);
}
function events() {
  return readRetainedRuntimeHistory(db, sessionId).map(({ event }) => event);
}
async function stopDaemon() {
  if (!daemon || daemon.exitCode !== null) return;
  try {
    process.kill(-daemon.pid, "SIGTERM");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
  const deadline = Date.now() + 5000;
  while (daemon.exitCode === null && Date.now() < deadline) await delay(100);
  if (daemon.exitCode === null)
    try {
      process.kill(-daemon.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
}
try {
  check(existsSync(auth), "Existing local Codex authentication available");
  mkdirSync(repo);
  mkdirSync(home, { mode: 0o700 });
  copyFileSync(auth, join(home, "auth.json"));
  chmodSync(join(home, "auth.json"), 0o600);
  writeFileSync(join(repo, "README.md"), "Isolated Codex PTY acceptance workspace\n");
  for (const args of [
    ["init"],
    ["add", "."],
    [
      "-c",
      "user.name=Acceptance",
      "-c",
      "user.email=acceptance@example.invalid",
      "commit",
      "-m",
      "Initial",
    ],
  ])
    if (spawnSync("git", args, { cwd: repo }).status !== 0)
      throw new Error("Could not prepare workspace");
  evidence.versions.codex = spawnSync("codex", ["--version"], { encoding: "utf8" }).stdout.trim();
  evidence.versions.macOS = spawnSync("sw_vers", ["-productVersion"], {
    encoding: "utf8",
  }).stdout.trim();
  evidence.sourceCommit = spawnSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).stdout.trim();
  evidence.sourceFiles = Object.fromEntries(
    [
      "packages/control/src/maestro/MaestroConversation.tsx",
      "packages/daemon/src/index.ts",
      "packages/daemon/src/terminal/codex-rollout-ingestion.ts",
      "packages/daemon/src/terminal/codex-session-discovery.ts",
      "packages/daemon/src/terminal/pty-terminal-registration.ts",
      "packages/daemon/src/work/inspection.ts",
      "packages/daemon/src/work/evidence.ts",
      "packages/daemon/src/sessions/conversation-history-policy.ts",
    ].map((path) => [path, createHash("sha256").update(readFileSync(path)).digest("hex")]),
  );
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  base = `http://127.0.0.1:${port}`;
  daemon = spawn("bun", ["packages/daemon/src/index.ts"], {
    cwd: resolve("."),
    detached: true,
    env: {
      ...process.env,
      AGENT_CANVAS_HOST_ID: "maestro-acceptance",
      AGENT_CANVAS_DATA_DIR: dataDir,
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_DAEMON_PORT: String(port),
      AGENT_CANVAS_ALLOWED_ROOTS: `${repo}:${root}`,
      AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: "http://127.0.0.1:5173",
    },
  });
  for (const stream of [daemon.stdout, daemon.stderr])
    stream.on("data", (chunk) => {
      output = (output + chunk).slice(-100_000);
      writeFileSync(join(root, "daemon.log"), output);
    });
  console.log(`Acceptance workspace: ${root}`);
  await wait(() => api("/api/provider-instances").catch(() => null), "daemon readiness", 60_000);
  db = new Database(join(dataDir, "agent-canvas.sqlite"), { readonly: true });
  await api("/api/canvases");
  const context = (await api("/api/contexts?scope=local")).find((item) => item.path === repo);
  check(context, "Isolated workspace registered", context?.id);
  const provider = (await api("/api/provider-instances")).instances.find(
    (item) => item.transport === "codex-pty" && item.enabled,
  );
  check(provider, "Actual Codex PTY profile available", provider?.id);
  await api(
    `/api/provider-instances/${provider.id}`,
    { config: { ...provider.config, homePath: home } },
    "PATCH",
  );
  const marker = `CUSTOM_HOME_${randomUUID()}`;
  const progressMarker = `WORKING_${randomUUID()}`;
  const started = await api("/api/sessions", {
    runtimeAdapter: "codex-cli",
    providerInstanceId: provider.id,
    contextId: context.id,
    title: "Custom Codex home acceptance",
    prompt: `Send a commentary-channel message with exactly ${progressMarker}, then send a final-channel answer with exactly ${marker}. Do not use any tools or read any files.`,
    launchOptions: { model: "gpt-6.1-sol", runtimeMode: "approval-required" },
    worktree: { create: false },
  });
  sessionId = started.session.id;
  let trusted = false;
  const completed = await wait(async () => {
    const trace = events();
    const failure = trace.find((event) => event.type === "error");
    if (failure) throw new Error(failure.message);
    const connected = trace.find(
      (event) =>
        event.type === "notice" &&
        event.text.includes("Codex CLI terminal backend connected. Runtime files:"),
    );
    const sessionRuntime = join(dataDir, "runtime", "codex-cli", sessionId);
    // Lean history excludes routine connection notices. Inspect this isolated
    // session's terminal file directly to answer native workspace trust.
    const directory =
      connected?.text.split("Runtime files: ")[1] ??
      (existsSync(sessionRuntime)
        ? readdirSync(sessionRuntime)
            .map((name) => join(sessionRuntime, name))
            .find((path) => existsSync(join(path, "terminal.log")))
        : undefined);
    if (!trusted && directory?.startsWith(join(dataDir, "runtime", "codex-cli", sessionId) + "/")) {
      const terminal = readFileSync(join(directory, "terminal.log"), "utf8")
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
        .toLowerCase()
        .replace(/[^a-z]/g, "");
      if (terminal.includes("trustthisfolder") && terminal.includes("trustandcontinue")) {
        await api(`/api/sessions/${sessionId}/terminal-input`, { key: "enter" });
        trusted = true;
        check(true, "Isolated workspace trust answered through human terminal API");
      }
    }
    return trace.find(
      (event) =>
        event.type === "turn_finished" &&
        trace.some(
          (chunk) =>
            chunk.type === "message_chunk" &&
            chunk.role === "assistant" &&
            chunk.turnId === event.turnId &&
            chunk.text?.includes(marker),
        ),
    );
  }, "canonical native PTY report");
  evidence.trace = events().filter(
    (event) => event.type === "message_chunk" || event.type === "turn_finished",
  );
  check(
    events().some(
      (event) =>
        event.type === "message_chunk" &&
        event.role === "assistant" &&
        event.text.trim() === progressMarker &&
        event.messagePhase === "commentary",
    ),
    "Actual native commentary retained separately from final report",
  );
  const storedCompletion = db
    .prepare(
      "SELECT event_json FROM conversation_items WHERE session_id = ? AND json_extract(event_json, '$.type') = 'turn_finished' ORDER BY last_sequence DESC LIMIT 1",
    )
    .get(sessionId);
  check(
    typeof JSON.parse(storedCompletion.event_json).assistantTextItemKey === "string",
    "Actual native completion references the final message",
  );
  const nativeId = db
    .prepare("SELECT adapter_session_id FROM sessions WHERE id = ?")
    .get(sessionId)?.adapter_session_id;
  const privateHome = join(dataDir, "runtime", "library-overlays", sessionId, "codex-home");
  const path = findCodexSessionFileById(nativeId, privateHome);
  check(
    path && realpathSync(path).startsWith(home + "/"),
    "Native rollout ingested from configured home through private overlay",
    { sessionId, nativeId, privateHome, rollout: path },
  );
  const nativeEntries = readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  evidence.versions.nativeCodexPty = nativeEntries.find(
    (entry) => entry.type === "session_meta",
  )?.payload?.cli_version;
  evidence.nativeModel = nativeEntries.find(
    (entry) => entry.type === "turn_context",
  )?.payload?.model;
  check(!findCodexSessionFileById(nativeId), "Native rollout absent from ambient Codex home");
  const page = await api(`/api/work/inspection/work?contextId=${encodeURIComponent(context.id)}`);
  const listed = page.items.find((item) => item.session?.id === sessionId);
  check(
    listed?.latestReport,
    "Canonical PTY report appears in public work list",
    listed?.latestReport,
  );
  const inspected = await api(
    `/api/work/inspection/work/${encodeURIComponent(listed.id)}?reportId=${encodeURIComponent(listed.latestReport.id)}`,
  );
  check(
    inspected.report?.id === listed.latestReport.id && inspected.report.text === marker,
    "Listed report identity retrieves same real native report",
    inspected.report,
  );
  check(
    listed.latestReport.id === (completed.eventId ?? `turn:${completed.turnId}`),
    "Summary identity matches canonical completion event",
  );
  evidence.trace = events().map(
    ({ type, eventId, timestamp, turnId, text, finalResponse, messagePhase }) => ({
      type,
      eventId,
      timestamp,
      turnId,
      text,
      finalResponse,
      messagePhase,
    }),
  );
  evidence.success = true;
} catch (error) {
  evidence.success = false;
  evidence.error = String(error);
  console.error(error);
  process.exitCode = 1;
} finally {
  if (sessionId) await api(`/api/sessions/${sessionId}/stop`, {}).catch(() => {});
  await stopDaemon();
  try {
    evidence.cleanup = await cleanupAcceptanceRuntimes(root);
  } finally {
    db?.close();
    rmSync(home, { recursive: true, force: true });
    // Private overlays copy credential files; delete the isolated state too.
    rmSync(dataDir, { recursive: true, force: true });
  }
  evidence.finishedAt = new Date().toISOString();
  const destination = process.env.CODEX_PTY_HOME_EVIDENCE ?? join(root, "report.json");
  writeFileSync(destination, JSON.stringify(evidence, null, 2) + "\n");
  console.log(`Evidence: ${destination}`);
}
