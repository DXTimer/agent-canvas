import { expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import type {
  FilesystemContextRecord,
  HostRecord,
  NormalizedEventRecord,
  RuntimeEvent,
  SessionRecord,
  SessionReviewResponse,
  StartSessionRequest,
  StartSessionResponse,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createHarnessProposal } from "./agent-tasks";
import { createGraphManager } from "./graph-manager";
import { createCanvasRuntimeActions } from "./runtime-actions";
import { createSessionCanvasNode } from "./session-nodes";
import { listCanvasNodes } from "./canvas-store-queries";

function fixture() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "canvas-1",
    "Image canvas",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );
  const graph = createGraphManager(db);
  graph.createObject({
    id: "image-prompt-1",
    kind: "image",
    title: "Image prompt",
    content: {
      type: "image",
      kind: "image",
      title: "Image prompt",
      sub: "A mountain cabin at sunset",
      prompt: "A mountain cabin at sunset",
      imageModel: "bytedance-seed/seedream-4.5",
      resolution: "2K",
      aspectRatio: "1:1",
    },
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createPresentation({
    id: "image-prompt-1",
    canvasId: "canvas-1",
    objectId: "image-prompt-1",
    kind: "card",
    x: 120,
    y: 120,
    width: 280,
    height: 132,
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createObject({
    id: "generated-image-1",
    kind: "image",
    title: "Generated image",
    content: {
      type: "image",
      kind: "image",
      title: "Generated image",
      sub: "A mountain cabin at sunset",
      imageDataUrl: "data:image/png;base64,prior",
    },
    createdBy: "agent",
    timestamp: "2026-01-01T00:01:00.000Z",
  });
  graph.createPresentation({
    id: "generated-image-1",
    canvasId: "canvas-1",
    objectId: "generated-image-1",
    kind: "card",
    x: 440,
    y: 120,
    width: 280,
    height: 180,
    createdBy: "agent",
    timestamp: "2026-01-01T00:01:00.000Z",
  });
  graph.createRelation({
    id: "image-prompt-1-produced-generated-image-1",
    sourceObjectId: "image-prompt-1",
    targetObjectId: "generated-image-1",
    kind: "produced",
    status: "confirmed",
    origin: "agent",
    createdBy: "agent",
    timestamp: "2026-01-01T00:01:00.000Z",
  });
  return db;
}

function actionsFor(
  db: Database,
  now: () => string,
  emitted: string[],
  options: {
    createSession?: (request: StartSessionRequest) => Promise<StartSessionResponse>;
    getSession?: (sessionId: string) => SessionRecord | undefined;
    listEvents?: (sessionId?: string) => NormalizedEventRecord[];
    localSessionReview?: (sessionId: string) => SessionReviewResponse;
    listContexts?: () => FilesystemContextRecord[];
    listHosts?: () => HostRecord[];
    contextPackageRetrievalBaseUrl?: string;
  } = {},
) {
  return createCanvasRuntimeActions({
    db,
    canvasId: "canvas-1",
    now,
    emitCanvasDelta: (canvasId) => emitted.push(canvasId),
    listSessions: () => [],
    getSession: options.getSession ?? (() => undefined),
    listEvents: options.listEvents ?? (() => []),
    listContexts: options.listContexts ?? (() => []),
    refreshProjects: () => ({ projects: [], deployments: [] }),
    listHosts: options.listHosts ?? (() => []),
    localSessionReview:
      options.localSessionReview ??
      ((sessionId) => ({
        sessionId,
        summary: "",
        changedPaths: [],
        artifacts: [],
        errors: [],
        warnings: [],
        suggestedActions: [],
        reviewed: false,
      })),
    assertLocalWritable: () => undefined,
    createSession:
      options.createSession ??
      (async () => {
        throw new Error("agent task tests should not create sessions");
      }),
    contextPackageRetrievalBaseUrl: options.contextPackageRetrievalBaseUrl,
  });
}

test("terminal sessions without canvas runs do not load audit history or review", () => {
  const db = fixture();
  try {
    const session: SessionRecord = {
      id: "ordinary-session",
      hostId: "local",
      contextId: "context-1",
      runtimeAdapter: "claude-code",
      status: "stopped",
      title: "Long-running terminal session",
      prompt: "Work",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:10:00.000Z",
    };
    createSessionCanvasNode({
      db: db as never,
      defaultCanvasId: "canvas-1",
      session,
      listCanvasNodes: () => listCanvasNodes(db),
      emitCanvasDelta: () => undefined,
    });
    createGraphManager(db).updateObject({
      id: "image-prompt-1",
      metadata: { aiRun: { sessionId: "another-session", state: "running" } },
      timestamp: session.updatedAt,
    });
    const listEvents = mock(() => []);
    const localSessionReview = mock((): SessionReviewResponse => {
      throw new Error("Unrelated sessions do not need a canvas review");
    });
    const emitted: string[] = [];
    const actions = actionsFor(db, () => session.updatedAt, emitted, {
      getSession: () => session,
      listEvents,
      localSessionReview,
    });
    for (const status of ["stopped", "finished", "failed"] as const) {
      session.status = status;
      actions.finalizeCanvasNodeRuns(session.id);
    }
    expect(listEvents).not.toHaveBeenCalled();
    expect(localSessionReview).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
  } finally {
    db.close();
  }
});

test("ask agent creates a visible agent task node with semantic uses relation", () => {
  const db = fixture();
  const emitted: string[] = [];
  const actions = actionsFor(db, () => "2026-01-01T00:10:00.000Z", emitted);

  const response = actions.askCanvasAi("canvas-1", {
    sourceNodeId: "generated-image-1",
    objective:
      "Refine the image prompt from this generated image. Produce a new image prompt node only.",
  });
  const graph = createGraphManager(db);

  expect(response.proposals).toEqual([]);
  expect(response.agentNodeId).toBe(response.task.id);
  expect(graph.getObject(response.task.id)).toMatchObject({
    kind: "agent_task",
    title: "Agent task",
  });
  expect(graph.getPresentation(response.task.id)).toMatchObject({
    canvasId: "canvas-1",
    objectId: response.task.id,
    x: 760,
    y: 120,
  });
  expect(graph.getRelation(`agent-task:${response.task.id}:uses:generated-image-1`)).toMatchObject({
    sourceObjectId: response.task.id,
    targetObjectId: "generated-image-1",
    kind: "uses",
  });
  expect(actions.listCanvasLinks("canvas-1")).toContainEqual(
    expect.objectContaining({
      from: "generated-image-1",
      to: response.task.id,
      kind: "uses",
    }),
  );
  expect(actions.listCanvasNodes().find((node) => node.id === response.task.id)).toMatchObject({
    nodeType: "agent_task",
  });
  expect(
    (
      db.prepare("SELECT revision FROM canvases WHERE id = ?").get("canvas-1") as {
        revision: number;
      }
    ).revision,
  ).toBe(1);
  expect(emitted).toEqual(["canvas-1"]);
});

test("canvas composition pins external source revisions into a context package", () => {
  const db = fixture();
  const graph = createGraphManager(db);
  db.prepare(
    "INSERT INTO data_connections (id, kind, label, connector_host_id, non_secret_config_json, credential_binding_ref, sync_policy_json, status, last_checked_at, created_at, updated_at) VALUES (?, ?, ?, ?, '{}', NULL, '{}', 'active', NULL, ?, ?)",
  ).run(
    "connection-1",
    "local-files",
    "Product files",
    "main-host",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );
  db.prepare(
    "INSERT INTO source_items (id, connection_id, external_id, kind, title, current_revision_id, state, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "source-item-1",
    "connection-1",
    "/product/roadmap.md",
    "file",
    "Product roadmap",
    "revision-1",
    "host_bound",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );
  db.prepare(
    "INSERT INTO source_revisions (id, source_item_id, metadata_json, content_manifest_json, content_hash, trust_level, sensitivity, captured_at) VALUES (?, ?, ?, '[]', ?, 'user', 'internal', ?)",
  ).run(
    "revision-1",
    "source-item-1",
    JSON.stringify({ summary: "Reference-only product roadmap" }),
    "content-hash",
    "2026-01-01T00:00:00.000Z",
  );
  db.prepare(
    "INSERT INTO source_revisions (id, source_item_id, metadata_json, content_manifest_json, content_hash, trust_level, sensitivity, captured_at) VALUES (?, ?, ?, '[]', ?, 'user', 'internal', ?)",
  ).run(
    "revision-2",
    "source-item-1",
    JSON.stringify({ summary: "Updated reference-only product roadmap" }),
    "content-hash-2",
    "2026-01-01T00:05:00.000Z",
  );
  db.prepare("UPDATE source_items SET current_revision_id = ? WHERE id = ?").run(
    "revision-2",
    "source-item-1",
  );
  graph.createObject({
    id: "source-object-1",
    kind: "source",
    title: "Product roadmap",
    referencedRecordKind: "source_item",
    referencedRecordId: "source-item-1",
    content: { type: "data", kind: "source", title: "Product roadmap" },
    metadata: { sourceItemId: "source-item-1", sourceRevisionId: "revision-1" },
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createPresentation({
    id: "source-presentation-1",
    canvasId: "canvas-1",
    objectId: "source-object-1",
    kind: "card",
    x: 20,
    y: 20,
    width: 300,
    height: 132,
    metadata: {
      sourceRevisionPolicy: "pinned",
      pinnedSourceRevisionId: "revision-1",
    },
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  const actions = actionsFor(db, () => "2026-01-01T00:10:00.000Z", []);

  const composed = actions.composeCanvasContext("canvas-1", {
    sourceNodeId: "source-presentation-1",
  });

  expect(composed.contextPackageId).toStartWith("canvas-context-");
  const pinnedPackage = JSON.parse(
    String(
      (
        db
          .prepare("SELECT package_json FROM context_packages WHERE id = ?")
          .get(composed.contextPackageId!) as { package_json: unknown }
      ).package_json,
    ),
  ) as {
    includedObjects: Array<{
      id: string;
      summary?: string;
      content?: Record<string, unknown>;
    }>;
  };
  expect(
    pinnedPackage.includedObjects.find((object) => object.id === "source-object-1"),
  ).toMatchObject({
    summary: "Reference-only product roadmap",
    content: {
      sub: "Reference-only product roadmap",
      summary: "Reference-only product roadmap",
    },
  });
  expect(
    db
      .prepare(
        "SELECT source_item_id, source_revision_id, delivery FROM context_package_resources WHERE context_package_id = ?",
      )
      .get(composed.contextPackageId!),
  ).toEqual({
    source_item_id: "source-item-1",
    source_revision_id: "revision-1",
    delivery: "source_only",
  });

  const recomposed = actions.composeCanvasContext("canvas-1", {
    sourceNodeId: "source-presentation-1",
  });
  expect(recomposed.contextPackageId).toBe(composed.contextPackageId);
  expect(db.prepare("SELECT count(*) AS count FROM context_packages").get()).toEqual({ count: 1 });

  graph.updatePresentation({
    id: "source-presentation-1",
    metadata: { sourceRevisionPolicy: "follow_current" },
    timestamp: "2026-01-01T00:11:00.000Z",
  });
  const following = actions.composeCanvasContext("canvas-1", {
    sourceNodeId: "source-presentation-1",
  });
  expect(following.contextPackageId).not.toBe(composed.contextPackageId);
  expect(
    db
      .prepare(
        "SELECT source_revision_id FROM context_package_resources WHERE context_package_id = ?",
      )
      .get(following.contextPackageId!),
  ).toEqual({ source_revision_id: "revision-2" });

  actionsFor(db, () => "2026-01-03T00:11:00.000Z", []);
  expect(db.prepare("SELECT count(*) AS count FROM context_packages").get()).toEqual({ count: 0 });
  expect(db.prepare("SELECT count(*) AS count FROM context_package_resources").get()).toEqual({
    count: 0,
  });
});

test("accepting a proposal refreshes every canvas affected by shared objects", () => {
  const db = fixture();
  const graph = createGraphManager(db);
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    "canvas-2",
    "Shared object canvas",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  );
  graph.createPresentation({
    id: "generated-image-1-copy",
    canvasId: "canvas-2",
    objectId: "generated-image-1",
    kind: "card",
    x: 120,
    y: 120,
    width: 280,
    height: 180,
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  const emitted: string[] = [];
  const actions = actionsFor(db, () => "2026-01-01T00:10:00.000Z", emitted);
  const agent = actions.askCanvasAi("canvas-1", {
    sourceNodeId: "generated-image-1",
    objective: "Propose a follow-up task from the shared image.",
  });
  const proposal = createHarnessProposal(db, {
    taskId: agent.task.id,
    canvasId: "canvas-1",
    timestamp: "2026-01-01T00:11:00.000Z",
    output: JSON.stringify({
      summary: "Proposed a shared follow-up.",
      objectPatches: [{ ref: "follow-up", kind: "task", title: "Shared follow-up" }],
      relationPatches: [
        {
          sourceObjectId: "generated-image-1",
          targetObjectId: "$follow-up",
          kind: "produced",
        },
      ],
      membershipPatches: [],
    }),
  });

  emitted.length = 0;
  actions.acceptCanvasProposal(proposal!.id);

  expect(emitted.sort()).toEqual(["canvas-1", "canvas-2"]);
});

test("running an agent task starts a real harness session boundary and finalizes from it", async () => {
  const db = fixture();
  const emitted: string[] = [];
  const startRequests: StartSessionRequest[] = [];
  let sessionRecord: SessionRecord | undefined;
  let sessionNodeId = "";
  const createSession = async (request: StartSessionRequest): Promise<StartSessionResponse> => {
    startRequests.push(request);
    sessionRecord = {
      id: "session-1",
      hostId: "local",
      contextId: "context-1",
      runtimeAdapter: request.runtimeAdapter,
      status: "starting",
      title: request.title ?? "Agent task",
      prompt: request.prompt,
      createdAt: "2026-01-01T00:11:00.000Z",
      updatedAt: "2026-01-01T00:11:00.000Z",
    };
    const node = createSessionCanvasNode({
      db: db as never,
      defaultCanvasId: "canvas-1",
      session: sessionRecord,
      sourceCanvas: request.sourceCanvas,
      liveCapabilities: request.liveCapabilities,
      listCanvasNodes: () => listCanvasNodes(db),
      emitCanvasDelta: (canvasId) => emitted.push(canvasId),
    });
    sessionNodeId = node.id;
    return {
      session: sessionRecord,
      node,
    };
  };
  const actions = actionsFor(db, () => "2026-01-01T00:11:00.000Z", emitted, {
    createSession,
    getSession: () => sessionRecord,
    listContexts: () => [
      {
        id: "context-1",
        hostId: "local",
        path: "/repo",
        type: "repo_main",
        label: "repo",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastUsedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    listHosts: () => [
      {
        id: "local",
        name: "Local host",
        address: "http://127.0.0.1:4127",
        daemonVersion: "test",
        capabilities: [],
        lastSeen: "2026-01-01T00:00:00.000Z",
        status: "online",
        reachableVia: "local",
        pairing: {
          state: "paired",
          lastSeen: "2026-01-01T00:00:00.000Z",
          address: "http://127.0.0.1:4127",
          approvedRoots: ["/repo"],
        },
      },
    ],
    contextPackageRetrievalBaseUrl: "http://127.0.0.1:4127",
  });
  const agent = actions.askCanvasAi("canvas-1", {
    sourceNodeId: "generated-image-1",
    objective:
      "Refine the image prompt from this generated image. Produce a new image prompt node only.",
  });
  createGraphManager(db).updateObject({
    id: agent.task.id,
    content: {
      type: "agent_task",
      kind: "agent_task",
      title: "Agent task",
      sub: "Refine the image prompt from this generated image. Make the cabin feel warmer and more lived-in.",
    },
    updatedBy: "user",
    timestamp: "2026-01-01T00:12:30.000Z",
  });

  const result = await actions.runCanvasAgentTask(agent.task.id, {
    canvasId: "canvas-1",
    runtimeAdapter: "codex-cli",
    launchOptions: { networkAccess: true },
  });

  expect(result.task.status).toBe("running");
  expect(result.task.objective).toContain("warmer and more lived-in");
  expect(result.contextPackage.objective).toBe(result.task.objective);
  expect(result.proposals).toEqual([]);
  expect(startRequests).toHaveLength(1);
  expect(startRequests[0]).toMatchObject({
    contextPackageId: result.contextPackage.id,
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    launchOptions: { networkAccess: true },
    mode: "batch",
    sourceCanvas: { canvasId: "canvas-1", sourceNodeId: agent.task.id },
  });
  expect(startRequests[0].prompt).toContain("configured third-party harness");
  expect(startRequests[0].prompt).toContain("Do not search for, start, test, or invoke another");
  expect(startRequests[0].prompt).toContain("warmer and more lived-in");
  expect(startRequests[0].prompt).toContain("## Context index");
  expect(startRequests[0].prompt).not.toContain('"selectedObjects"');
  expect(startRequests[0].prompt).toContain(
    `curl -fsS 'http://127.0.0.1:4127/api/context-packages/${result.contextPackage.id}'`,
  );
  expect(actions.getCanvasContextPackage(result.contextPackage.id)).toEqual(result.contextPackage);
  expect(() => actions.getCanvasContextPackage("missing-package")).toThrow(
    /Unknown context package/,
  );
  expect(createGraphManager(db).listRelations()).toContainEqual(
    expect.objectContaining({
      sourceObjectId: agent.task.id,
      targetObjectId: sessionNodeId,
      kind: "runs_on",
    }),
  );
  expect(actions.getCanvasAgentTaskReview(agent.task.id)).toEqual(result);

  const eventBase = {
    sessionId: sessionRecord!.id,
    providerInstanceId: "acp-claude-code",
    providerKind: "claude-code" as const,
    timestamp: "2026-01-01T00:13:00.000Z",
  };
  actions.handleCanvasRuntimeEvent({
    ...eventBase,
    type: "turn_started",
    turnId: "turn-1",
  } satisfies RuntimeEvent);
  actions.handleCanvasRuntimeEvent({
    ...eventBase,
    type: "approval_request",
    requestId: "approval-1",
    tool: "write",
  } satisfies RuntimeEvent);
  expect(actions.getCanvasAgentTaskReview(agent.task.id).task.status).toBe("needs_attention");
  actions.handleCanvasRuntimeEvent({
    ...eventBase,
    type: "tool_call",
    toolCallId: "tool-1",
    name: "write",
    status: "in_progress",
  } satisfies RuntimeEvent);
  expect(actions.getCanvasAgentTaskReview(agent.task.id).task.status).toBe("running");
  const proposalEnvelope = JSON.stringify({
    summary: "Proposed a verified next step.",
    objectPatches: [
      { ref: "next", kind: "task", title: "Verified next step", content: { evidence: "ACP" } },
    ],
    relationPatches: [
      {
        sourceObjectId: "generated-image-1",
        targetObjectId: "$next",
        kind: "produced",
        rationale: "Built from selected evidence.",
      },
    ],
    membershipPatches: [],
  });
  actions.handleCanvasRuntimeEvent({
    ...eventBase,
    type: "message_chunk",
    role: "assistant",
    itemId: "proposal",
    streamId: "text",
    eventId: "proposal-delta-1",
    text: proposalEnvelope.slice(0, 30),
  } satisfies RuntimeEvent);
  actions.handleCanvasRuntimeEvent({
    ...eventBase,
    type: "message_chunk",
    role: "assistant",
    itemId: "proposal",
    streamId: "text",
    eventId: "proposal-delta-2",
    text: proposalEnvelope.slice(30),
  } satisfies RuntimeEvent);
  actions.handleCanvasRuntimeEvent({
    ...eventBase,
    type: "turn_started",
    parentThreadId: "root",
    threadId: "child",
    turnId: "child-turn",
  });
  actions.handleCanvasRuntimeEvent({
    ...eventBase,
    type: "turn_finished",
    parentThreadId: "root",
    threadId: "child",
    turnId: "child-turn",
    stopReason: "completed",
  });
  expect(actions.getCanvasAgentTaskReview(agent.task.id).task.status).toBe("running");
  expect(actions.getCanvasAgentTaskReview(agent.task.id).proposals).toHaveLength(0);
  actions.handleCanvasRuntimeEvent({
    ...eventBase,
    type: "message_chunk",
    role: "assistant",
    itemId: "proposal",
    streamId: "text",
    contentMode: "snapshot",
    text: proposalEnvelope,
  });
  actions.handleCanvasRuntimeEvent({
    ...eventBase,
    type: "turn_finished",
    stopReason: "end_turn",
  } satisfies RuntimeEvent);
  expect(actions.getCanvasAgentTaskReview(agent.task.id).task.status).toBe("completed");
  const completedReview = actions.getCanvasAgentTaskReview(agent.task.id);
  expect(completedReview.proposals).toHaveLength(1);
  const sessionPresentation = createGraphManager(db).getPresentation(sessionNodeId)!;
  expect(completedReview.proposals[0].objectPatches[0].presentation?.y).toBe(
    sessionPresentation.y + Math.max(sessionPresentation.height, 180) + 24,
  );
  expect(
    actions.listCanvasLinks("canvas-1").filter((link) => link.to === sessionNodeId),
  ).toHaveLength(1);

  actions.handleCanvasRuntimeEvent({
    ...eventBase,
    timestamp: "2026-01-01T00:14:00.000Z",
    type: "turn_started",
    turnId: "turn-2",
  } satisfies RuntimeEvent);
  actions.handleCanvasRuntimeEvent({
    ...eventBase,
    timestamp: "2026-01-01T00:14:01.000Z",
    type: "message_chunk",
    role: "assistant",
    text: "Everything is done.",
  } satisfies RuntimeEvent);
  actions.handleCanvasRuntimeEvent({
    ...eventBase,
    timestamp: "2026-01-01T00:14:02.000Z",
    type: "turn_finished",
    stopReason: "end_turn",
  } satisfies RuntimeEvent);
  expect(actions.getCanvasAgentTaskReview(agent.task.id).task).toMatchObject({
    status: "needs_attention",
    diagnostic: expect.stringContaining("not a valid canvas proposal"),
  });
  sessionRecord = { ...sessionRecord!, status: "finished" };
  actions.finalizeCanvasNodeRuns(sessionRecord.id);
  expect(actions.getCanvasAgentTaskReview(agent.task.id).task.status).toBe("needs_attention");
});

test("agent task launch options reject unsafe or unsupported capability combinations", () => {
  const db = fixture();
  const actions = actionsFor(db, () => "2026-01-01T00:20:00.000Z", [], {
    listContexts: () => [
      {
        id: "remote-context",
        hostId: "remote-host",
        path: "/repo",
        type: "repo_main",
        label: "remote repo",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastUsedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    listHosts: () => [
      {
        id: "remote-host",
        name: "Remote host",
        address: "http://remote.invalid",
        daemonVersion: "test",
        capabilities: [],
        lastSeen: "2026-01-01T00:00:00.000Z",
        status: "online",
        reachableVia: "tailscale",
      },
    ],
  });
  const agent = actions.askCanvasAi("canvas-1", {
    sourceNodeId: "generated-image-1",
    objective: "Inspect the selected context.",
  });

  expect(() =>
    actions.runCanvasAgentTask(agent.task.id, {
      canvasId: "canvas-1",
      runtimeAdapter: "codex-cli",
      launchOptions: { bypassPermissions: true },
    }),
  ).toThrow(/paired local host/);
  expect(() =>
    actions.runCanvasAgentTask(agent.task.id, {
      canvasId: "canvas-1",
      runtimeAdapter: "claude-code",
      launchOptions: { networkAccess: true },
    }),
  ).toThrow(/supported only for Codex CLI/);
});
