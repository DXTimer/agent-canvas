import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "../db/schema";
import { stableId } from "../system/ids";
import {
  cancelAgentTask,
  commitProposal,
  createContextualAgentTask,
  createHarnessProposal,
  getAgentTask,
  listProposalsForTask,
  rejectProposal,
  runMockAgentTask,
} from "./agent-tasks";
import { getContextPackage } from "./context-packages";
import { createGraphManager } from "./graph-manager";
import { listCanvasNodes } from "./canvas-store-queries";

function fixtureDb() {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  sqlite
    .prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .run("canvas-1", "Test canvas", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  const graph = createGraphManager(sqlite);
  graph.createWorkspace({
    id: "workspace-1",
    title: "Launch workspace",
    objective: "Ship the first AI-native canvas slice.",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createObject({
    id: "task-1",
    kind: "task",
    content: { body: "Implement the next backend layer." },
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.addToWorkspace({
    workspaceId: "workspace-1",
    objectId: "task-1",
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  return sqlite;
}

test("agent task lifecycle creates a durable task and exact context package reference", () => {
  const db = fixtureDb();

  const task = createContextualAgentTask(db, {
    id: "agent-task-1",
    objective: "Suggest next backend change.",
    selectedObjectIds: ["task-1"],
    createdBy: "user",
    timestamp: "2026-01-01T00:10:00.000Z",
  });

  expect(task.status).toBe("ready");
  expect(task.workspaceId).toBe("workspace-1");
  expect(task.contextPackageId).toBe(stableId("context-package:agent-task-1"));
  expect(getContextPackage(db, task.contextPackageId)?.objective).toBe(
    "Suggest next backend change.",
  );
  expect(createGraphManager(db).getObject("agent-task-1")?.kind).toBe("agent_task");
});

test("real harness JSON becomes a reviewable proposal with resolved local refs", () => {
  const db = fixtureDb();
  const task = createContextualAgentTask(db, {
    id: "agent-task-1",
    objective: "Propose a verified next step.",
    canvasId: "canvas-1",
    selectedObjectIds: ["task-1"],
    createdBy: "user",
    timestamp: "2026-01-01T00:10:00.000Z",
  });
  createGraphManager(db).createPresentation({
    id: task.id,
    canvasId: "canvas-1",
    objectId: task.id,
    kind: "card",
    x: 400,
    y: 100,
    width: 280,
    height: 132,
    createdBy: "user",
    timestamp: "2026-01-01T00:10:00.000Z",
  });

  const proposal = createHarnessProposal(db, {
    taskId: task.id,
    canvasId: "canvas-1",
    timestamp: "2026-01-01T00:11:00.000Z",
    output: `result:\n${JSON.stringify({
      summary: "Verified proposal",
      objectPatches: [{ ref: "next", kind: "task", title: "Next", content: { proof: true } }],
      relationPatches: [{ sourceObjectId: "task-1", targetObjectId: "$next", kind: "depends_on" }],
      membershipPatches: [],
    })}`,
  });

  expect(proposal?.status).toBe("proposed");
  expect(proposal?.relationPatches[0].targetObjectId).toBe(proposal?.objectPatches[0].id);
  expect(listProposalsForTask(db, task.id)).toHaveLength(1);
});

test("malformed harness output is rejected instead of becoming evidence", () => {
  const db = fixtureDb();
  const task = createContextualAgentTask(db, {
    id: "agent-task-1",
    objective: "Do not trust prose.",
    selectedObjectIds: ["task-1"],
    createdBy: "user",
    timestamp: "2026-01-01T00:10:00.000Z",
  });
  expect(() =>
    createHarnessProposal(db, {
      taskId: task.id,
      canvasId: "canvas-1",
      timestamp: "2026-01-01T00:11:00.000Z",
      output: "Done! Everything works.",
    }),
  ).toThrow("did not contain a JSON proposal envelope");
  expect(listProposalsForTask(db, task.id)).toEqual([]);
});

test("mock agent task can complete with no graph proposals", () => {
  const db = fixtureDb();
  createContextualAgentTask(db, {
    id: "agent-task-1",
    objective: "Check context only.",
    selectedObjectIds: ["task-1"],
    createdBy: "user",
    timestamp: "2026-01-01T00:10:00.000Z",
  });

  const result = runMockAgentTask(db, {
    taskId: "agent-task-1",
    proposalMode: "none",
    timestamp: "2026-01-01T00:11:00.000Z",
  });

  expect(result.task.status).toBe("completed");
  expect(result.proposals).toEqual([]);
  expect(listProposalsForTask(db, "agent-task-1")).toEqual([]);
});

test("mock agent task can complete with many proposals", () => {
  const db = fixtureDb();
  createContextualAgentTask(db, {
    id: "agent-task-1",
    objective: "Suggest alternatives.",
    selectedObjectIds: ["task-1"],
    createdBy: "user",
    timestamp: "2026-01-01T00:10:00.000Z",
  });

  const result = runMockAgentTask(db, {
    taskId: "agent-task-1",
    proposalMode: "many",
    timestamp: "2026-01-01T00:11:00.000Z",
  });

  expect(result.proposals.map((proposal) => proposal.status)).toEqual(["proposed", "proposed"]);
  expect(getAgentTask(db, "agent-task-1")?.status).toBe("completed");
});

test("failed mock agent run preserves diagnostic information", () => {
  const db = fixtureDb();
  createContextualAgentTask(db, {
    id: "agent-task-1",
    objective: "Suggest alternatives.",
    selectedObjectIds: ["task-1"],
    createdBy: "user",
    timestamp: "2026-01-01T00:10:00.000Z",
  });
  runMockAgentTask(db, {
    taskId: "agent-task-1",
    timestamp: "2026-01-01T00:11:00.000Z",
  });

  expect(() =>
    runMockAgentTask(db, {
      taskId: "agent-task-1",
      timestamp: "2026-01-01T00:12:00.000Z",
    }),
  ).toThrow("UNIQUE constraint failed");
  const task = getAgentTask(db, "agent-task-1");
  expect(task?.status).toBe("failed");
  expect(task?.diagnostic).toContain("UNIQUE constraint failed");
});

test("accepting a proposal commits graph changes with provenance and presentation", () => {
  const db = fixtureDb();
  const task = createContextualAgentTask(db, {
    id: "agent-task-1",
    objective: "Suggest next backend change.",
    selectedObjectIds: ["task-1"],
    createdBy: "user",
    timestamp: "2026-01-01T00:10:00.000Z",
  });
  const [proposal] = runMockAgentTask(db, {
    taskId: task.id,
    canvasId: "canvas-1",
    timestamp: "2026-01-01T00:11:00.000Z",
  }).proposals;

  const committed = commitProposal(db, proposal.id, "2026-01-01T00:12:00.000Z");
  const outputId = proposal.objectPatches[0].id;
  const graph = createGraphManager(db);

  expect(committed.status).toBe("accepted");
  expect(committed.patchResults?.map((result) => result.status)).toEqual(["accepted", "accepted"]);
  expect(graph.getObject(outputId)?.metadata?.agentTaskId).toBe(task.id);
  expect(graph.getRelation(stableId(`agent-task:${task.id}:produced:${outputId}`))?.kind).toBe(
    "produced",
  );
  expect(listCanvasNodes(db).some((node) => node.referencedRecordId === outputId)).toBe(false);
  expect(
    listCanvasNodes(db).find(
      (node) => node.id === stableId(`proposal-presentation:${proposal.id}:${outputId}`),
    )?.content?.title,
  ).toBe("Mock agent next step");
  expect(listCanvasNodes(db).map((node) => node.id)).toContain(
    stableId(`proposal-presentation:${proposal.id}:${outputId}`),
  );
  expect(
    (
      db.prepare("SELECT revision FROM canvases WHERE id = ?").get("canvas-1") as {
        revision: number;
      }
    ).revision,
  ).toBe(1);
});

test("image prompt refinement proposal creates a prompt patch below the source prompt", () => {
  const db = fixtureDb();
  const graph = createGraphManager(db);
  graph.createObject({
    id: "image-prompt-1",
    kind: "image",
    title: "Image prompt",
    content: {
      type: "image",
      kind: "image",
      title: "Image prompt",
      sub: "A cinematic mountain landscape at sunset",
      prompt: "A cinematic mountain landscape at sunset",
      imageModel: "bytedance-seed/seedream-4.5",
      resolution: "2K",
      aspectRatio: "16:9",
    },
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  graph.createPresentation({
    id: "image-prompt-1",
    canvasId: "canvas-1",
    objectId: "image-prompt-1",
    kind: "card",
    x: 160,
    y: 180,
    width: 280,
    height: 132,
    createdBy: "test",
    timestamp: "2026-01-01T00:00:00.000Z",
  });

  createContextualAgentTask(db, {
    id: "agent-task-1",
    objective:
      "Refine this image prompt. Produce a stronger prompt as a new image prompt node only; do not generate an image yet.",
    selectedObjectIds: ["image-prompt-1"],
    createdBy: "user",
    timestamp: "2026-01-01T00:10:00.000Z",
  });
  const [proposal] = runMockAgentTask(db, {
    taskId: "agent-task-1",
    canvasId: "canvas-1",
    timestamp: "2026-01-01T00:11:00.000Z",
  }).proposals;

  const patch = proposal.objectPatches[0];
  expect(patch.kind).toBe("image");
  expect(patch.title).toBe("Refined prompt");
  expect(patch.content?.imageDataUrl).toBeUndefined();
  expect(patch.content?.prompt).toContain("A cinematic mountain landscape at sunset");
  expect(patch.metadata).toMatchObject({
    agentTaskId: "agent-task-1",
    sourcePromptObjectId: "image-prompt-1",
    evidenceImageObjectIds: [],
    userGuidance:
      "Refine this image prompt. Produce a stronger prompt as a new image prompt node only; do not generate an image yet.",
  });
  expect(patch.presentation).toMatchObject({
    canvasId: "canvas-1",
    x: 160,
    y: 400,
    width: 280,
    height: 132,
  });
  expect(proposal.relationPatches).toMatchObject([
    {
      sourceObjectId: patch.id,
      targetObjectId: "image-prompt-1",
      kind: "derived_from",
    },
  ]);
});

test("accepted image refinement from a result preserves prompt and evidence provenance", () => {
  const db = fixtureDb();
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

  const task = createContextualAgentTask(db, {
    id: "agent-task-1",
    objective:
      'Refine the image prompt that produced "Generated image". Use this generated result as evidence for what to improve. Produce a new image prompt node only; do not generate an image yet.',
    selectedObjectIds: ["generated-image-1"],
    createdBy: "user",
    timestamp: "2026-01-01T00:10:00.000Z",
  });
  const [proposal] = runMockAgentTask(db, {
    taskId: task.id,
    canvasId: "canvas-1",
    timestamp: "2026-01-01T00:11:00.000Z",
  }).proposals;
  const committed = commitProposal(db, proposal.id, "2026-01-01T00:12:00.000Z");
  const promptV2Id = proposal.objectPatches[0].id;

  expect(committed.status).toBe("accepted");
  expect(graph.getObject(promptV2Id)?.title).toBe("Refined prompt");
  expect(graph.getObject(promptV2Id)?.content?.imageDataUrl).toBeUndefined();
  expect(graph.getObject(promptV2Id)?.metadata).toMatchObject({
    agentTaskId: task.id,
    sourcePromptObjectId: "image-prompt-1",
    evidenceImageObjectIds: ["generated-image-1"],
  });
  expect(graph.getRelation(stableId(`agent-task:${task.id}:produced:${promptV2Id}`))).toMatchObject(
    {
      sourceObjectId: task.id,
      targetObjectId: promptV2Id,
      kind: "produced",
    },
  );
  expect(
    graph.getRelation(stableId(`image-refinement-derived:${promptV2Id}:image-prompt-1`)),
  ).toMatchObject({
    sourceObjectId: promptV2Id,
    targetObjectId: "image-prompt-1",
    kind: "derived_from",
  });
  expect(
    graph.getRelation(stableId(`image-refinement-reference:${promptV2Id}:generated-image-1`)),
  ).toMatchObject({
    sourceObjectId: promptV2Id,
    targetObjectId: "generated-image-1",
    kind: "references",
  });
  const promptV2Presentation = graph
    .listPresentations("canvas-1")
    .find((presentation) => presentation.objectId === promptV2Id);
  expect(promptV2Presentation).toMatchObject({
    kind: "card",
    x: 120,
    y: 340,
  });
  expect(listCanvasNodes(db).find((node) => node.id === promptV2Presentation?.id)).toMatchObject({
    nodeType: "image",
  });
});

test("rejecting a proposal preserves review history and does not mutate graph", () => {
  const db = fixtureDb();
  createContextualAgentTask(db, {
    id: "agent-task-1",
    objective: "Suggest next backend change.",
    selectedObjectIds: ["task-1"],
    createdBy: "user",
    timestamp: "2026-01-01T00:10:00.000Z",
  });
  const [proposal] = runMockAgentTask(db, {
    taskId: "agent-task-1",
    timestamp: "2026-01-01T00:11:00.000Z",
  }).proposals;
  const outputId = proposal.objectPatches[0].id;

  const rejected = rejectProposal(db, proposal.id, "2026-01-01T00:12:00.000Z");

  expect(rejected.status).toBe("rejected");
  expect(rejected.reviewedAt).toBe("2026-01-01T00:12:00.000Z");
  expect(createGraphManager(db).getObject(outputId)).toBeUndefined();
});

test("accepted proposals cannot later be marked rejected", () => {
  const db = fixtureDb();
  createContextualAgentTask(db, {
    id: "agent-task-1",
    objective: "Suggest next backend change.",
    selectedObjectIds: ["task-1"],
    createdBy: "user",
    timestamp: "2026-01-01T00:10:00.000Z",
  });
  const [proposal] = runMockAgentTask(db, {
    taskId: "agent-task-1",
    timestamp: "2026-01-01T00:11:00.000Z",
  }).proposals;
  commitProposal(db, proposal.id, "2026-01-01T00:12:00.000Z");

  expect(() => rejectProposal(db, proposal.id, "2026-01-01T00:13:00.000Z")).toThrow(
    "Proposal is not reviewable: accepted",
  );
});

test("failed object patches roll back object, presentation, and provenance together", () => {
  const db = fixtureDb();
  const graph = createGraphManager(db);
  createContextualAgentTask(db, {
    id: "agent-task-1",
    objective: "Suggest next backend change.",
    selectedObjectIds: ["task-1"],
    createdBy: "user",
    timestamp: "2026-01-01T00:10:00.000Z",
  });
  const [proposal] = runMockAgentTask(db, {
    taskId: "agent-task-1",
    canvasId: "canvas-1",
    timestamp: "2026-01-01T00:11:00.000Z",
  }).proposals;
  const outputId = proposal.objectPatches[0].id;
  const presentationId = stableId(`proposal-presentation:${proposal.id}:${outputId}`);
  graph.createObject({
    id: "collision-owner",
    kind: "task",
    createdBy: "test",
    timestamp: "2026-01-01T00:11:30.000Z",
  });
  graph.createPresentation({
    id: presentationId,
    canvasId: "canvas-1",
    objectId: "collision-owner",
    kind: "card",
    x: 0,
    y: 0,
    width: 100,
    height: 80,
    createdBy: "test",
    timestamp: "2026-01-01T00:11:30.000Z",
  });

  const committed = commitProposal(db, proposal.id, "2026-01-01T00:12:00.000Z");

  expect(committed.status).toBe("rejected");
  expect(graph.getObject(outputId)).toBeUndefined();
  expect(graph.getPresentation(presentationId)?.objectId).toBe("collision-owner");
  expect(
    graph.getRelation(stableId(`agent-task:agent-task-1:produced:${outputId}`)),
  ).toBeUndefined();
});

test("stale proposal patches fail individually without blocking independent patches", () => {
  const db = fixtureDb();
  createContextualAgentTask(db, {
    id: "agent-task-1",
    objective: "Suggest next backend change.",
    selectedObjectIds: ["task-1"],
    createdBy: "user",
    timestamp: "2026-01-01T00:10:00.000Z",
  });
  const [proposal] = runMockAgentTask(db, {
    taskId: "agent-task-1",
    proposalMode: "many",
    timestamp: "2026-01-01T00:11:00.000Z",
  }).proposals;
  const graph = createGraphManager(db);
  graph.createObject({
    id: proposal.objectPatches[0].id,
    kind: "task",
    createdBy: "test",
    timestamp: "2026-01-01T00:11:30.000Z",
  });

  const committed = commitProposal(db, proposal.id, "2026-01-01T00:12:00.000Z");

  expect(committed.status).toBe("rejected");
  expect(committed.patchResults?.map((result) => result.status)).toEqual(["failed", "failed"]);
});

test("cancelling a task does not commit proposals", () => {
  const db = fixtureDb();
  createContextualAgentTask(db, {
    id: "agent-task-1",
    objective: "Suggest next backend change.",
    selectedObjectIds: ["task-1"],
    createdBy: "user",
    timestamp: "2026-01-01T00:10:00.000Z",
  });

  const cancelled = cancelAgentTask(
    db,
    "agent-task-1",
    "2026-01-01T00:12:00.000Z",
    "User cancelled.",
  );

  expect(cancelled.status).toBe("cancelled");
  expect(cancelled.diagnostic).toBe("User cancelled.");
  expect(
    createGraphManager(db)
      .listObjects()
      .map((object) => object.id),
  ).toEqual(["agent-task-1", "task-1", "workspace-1"]);
});
