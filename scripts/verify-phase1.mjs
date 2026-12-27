import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const port = process.env.AGENT_CANVAS_VERIFY_PORT ?? "5127";
const baseUrl = `http://127.0.0.1:${port}`;
const dataDir = resolve(process.env.AGENT_CANVAS_VERIFY_DATA_DIR ?? ".tmp/verify-phase1");
const fakeBinDir = resolve(".tmp/verify-phase1-bin");
const fakeCodexPath = join(fakeBinDir, "codex");

rmSync(dataDir, { recursive: true, force: true });
rmSync(fakeBinDir, { recursive: true, force: true });
mkdirSync(fakeBinDir, { recursive: true });
writeFileSync(
  fakeCodexPath,
  `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "codex fake 1.0"
  exit 0
fi
printf '%s\\n' '{"type":"message","message":"verification lifecycle proof"}'
printf '%s\\n' '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}'
exit 0
`,
);
chmodSync(fakeCodexPath, 0o755);

const daemon = spawn("bun", ["packages/daemon/src/index.ts"], {
  env: {
    ...process.env,
    PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
    AGENT_CANVAS_DAEMON_PORT: port,
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_DATA_DIR: dataDir,
    AGENT_CANVAS_ALLOWED_ROOTS: resolve("."),
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let output = "";
daemon.stdout.on("data", (chunk) => {
  output += chunk.toString();
});
daemon.stderr.on("data", (chunk) => {
  output += chunk.toString();
});

async function waitForDaemon() {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(`Daemon did not become healthy.\n${output}`);
}

async function getJson(path) {
  const response = await fetch(`${baseUrl}${path}`);
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  return response.json();
}

async function postJson(path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok)
    throw new Error(`${path} returned ${response.status}: ${await response.text()}`);
  return response.json();
}

try {
  await waitForDaemon();
  const host = await getJson("/api/host");
  const contexts = await getJson("/api/contexts?scope=local");
  const canvases = await getJson("/api/canvases");
  if (!host.id || !host.capabilities?.length) throw new Error("Host identity/capabilities missing");
  if (!contexts.length) throw new Error("No filesystem contexts reported");
  if (!canvases.some((canvas) => canvas.id === "local-phase-1"))
    throw new Error("Default canvas was not initialized");

  const created = await postJson("/api/sessions", {
    contextId: contexts[0].id,
    runtimeAdapter: "codex-cli",
    mode: "batch",
    title: "Verification lifecycle proof",
    prompt: "Emit a normalized lifecycle flow.",
  });
  if (!created.session?.id || !created.node?.id)
    throw new Error("Session or automatic canvas node missing");
  const document = await getJson("/api/canvases/local-phase-1/document");
  await postJson("/api/canvases/local-phase-1/mutations", {
    canvasId: "local-phase-1",
    expectedRevision: document.revision,
    idempotencyKey: `verify-phase1-move-${created.node.id}`,
    mutations: [
      {
        type: "updatePresentation",
        id: created.node.id,
        patch: { x: created.node.x + 24, y: created.node.y + 16 },
      },
    ],
  });

  await new Promise((resolve) => setTimeout(resolve, 1900));
  await postJson(`/api/sessions/${created.session.id}/follow-ups`, {
    text: "Continue the proof flow and record a follow-up.",
  });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const snapshot = await getJson("/api/snapshot");
  const session = snapshot.sessions.find((candidate) => candidate.id === created.session.id);
  const events = snapshot.events.filter((event) => event.sessionId === created.session.id);
  const node = snapshot.canvasNodes.find(
    (candidate) => candidate.referencedRecordId === created.session.id,
  );

  if (!session) throw new Error("Created session missing from snapshot");
  if (!node) throw new Error("Automatic canvas node missing from snapshot");
  if (node.x !== created.node.x + 24 || node.y !== created.node.y + 16)
    throw new Error("Canvas node position did not persist");
  if (!events.some((event) => event.type === "session_started"))
    throw new Error("Missing session_started event");
  if (!events.some((event) => event.type === "follow_up_added"))
    throw new Error("Missing follow_up_added event");
  if (!events.some((event) => event.type === "session_finished"))
    throw new Error("Missing session_finished event");

  console.log(
    JSON.stringify(
      {
        ok: true,
        daemon: host.address,
        host: {
          id: host.id,
          name: host.name,
          capabilities: host.capabilities.map((capability) => ({
            id: capability.id,
            available: capability.available,
            detail: capability.detail,
          })),
        },
        contexts: contexts.map((context) => ({
          id: context.id,
          label: context.label,
          path: context.path,
          type: context.type,
        })),
        session: {
          id: session.id,
          status: session.status,
          runtimeAdapter: session.runtimeAdapter,
          eventTypes: events.map((event) => event.type),
        },
        canvasNode: {
          id: node.id,
          referencedRecordId: node.referencedRecordId,
        },
      },
      null,
      2,
    ),
  );
} finally {
  daemon.kill("SIGTERM");
  await Promise.race([once(daemon, "exit"), new Promise((resolve) => setTimeout(resolve, 1000))]);
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(fakeBinDir, { recursive: true, force: true });
}
