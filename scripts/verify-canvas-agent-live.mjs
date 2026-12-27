import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

if (spawnSync("which", ["codex"], { stdio: "ignore" }).status !== 0) {
  throw new Error("Live canvas-agent acceptance requires the real `codex` harness on PATH.");
}

const port = process.env.AGENT_CANVAS_VERIFY_CANVAS_LIVE_PORT ?? "5141";
const baseUrl = `http://127.0.0.1:${port}`;
const dataDir = mkdtempSync(join(tmpdir(), "agent-canvas-live-agent-"));
const cwd = resolve(".");
const daemon = spawn("bun", ["packages/daemon/src/index.ts"], {
  cwd,
  env: {
    ...process.env,
    AGENT_CANVAS_DAEMON_PORT: port,
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_DATA_DIR: dataDir,
    AGENT_CANVAS_ALLOWED_ROOTS: cwd,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let daemonOutput = "";
daemon.stdout.on("data", (chunk) => {
  daemonOutput += chunk.toString();
});
daemon.stderr.on("data", (chunk) => {
  daemonOutput += chunk.toString();
});

const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

async function request(path, init) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${init?.method ?? "GET"} ${path} returned ${response.status}: ${text}`);
  }
  return text ? JSON.parse(text) : undefined;
}

async function waitForDaemon() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${baseUrl}/health`)).ok) return;
    } catch {
      await delay(200);
    }
  }
  throw new Error(`Live verification daemon did not become healthy.\n${daemonOutput}`);
}

async function waitForProposal(taskId) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const review = await request(`/api/canvas-agent-tasks/${encodeURIComponent(taskId)}`);
    if (review.task.status === "completed" && review.proposals.length > 0) return review;
    if (review.task.status === "failed" || review.task.status === "needs_attention") {
      throw new Error(
        `Real harness canvas task ${review.task.status}: ${review.task.diagnostic ?? "no diagnostic"}`,
      );
    }
    await delay(250);
  }
  throw new Error(`Real harness did not produce a canvas proposal.\n${daemonOutput}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  await waitForDaemon();
  const snapshot = await request("/api/snapshot?scope=local");
  const host = snapshot.host;
  const context =
    snapshot.contexts.find((candidate) => candidate.hostId === host.id && candidate.path === cwd) ??
    snapshot.contexts[0];
  assert(host?.id, "Live canvas-agent verifier could not resolve the local host.");
  assert(context?.id, "Live canvas-agent verifier could not resolve a local context.");

  const initialDocument = await request("/api/canvases/local-phase-1/document");
  await request("/api/canvases/local-phase-1/mutations", {
    method: "POST",
    body: JSON.stringify({
      canvasId: "local-phase-1",
      expectedRevision: initialDocument.revision,
      idempotencyKey: "live-canvas-agent-source-v1",
      mutations: [
        {
          type: "createObject",
          object: {
            id: "live-context-source-object",
            kind: "data",
            title: "Live verification context",
            content: {
              type: "data",
              title: "Live verification context",
              sub: "Evidence supplied to the real provider harness",
              dataMeta: context.path,
              tool: "codex",
              hostId: host.id,
              contextId: context.id,
            },
            metadata: {
              hostId: host.id,
              contextId: context.id,
              runtimeAdapter: "codex-cli",
            },
            status: "active",
          },
        },
        {
          type: "createPresentation",
          presentation: {
            id: "live-context-source",
            canvasId: "local-phase-1",
            objectId: "live-context-source-object",
            kind: "card",
            shapeType: "agent-canvas-card",
            x: 40,
            y: 40,
            width: 280,
            height: 132,
            rotation: 0,
            stackingIndex: "a1",
            metadata: {
              tldrawShapeId: "shape:live-context-source",
            },
            status: "visible",
          },
        },
      ],
    }),
  });

  const asked = await request("/api/canvases/local-phase-1/ask-ai", {
    method: "POST",
    body: JSON.stringify({
      sourceNodeId: "live-context-source",
      objective:
        "Propose exactly one task object titled 'Live harness verification result' derived from the selected context. Do not modify files or run commands.",
    }),
  });
  await request(`/api/canvas-agent-tasks/${encodeURIComponent(asked.task.id)}/run`, {
    method: "POST",
    body: JSON.stringify({
      canvasId: "local-phase-1",
      hostId: host.id,
      contextId: context.id,
      runtimeAdapter: "codex-cli",
      providerInstanceId: "codex-app-server",
    }),
  });
  const review = await waitForProposal(asked.task.id);
  const proposal = review.proposals[0];
  assert(
    proposal.objectPatches.length === 1,
    "Real harness did not return exactly one object patch.",
  );
  assert(
    proposal.objectPatches[0].title === "Live harness verification result",
    `Unexpected real-harness proposal title: ${proposal.objectPatches[0].title}`,
  );

  const accepted = await request(
    `/api/canvas-proposals/${encodeURIComponent(proposal.id)}/accept`,
    { method: "POST", body: "{}" },
  );
  assert(
    accepted.status === "accepted" || accepted.status === "partially_accepted",
    `Proposal acceptance failed with status ${accepted.status}.`,
  );
  const document = await request("/api/canvases/local-phase-1/document");
  const acceptedObject = document.objects.find(
    (object) => object.title === proposal.objectPatches[0].title,
  );
  assert(
    acceptedObject,
    "Accepted real-harness object was not retained in the canonical document.",
  );
  assert(
    document.presentations.some((presentation) => presentation.objectId === acceptedObject.id),
    "Accepted real-harness object was not presented in the canonical document.",
  );
  assert(
    document.edgePresentations.some(
      (edge) =>
        edge.sourcePresentationId === asked.agentNodeId ||
        edge.targetPresentationId === asked.agentNodeId,
    ),
    "Real-harness task did not retain a canonical visual edge.",
  );
  const agentPresentation = document.presentations.find(
    (presentation) => presentation.id === asked.agentNodeId,
  );
  const agentObject = document.objects.find((object) => object.id === agentPresentation?.objectId);
  const sessionId = agentObject?.metadata?.aiRun?.sessionId;
  assert(sessionId, "Real harness run did not retain its provider session id.");

  console.log(
    JSON.stringify(
      {
        ok: true,
        provider: "codex app-server",
        sessionId,
        taskId: review.task.id,
        contextPackageId: review.contextPackage.id,
        proposalId: proposal.id,
        proposalStatus: accepted.status,
        objectPatchId: proposal.objectPatches[0].id,
        canvasRevision: document.revision,
        edgePresentationCount: document.edgePresentations.length,
      },
      null,
      2,
    ),
  );
} finally {
  daemon.kill("SIGTERM");
  await Promise.race([once(daemon, "exit"), delay(1_500)]);
  rmSync(dataDir, { recursive: true, force: true });
}
