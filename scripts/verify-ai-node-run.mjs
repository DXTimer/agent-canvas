import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { join, resolve } from "node:path";
import { once } from "node:events";

const port = process.env.AGENT_CANVAS_VERIFY_AI_NODE_PORT ?? "5137";
const baseUrl = `http://127.0.0.1:${port}`;
const dataDir = resolve(
  process.env.AGENT_CANVAS_VERIFY_AI_NODE_DATA_DIR ?? ".tmp/verify-ai-node-run",
);
const fakeBinDir = resolve(".tmp/verify-ai-node-run-bin");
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
printf '%s\\n' '{"type":"item.completed","item":{"type":"file_change","path":"generated-report.md","change":"created"}}'
printf '%s\\n' '{"type":"message","message":"generated report artifact"}'
exit 0
`,
);
chmodSync(fakeCodexPath, 0o755);

const daemon = spawn("bun", ["packages/daemon/src/index.ts"], {
  cwd: resolve("."),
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
      await delay(200);
    }
  }
  throw new Error(`Daemon did not become healthy.\n${output}`);
}

async function delay(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function request(path, init) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...init?.headers,
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${init?.method ?? "GET"} ${path} returned ${response.status}: ${text}`);
  }
  return text ? JSON.parse(text) : undefined;
}

async function waitForNodeFinished(nodeId) {
  const deadline = Date.now() + 9000;
  while (Date.now() < deadline) {
    const graph = await request("/api/canvases/local-phase-1/graph");
    const node = graph.nodes.find((candidate) => candidate.id === nodeId);
    const state = node?.metadata?.aiRun?.state;
    if (state === "finished") return { graph, node };
    if (state === "failed") {
      throw new Error(`${nodeId} failed: ${node.metadata.aiRun.finalSummary}`);
    }
    await delay(250);
  }
  throw new Error(`Node did not finish: ${nodeId}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function seedRunnableGraph(host, context) {
  const document = await request("/api/canvases/local-phase-1/document");
  const nodes = [
    {
      id: "verify-context",
      canvasId: "local-phase-1",
      nodeType: "data",
      x: 40,
      y: 40,
      width: 260,
      height: 120,
      content: {
        type: "data",
        title: "Verification context",
        sub: "Local repository context",
        dataMeta: context.path,
        tool: "codex",
        hostId: host.id,
        contextId: context.id,
      },
      metadata: { hostId: host.id, contextId: context.id, runtimeAdapter: "codex-cli" },
    },
    ...["task", "report", "data", "image"].map((type, index) => ({
      id: `verify-${type}`,
      canvasId: "local-phase-1",
      nodeType: type,
      x: 380,
      y: 40 + index * 150,
      width: 280,
      height: 128,
      content: {
        type,
        title: `${type} verification node`,
        sub: `Exercise ${type} node execution`,
        tool: "codex",
        bars: type === "report" ? [0.3, 0.6, 0.8, 0.45] : undefined,
      },
      metadata: { hostId: host.id, contextId: context.id, runtimeAdapter: "codex-cli" },
    })),
    {
      id: "verify-codex",
      canvasId: "local-phase-1",
      nodeType: "report",
      x: 760,
      y: 40,
      width: 280,
      height: 128,
      content: {
        type: "report",
        title: "Codex artifact verification",
        sub: "Fake Codex emits a file change",
        tool: "codex",
        bars: [0.2, 0.5, 0.7, 0.4],
      },
      metadata: { hostId: host.id, contextId: context.id, runtimeAdapter: "codex-cli" },
    },
  ];
  const links = ["task", "report", "data", "image", "codex"].map((type) => ({
    id: `verify-context:green:verify-${type}`,
    canvasId: "local-phase-1",
    from: "verify-context",
    to: `verify-${type}`,
    port: "green",
    kind: "references",
  }));
  const mutations = nodes.flatMap((node) => {
    const objectId = `object:${node.id}`;
    return [
      {
        type: "createObject",
        object: {
          id: objectId,
          kind: node.nodeType,
          title: node.content.title,
          content: node.content,
          metadata: node.metadata,
          status: "active",
        },
      },
      {
        type: "createPresentation",
        presentation: {
          id: node.id,
          canvasId: node.canvasId,
          objectId,
          kind: "card",
          shapeType: "agent-canvas-card",
          x: node.x,
          y: node.y,
          width: node.width,
          height: node.height,
          rotation: 0,
          status: "visible",
        },
      },
    ];
  });
  for (const link of links) {
    const relationId = `relation:${link.id}`;
    mutations.push(
      {
        type: "createRelation",
        relation: {
          id: relationId,
          sourceObjectId: `object:${link.from}`,
          targetObjectId: `object:${link.to}`,
          kind: link.kind,
          status: "confirmed",
          origin: "user",
        },
      },
      {
        type: "createEdgePresentation",
        edgePresentation: {
          id: link.id,
          canvasId: link.canvasId,
          relationId,
          sourcePresentationId: link.from,
          targetPresentationId: link.to,
          port: link.port,
          style: "solid",
          routing: "arc",
          status: "visible",
        },
      },
    );
  }
  await request("/api/canvases/local-phase-1/mutations", {
    method: "POST",
    body: JSON.stringify({
      canvasId: "local-phase-1",
      expectedRevision: document.revision,
      idempotencyKey: "verify-ai-node-canonical-seed-v1",
      mutations,
    }),
  });
}

function assertLineage(graph, sourceNodeId, sessionId) {
  const sessionNode = graph.nodes.find((node) => node.referencedRecordId === sessionId);
  assert(sessionNode, `Missing session node for ${sessionId}`);
  assert(
    graph.links.some(
      (link) => link.from === sourceNodeId && link.to === sessionNode.id && link.kind === "spawned",
    ),
    `Missing spawned link for ${sourceNodeId}`,
  );
  assert(
    graph.links.some(
      (link) =>
        ((link.from === "verify-context" && link.to === sessionNode.id) ||
          (link.from === sessionNode.id && link.to === "verify-context")) &&
        link.kind === "references",
    ),
    `Missing context reference link for ${sourceNodeId}`,
  );
  return sessionNode;
}

async function runCodexNode(type, contextId) {
  const sourceNodeId = `verify-${type}`;
  const run = await request(`/api/canvases/local-phase-1/nodes/${sourceNodeId}/run`, {
    method: "POST",
    body: JSON.stringify({
      runtimeAdapter: "codex-cli",
      contextId,
      worktree: { create: false },
    }),
  });
  assert(
    run.composed.composedNodeIds.join(",") === `verify-context,${sourceNodeId}`,
    `Unexpected composed ids for ${type}: ${run.composed.composedNodeIds.join(",")}`,
  );
  const { graph, node } = await waitForNodeFinished(sourceNodeId);
  assertLineage(graph, sourceNodeId, run.session.id);
  assert(
    node.metadata.aiRun.finalSummary.includes("Codex CLI run finished successfully"),
    `Missing final summary for ${type}`,
  );
  return { type, sessionId: run.session.id, state: node.metadata.aiRun.state };
}

async function runCodexFileChangeNode(contextId) {
  const run = await request("/api/canvases/local-phase-1/nodes/verify-codex/run", {
    method: "POST",
    body: JSON.stringify({
      runtimeAdapter: "codex-cli",
      contextId,
      worktree: { create: false },
    }),
  });
  const { graph, node } = await waitForNodeFinished("verify-codex");
  assertLineage(graph, "verify-codex", run.session.id);
  const falseArtifactNode = graph.nodes.find(
    (candidate) => candidate.metadata?.aiRunArtifact?.sessionId === run.session.id,
  );
  assert(!falseArtifactNode, "A Codex file change was incorrectly promoted to an artifact node");
  assert(node.metadata.aiRun.changedPaths?.length > 0, "Missing changedPaths metadata");
  return {
    type: "codex-report",
    sessionId: run.session.id,
    state: node.metadata.aiRun.state,
    changedPaths: node.metadata.aiRun.changedPaths,
  };
}

try {
  await waitForDaemon();
  const snapshot = await request("/api/snapshot");
  const host = snapshot.host;
  const context =
    snapshot.contexts.find(
      (candidate) => candidate.hostId === host.id && candidate.path === resolve("."),
    ) ?? snapshot.contexts[0];
  assert(host?.id, "Missing host from snapshot");
  assert(context?.id, "Missing context from snapshot");

  await seedRunnableGraph(host, context);
  const codexNodeResults = [];
  for (const type of ["task", "report", "data", "image"]) {
    codexNodeResults.push(await runCodexNode(type, context.id));
  }
  const codexResult = await runCodexFileChangeNode(context.id);

  console.log(
    JSON.stringify(
      {
        ok: true,
        daemon: baseUrl,
        dataDir,
        codexNodeResults,
        codexResult,
      },
      null,
      2,
    ),
  );
} finally {
  daemon.kill("SIGTERM");
  await Promise.race([once(daemon, "exit"), delay(1000)]);
}
