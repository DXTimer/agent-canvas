/**
 * Live acceptance against an existing rmux-backed Claude/Codex session.
 * Drops only the daemon's control client; never sends a prompt or stops the worker.
 * Required: CANVAS_RECOVERY_HOST_ID, CANVAS_RECOVERY_SESSION_ID,
 * CANVAS_RECOVERY_SSH_TARGET. Optional: CANVAS_RECOVERY_BASE_URL, evidence path.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createTerminalSocketLink } from "../packages/control/src/components/terminal/terminalSocketLink";

const base = process.env.CANVAS_RECOVERY_BASE_URL ?? "http://127.0.0.1:43187";
const hostId = required("CANVAS_RECOVERY_HOST_ID");
const sessionId = required("CANVAS_RECOVERY_SESSION_ID");
const sshTarget = required("CANVAS_RECOVERY_SSH_TARGET");
const rmuxPath = process.env.CANVAS_RECOVERY_RMUX_PATH ?? "/opt/homebrew/bin/rmux";
const socketName = `agent-canvas-${sessionId.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
const evidencePath = resolve(
  process.env.CANVAS_RECOVERY_EVIDENCE_PATH ??
    `docs/acceptance/terminal-attachment-recovery-${new Date().toISOString().slice(0, 10)}.json`,
);

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required; choose an existing session explicitly.`);
  return value;
}

function quote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function ssh(command: string) {
  return execFileSync(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", sshTarget, command],
    { encoding: "utf8", timeout: 15_000 },
  ).trim();
}

function rmux(command: string) {
  return ssh(`${quote(rmuxPath)} -L ${quote(socketName)} ${command}`);
}

function nativeState() {
  const [panePid, cols, rows] = rmux(
    `list-panes -t ${quote(socketName)} -F '#{pane_pid} #{pane_width} #{pane_height}'`,
  )
    .split(/\s+/)
    .map(Number);
  if (!panePid || !cols || !rows) throw new Error("Expected one live managed pane.");
  const state = JSON.parse(ssh("cat ~/.agent-canvas/daemon/supervisor-state.json"));
  const workerPids = ssh(`pgrep -P ${panePid}`).split(/\s+/).map(Number);
  return { panePid, cols, rows, daemonPid: state.daemonPID as number, workerPids };
}

function controlPid(expectedDaemon: number) {
  const clients = rmux("list-clients -F '#{client_pid} #{client_control_mode}'")
    .split("\n")
    .map((line) => line.split(/\s+/))
    .filter(([, mode]) => mode === "1");
  if (clients.length !== 1)
    throw new Error(`Expected one control client, found ${clients.length}.`);
  const pid = Number(clients[0]![0]);
  if (!pid || Number(ssh(`ps -p ${pid} -o ppid=`)) !== expectedDaemon)
    throw new Error("Refusing to drop a control client not owned by this daemon.");
  return pid;
}

async function session() {
  const response = await fetch(`${base}/api/sessions?scope=fleet`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Session listing failed: ${response.status}`);
  const sessions = (await response.json()) as Array<{
    id: string;
    title: string;
    hostId: string;
    transport: string;
    status: string;
    adapterSessionId: string;
    runtimeAttachment?: { state: string };
  }>;
  const found = sessions.find((candidate) => candidate.id === sessionId);
  if (!found || found.hostId !== hostId || !["claude-pty", "codex-pty"].includes(found.transport))
    throw new Error("Choose a real managed Claude/Codex PTY session on the selected host.");
  return found;
}

async function until(check: () => boolean, label: string, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

const before = await session();
const nativeBefore = nativeState();
const daemonRelease = JSON.parse(
  ssh("cat ~/.agent-canvas/daemon/current/agent-canvas-daemon-release.json"),
);
if (before.runtimeAttachment?.state !== "attached")
  throw new Error("Start with an attached session.");
const providerPath =
  process.env.CANVAS_RECOVERY_PROVIDER_PATH ??
  (before.transport === "claude-pty" ? "claude" : required("CANVAS_RECOVERY_PROVIDER_PATH"));
const providerVersion = ssh(`${quote(providerPath)} --version`);
const wsUrl = new URL(
  `/ws/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/terminal`,
  base,
);
wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";

const viewers = Array.from({ length: 2 }, () => {
  let screens = 0;
  let bytes = 0;
  const transitions: Array<{ state: string; timestamp: string }> = [];
  const link = createTerminalSocketLink({
    open: () => new WebSocket(wsUrl),
    requireOutput: true,
    onOpen: (socket) => {
      socket.binaryType = "arraybuffer";
      socket.send(
        JSON.stringify({
          type: "resize",
          cols: nativeBefore.cols,
          rows: nativeBefore.rows,
          outputGeometry: true,
          visible: false,
          focused: false,
        }),
      );
    },
    onMessage: (value) => {
      if (!(value instanceof ArrayBuffer) || !value.byteLength) return;
      const output = JSON.parse(new TextDecoder().decode(value)) as { data?: string };
      if (!output.data) return;
      screens++;
      bytes += output.data.length;
    },
    shouldReconnect: () => true,
    onAbandon: () => {},
  });
  link.subscribe((state) => transitions.push({ state, timestamp: new Date().toISOString() }));
  return { link, transitions, screens: () => screens, bytes: () => bytes };
});

const rounds: Array<Record<string, unknown>> = [];
try {
  await until(() => viewers.every((viewer) => viewer.link.state() === "open"), "initial screens");
  for (const kind of ["first_loss", "rapid_second_loss", "after_stability"] as const) {
    if (kind === "after_stability") {
      console.log("Waiting for the stable interval before the final control-only drop.");
      await Bun.sleep(31_000);
    }
    const oldControlPid = controlPid(nativeBefore.daemonPid);
    const screenCounts = viewers.map((viewer) => viewer.screens());
    const transitionCounts = viewers.map((viewer) => viewer.transitions.length);
    const startedAt = Date.now();
    ssh(`kill -TERM ${oldControlPid}`);
    await until(
      () =>
        viewers.every(
          (viewer, index) =>
            viewer.link.state() === "open" &&
            viewer.screens() > screenCounts[index]! &&
            viewer.transitions
              .slice(transitionCounts[index])
              .some((event) => event.state === "reconnecting"),
        ),
      `${kind} recovery in both viewers`,
    );
    const elapsedMs = Date.now() - startedAt;
    const after = await session();
    const nativeAfter = nativeState();
    const newControlPid = controlPid(nativeBefore.daemonPid);
    if (
      after.adapterSessionId !== before.adapterSessionId ||
      after.runtimeAttachment?.state !== "attached" ||
      nativeAfter.daemonPid !== nativeBefore.daemonPid ||
      nativeAfter.panePid !== nativeBefore.panePid ||
      JSON.stringify(nativeAfter.workerPids) !== JSON.stringify(nativeBefore.workerPids) ||
      newControlPid === oldControlPid
    )
      throw new Error(
        "Recovery must replace only the control client and preserve the worker and daemon.",
      );
    rounds.push({
      kind,
      elapsedMs,
      oldControlPid,
      newControlPid,
      workerPreserved: true,
      daemonPreserved: true,
    });
    console.log(`${kind}: both viewers recovered in ${elapsedMs}ms; worker and daemon unchanged.`);
  }
  const evidence = {
    verifiedAt: new Date().toISOString(),
    provider: before.transport,
    providerVersion,
    daemonRelease,
    hostId,
    sessionId,
    title: before.title,
    nativeSessionId: before.adapterSessionId,
    nativeBefore,
    fault: "SIGTERM to the verified daemon-owned rmux control client only",
    promptsSent: 0,
    rounds,
    viewers: viewers.map((viewer) => ({
      transitions: viewer.transitions,
      receivedScreens: viewer.screens(),
      receivedBytes: viewer.bytes(),
    })),
  };
  mkdirSync(dirname(evidencePath), { recursive: true });
  await Bun.write(evidencePath, JSON.stringify(evidence, null, 2) + "\n");
  console.log(`Live acceptance evidence: ${evidencePath}`);
} finally {
  for (const viewer of viewers) viewer.link.dispose();
}
