import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { Database } from "bun:sqlite";
import { WebSocket } from "ws";

const port = process.env.AGENT_CANVAS_VERIFY_RECOVERY_PORT ?? "5129";
const baseUrl = `http://127.0.0.1:${port}`;
const dataDir = mkdtempSync(join(tmpdir(), "agent-canvas-recovery-"));
const dbPath = join(dataDir, "agent-canvas.sqlite");
const cwd = process.cwd();
const sessionId = randomUUID();
const safeSessionId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "-");
const socketName = `agent-canvas-${safeSessionId}`;
const rmuxSessionName = `agent-canvas-${safeSessionId}`;

function startDaemon() {
  const child = spawn("bun", ["packages/daemon/src/index.ts"], {
    env: {
      ...process.env,
      AGENT_CANVAS_DAEMON_PORT: port,
      AGENT_CANVAS_DATA_DIR: dataDir,
      AGENT_CANVAS_ALLOWED_ROOTS: cwd,
      AGENT_CANVAS_TERMINAL_BACKEND: "rmux",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    output += chunk.toString();
  });
  return { child, output: () => output };
}

async function stopDaemon(daemon) {
  daemon.child.kill("SIGTERM");
  await Promise.race([once(daemon.child, "exit"), delay(1500)]);
}

async function waitForDaemon(daemon) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch {
      await delay(200);
    }
  }
  throw new Error(`Daemon did not become healthy.\n${daemon.output()}`);
}

async function getJson(path) {
  const response = await fetch(`${baseUrl}${path}`);
  if (!response.ok)
    throw new Error(`${path} returned ${response.status}: ${await response.text()}`);
  return response.json();
}

async function expectTerminalInputConflict() {
  const response = await fetch(`${baseUrl}/api/sessions/${sessionId}/terminal-input`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: "echo SHOULD_NOT_SEND\r", label: "detached probe" }),
  });
  if (response.status !== 409) {
    throw new Error(`Expected detached terminal input to return 409, got ${response.status}.`);
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rmux(args, options = {}) {
  return execFileSync("rmux", ["-L", socketName, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
}

function cleanupRmux() {
  try {
    rmux(["kill-server"], { stdio: ["ignore", "ignore", "ignore"] });
  } catch {
    // The recovery test owns a per-session socket; it may already be gone.
  }
}

function startRmuxSession() {
  cleanupRmux();
  rmux([
    "new-session",
    "-d",
    "-s",
    rmuxSessionName,
    "-x",
    "120",
    "-y",
    "36",
    "-c",
    cwd,
    "sh -lc 'printf \"RECOVERY_READY\\n\"; exec sh'",
  ]);
}

function seedSession(contextId, hostId) {
  mkdirSync(join(dataDir, "runtime", "codex-cli", sessionId), { recursive: true });
  const db = new Database(dbPath);
  const createdAt = new Date().toISOString();
  db.prepare(
    `
    INSERT INTO sessions (
      id,
      host_id,
      context_id,
      runtime_adapter,
      status,
      title,
      prompt,
      adapter_session_id,
      created_at,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    sessionId,
    hostId,
    contextId,
    "codex-cli",
    "running",
    "Recovery verifier session",
    "Verify daemon restart recovery.",
    "native-recovery-session",
    createdAt,
    createdAt,
  );
  db.close();
}

async function waitForSnapshotSession(predicate, label) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const snapshot = await getJson("/api/snapshot");
    const session = snapshot.sessions.find((candidate) => candidate.id === sessionId);
    if (session && predicate(session, snapshot)) return { session, snapshot };
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

async function verifyWebSocketRoundTrip() {
  await new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/sessions/${sessionId}/terminal`);
    let transcript = "";
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error(`Timed out waiting for WebSocket terminal output.\n${transcript}`));
    }, 6000);
    socket.on("open", () => {
      socket.send(Buffer.from("echo WS_OK\r", "utf8"));
    });
    socket.on("message", (data) => {
      transcript += data.toString();
      if (transcript.includes("WS_OK")) {
        clearTimeout(timeout);
        socket.close();
        resolve();
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

let daemon = startDaemon();
try {
  await waitForDaemon(daemon);
  const host = await getJson("/api/host");
  const contexts = await getJson("/api/contexts?scope=local");
  if (!contexts.length) throw new Error("No local filesystem contexts reported.");
  await stopDaemon(daemon);

  seedSession(contexts[0].id, host.id);
  startRmuxSession();

  daemon = startDaemon();
  await waitForDaemon(daemon);
  const attached = await waitForSnapshotSession(
    (session) => session.runtimeAttachment?.state === "attached",
    "attached recovered session",
  );
  await verifyWebSocketRoundTrip();
  if (
    !(await getJson(`/api/sessions/${sessionId}/runtime-events`)).events.some(
      ({ event }) =>
        event.type === "notice" &&
        event.text.includes("Reattached to the surviving live terminal."),
    )
  ) {
    throw new Error("Missing recovery event for attached rmux session.");
  }

  await stopDaemon(daemon);
  cleanupRmux();

  daemon = startDaemon();
  await waitForDaemon(daemon);
  const detached = await waitForSnapshotSession(
    (session) =>
      session.runtimeAttachment?.state === "detached" &&
      session.runtimeAttachment?.recoverable === true,
    "detached recovered session",
  );
  await expectTerminalInputConflict();

  console.log(
    JSON.stringify(
      {
        ok: true,
        session: {
          id: sessionId,
          attached: attached.session.runtimeAttachment,
          detached: detached.session.runtimeAttachment,
          statusAfterDetach: detached.session.status,
        },
      },
      null,
      2,
    ),
  );
} finally {
  await stopDaemon(daemon).catch(() => undefined);
  cleanupRmux();
  rmSync(dataDir, { recursive: true, force: true });
}
