import type {
  CanvasAgentTaskRecord,
  CanvasObjectKind,
  CanvasObjectRecord,
  CanvasPresentationRecord,
  CanvasProposalObjectPatch,
  CanvasProposalRecord,
  CanvasProposalRelationPatch,
  CanvasRelationKind,
  ResolvedCanvasContextScope,
} from "@agent-canvas/shared";
import { stableId } from "../system/ids";
import { objectRecord, stringFromRecord } from "../system/records";
import type { CanvasStoreDatabase } from "./canvas-store-database";
import { touchCanvas, touchCanvasesPresentingObject } from "./canvas-store-queries";
import { buildContextPackage, resolveContextScope } from "./context-packages";
import { createGraphManager } from "./graph-manager";
import { agentTaskFromRow, proposalFromRow } from "./records";

export type CreateContextualAgentTaskInput = {
  id: string;
  objective: string;
  canvasId?: string;
  selectedObjectIds: string[];
  selectedPresentationIds?: string[];
  explicitExtraObjectIds?: string[];
  scopeKind?: ResolvedCanvasContextScope["kind"];
  permissions?: Record<string, unknown>;
  createdBy: string;
  timestamp: string;
};

export type RefreshContextualAgentTaskInput = {
  taskId: string;
  objective: string;
  canvasId?: string;
  selectedObjectIds: string[];
  selectedPresentationIds?: string[];
  explicitExtraObjectIds?: string[];
  scopeKind?: ResolvedCanvasContextScope["kind"];
  timestamp: string;
};

export type RunMockAgentTaskInput = {
  taskId: string;
  timestamp: string;
  proposalMode?: "none" | "one" | "many";
  canvasId?: string;
};

export type CreateHarnessProposalInput = {
  taskId: string;
  canvasId: string;
  output: string;
  timestamp: string;
};

type HarnessObjectPatch = Omit<CanvasProposalObjectPatch, "id" | "presentation"> & {
  ref: string;
};

type HarnessRelationPatch = Omit<CanvasProposalRelationPatch, "id">;

type HarnessProposalEnvelope = {
  summary: string;
  objectPatches: HarnessObjectPatch[];
  relationPatches: HarnessRelationPatch[];
  membershipPatches: HarnessRelationPatch[];
};

const harnessObjectKinds = new Set<CanvasObjectKind>([
  "session",
  "text",
  "image",
  "data",
  "report",
  "task",
  "agent_task",
  "host",
  "context",
  "workspace",
  "view",
  "instruction",
  "artifact",
  "source",
]);

const harnessRelationKinds = new Set<CanvasRelationKind>([
  "contains",
  "references",
  "produced",
  "uses",
  "derived_from",
  "depends_on",
  "blocks",
  "runs_on",
  "assigned_to",
]);

export function createContextualAgentTask(
  db: CanvasStoreDatabase,
  input: CreateContextualAgentTaskInput,
): CanvasAgentTaskRecord {
  const graph = createGraphManager(db);
  const scope = resolveContextScope(db, {
    canvasId: input.canvasId,
    selectedObjectIds: input.selectedObjectIds,
    selectedPresentationIds: input.selectedPresentationIds,
    explicitExtraObjectIds: input.explicitExtraObjectIds,
    scopeKind: input.scopeKind,
  });
  const contextPackageId = stableId(`context-package:${input.id}`);
  graph.createObject({
    id: input.id,
    kind: "agent_task",
    title: "Agent task",
    content: {
      type: "agent_task",
      kind: "agent_task",
      glyph: "✳",
      glyphColor: "#d8b4fe",
      tool: "agent",
      title: "Agent task",
      sub: input.objective,
      objective: input.objective,
    },
    metadata: { contextPackageId },
    createdBy: input.createdBy,
    timestamp: input.timestamp,
  });
  db.prepare(
    `
    INSERT INTO agent_tasks (
      id,
      workspace_id,
      scope_json,
      objective,
      status,
      context_package_id,
      agent_kind,
      permissions_json,
      created_by,
      created_at,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    input.id,
    scope.workspaceId ?? null,
    JSON.stringify(scope),
    input.objective,
    "building_context",
    contextPackageId,
    "unconfigured",
    input.permissions ? JSON.stringify(input.permissions) : null,
    input.createdBy,
    input.timestamp,
    input.timestamp,
  );
  buildContextPackage(db, {
    id: contextPackageId,
    objective: input.objective,
    scope,
    timestamp: input.timestamp,
  });
  updateAgentTaskStatus(db, input.id, "ready", input.timestamp);
  return getAgentTask(db, input.id)!;
}

export function refreshContextualAgentTask(
  db: CanvasStoreDatabase,
  input: RefreshContextualAgentTaskInput,
): CanvasAgentTaskRecord {
  const existing = getAgentTask(db, input.taskId);
  if (!existing) throw new Error(`Unknown agent task: ${input.taskId}`);
  const graph = createGraphManager(db);
  const scope = resolveContextScope(db, {
    canvasId: input.canvasId,
    selectedObjectIds: input.selectedObjectIds,
    selectedPresentationIds: input.selectedPresentationIds,
    explicitExtraObjectIds: input.explicitExtraObjectIds,
    scopeKind: input.scopeKind,
  });
  const contextPackageId = stableId(`context-package:${input.taskId}:${input.timestamp}`);
  buildContextPackage(db, {
    id: contextPackageId,
    objective: input.objective,
    scope,
    timestamp: input.timestamp,
  });
  db.prepare(
    `
    UPDATE agent_tasks
    SET scope_json = ?, objective = ?, status = ?, context_package_id = ?, diagnostic = NULL, updated_at = ?
    WHERE id = ?
  `,
  ).run(
    JSON.stringify(scope),
    input.objective,
    "ready",
    contextPackageId,
    input.timestamp,
    input.taskId,
  );
  const object = graph.getObject(input.taskId);
  if (object) {
    graph.updateObject({
      id: input.taskId,
      title: "Agent task",
      content: {
        ...objectRecord(object.content),
        type: "agent_task",
        kind: "agent_task",
        glyph: "✳",
        glyphColor: "#d8b4fe",
        tool: "agent",
        title: "Agent task",
        sub: input.objective,
        objective: input.objective,
      },
      metadata: { ...objectRecord(object.metadata), contextPackageId },
      timestamp: input.timestamp,
    });
    touchCanvasesPresentingObject(db, input.taskId, input.timestamp);
  }
  return getAgentTask(db, input.taskId)!;
}

export function getAgentTask(
  db: CanvasStoreDatabase,
  taskId: string,
): CanvasAgentTaskRecord | undefined {
  const row = db.prepare("SELECT * FROM agent_tasks WHERE id = ?").get(taskId);
  return row ? agentTaskFromRow(row as Record<string, unknown>) : undefined;
}

export function listProposalsForTask(
  db: CanvasStoreDatabase,
  taskId: string,
): CanvasProposalRecord[] {
  return db
    .prepare("SELECT * FROM proposals WHERE agent_task_id = ? ORDER BY created_at ASC, id ASC")
    .all(taskId)
    .map((row) => proposalFromRow(row as Record<string, unknown>));
}

export function getProposal(
  db: CanvasStoreDatabase,
  proposalId: string,
): CanvasProposalRecord | undefined {
  const row = db.prepare("SELECT * FROM proposals WHERE id = ?").get(proposalId);
  return row ? proposalFromRow(row as Record<string, unknown>) : undefined;
}

export function createHarnessProposal(
  db: CanvasStoreDatabase,
  input: CreateHarnessProposalInput,
): CanvasProposalRecord | undefined {
  const task = getAgentTask(db, input.taskId);
  if (!task) throw new Error(`Unknown agent task: ${input.taskId}`);
  const envelope = harnessProposalEnvelope(input.output);
  if (
    envelope.objectPatches.length === 0 &&
    envelope.relationPatches.length === 0 &&
    envelope.membershipPatches.length === 0
  ) {
    return undefined;
  }

  const graph = createGraphManager(db);
  const taskPresentation = graph
    .listPresentations(input.canvasId)
    .find(
      (presentation) => presentation.objectId === input.taskId && presentation.status === "visible",
    );
  if (!taskPresentation) throw new Error(`Agent task has no visible presentation: ${input.taskId}`);
  const objectIdByRef = new Map<string, string>();
  const occupiedPresentations = graph.listPresentations(input.canvasId).map((presentation) => ({
    x: presentation.x,
    y: presentation.y,
    width: presentation.width,
    // Collapsed cards can render taller than their persisted layout hint when
    // they include run state or session context. Reserve that visual footprint.
    height: Math.max(presentation.height, 180),
  }));
  const objectPatches = envelope.objectPatches.map((patch, index) => {
    const id = stableId(`harness-proposal-object:${input.taskId}:${input.timestamp}:${patch.ref}`);
    objectIdByRef.set(patch.ref, id);
    const width = 280;
    const height = 132;
    const x = taskPresentation.x + 320 + index * 32;
    const y = nextAvailableProposalY(
      occupiedPresentations,
      x,
      taskPresentation.y + index * 152,
      width,
      height,
    );
    occupiedPresentations.push({ x, y, width, height });
    return {
      id,
      kind: patch.kind,
      title: patch.title,
      content: patch.content,
      metadata: patch.metadata,
      presentation: {
        canvasId: input.canvasId,
        x,
        y,
        width,
        height,
      },
    } satisfies CanvasProposalObjectPatch;
  });
  const normalizeRelations = (
    patches: HarnessRelationPatch[],
    family: "relation" | "membership",
  ): CanvasProposalRelationPatch[] =>
    patches.map((patch, index) => ({
      id: stableId(`harness-proposal-${family}:${input.taskId}:${input.timestamp}:${index}`),
      sourceObjectId: resolveHarnessObjectRef(patch.sourceObjectId, objectIdByRef),
      targetObjectId: resolveHarnessObjectRef(patch.targetObjectId, objectIdByRef),
      kind: patch.kind,
      rationale: patch.rationale,
    }));
  const proposal: CanvasProposalRecord = {
    id: stableId(`harness-proposal:${input.taskId}:${input.timestamp}`),
    agentTaskId: input.taskId,
    status: "proposed",
    summary: envelope.summary,
    objectPatches,
    relationPatches: normalizeRelations(envelope.relationPatches, "relation"),
    membershipPatches: normalizeRelations(envelope.membershipPatches, "membership"),
    createdAt: input.timestamp,
  };
  insertProposal(db, proposal);
  return getProposal(db, proposal.id)!;
}

function nextAvailableProposalY(
  presentations: { x: number; y: number; width: number; height: number }[],
  x: number,
  desiredY: number,
  width: number,
  height: number,
) {
  const gap = 24;
  let y = desiredY;
  while (true) {
    const collisions = presentations.filter(
      (presentation) =>
        x < presentation.x + presentation.width + gap &&
        x + width + gap > presentation.x &&
        y < presentation.y + presentation.height + gap &&
        y + height + gap > presentation.y,
    );
    if (collisions.length === 0) return y;
    y = Math.max(...collisions.map((presentation) => presentation.y + presentation.height + gap));
  }
}

export function runMockAgentTask(
  db: CanvasStoreDatabase,
  input: RunMockAgentTaskInput,
): { task: CanvasAgentTaskRecord; proposals: CanvasProposalRecord[] } {
  const task = getAgentTask(db, input.taskId);
  if (!task) throw new Error(`Unknown agent task: ${input.taskId}`);
  if (task.status === "cancelled" || task.status === "archived") {
    throw new Error(`Agent task cannot run from status: ${task.status}`);
  }
  updateAgentTaskStatus(db, task.id, "running", input.timestamp);

  try {
    const proposalCount = input.proposalMode === "many" ? 2 : input.proposalMode === "none" ? 0 : 1;
    const proposals: CanvasProposalRecord[] = [];
    for (let index = 0; index < proposalCount; index += 1) {
      proposals.push(createMockProposal(db, task, index, input.timestamp, input.canvasId));
    }
    updateAgentTaskStatus(db, task.id, "completed", input.timestamp);
    return { task: getAgentTask(db, task.id)!, proposals };
  } catch (error) {
    updateAgentTaskStatus(db, task.id, "failed", input.timestamp, errorMessage(error));
    throw error;
  }
}

export function rejectProposal(
  db: CanvasStoreDatabase,
  proposalId: string,
  timestamp: string,
): CanvasProposalRecord {
  const proposal = getProposal(db, proposalId);
  if (!proposal) throw new Error(`Unknown proposal: ${proposalId}`);
  if (proposal.status !== "proposed") {
    throw new Error(`Proposal is not reviewable: ${proposal.status}`);
  }
  db.prepare("UPDATE proposals SET status = ?, reviewed_at = ? WHERE id = ?").run(
    "rejected",
    timestamp,
    proposalId,
  );
  return getProposal(db, proposalId)!;
}

export function commitProposal(
  db: CanvasStoreDatabase,
  proposalId: string,
  timestamp: string,
): CanvasProposalRecord {
  const proposal = getProposal(db, proposalId);
  if (!proposal) throw new Error(`Unknown proposal: ${proposalId}`);
  if (proposal.status !== "proposed")
    throw new Error(`Proposal is not reviewable: ${proposal.status}`);
  const task = getAgentTask(db, proposal.agentTaskId);
  if (!task) throw new Error(`Unknown agent task for proposal: ${proposal.agentTaskId}`);
  const graph = createGraphManager(db);
  const results: NonNullable<CanvasProposalRecord["patchResults"]> = [];
  const failedObjectPatchIds = new Set<string>();

  for (const patch of proposal.objectPatches) {
    try {
      commitPatch(db, () => {
        graph.createObject({
          id: patch.id,
          kind: patch.kind,
          title: patch.title,
          content: patch.content,
          metadata: { ...patch.metadata, agentTaskId: task.id },
          createdBy: "agent",
          timestamp,
        });
        if (patch.presentation) {
          graph.createPresentation({
            id: stableId(`proposal-presentation:${proposal.id}:${patch.id}`),
            objectId: patch.id,
            kind: "card",
            createdBy: "agent",
            timestamp,
            ...patch.presentation,
          });
        }
        graph.createRelation({
          id: stableId(`agent-task:${task.id}:produced:${patch.id}`),
          sourceObjectId: task.id,
          targetObjectId: patch.id,
          kind: "produced",
          status: "confirmed",
          origin: "agent",
          createdBy: "agent",
          timestamp,
          rationale: proposal.summary,
        });
      });
      results.push({ patchId: patch.id, status: "accepted" });
    } catch (error) {
      failedObjectPatchIds.add(patch.id);
      results.push({ patchId: patch.id, status: "failed", reason: errorMessage(error) });
    }
  }

  for (const patch of [...proposal.relationPatches, ...proposal.membershipPatches]) {
    try {
      if (
        failedObjectPatchIds.has(patch.sourceObjectId) ||
        failedObjectPatchIds.has(patch.targetObjectId)
      ) {
        throw new Error("Relation depends on a failed object patch.");
      }
      commitPatch(db, () => {
        graph.createRelation({
          id: patch.id,
          sourceObjectId: patch.sourceObjectId,
          targetObjectId: patch.targetObjectId,
          kind: patch.kind,
          status: "confirmed",
          origin: "agent",
          createdBy: "agent",
          timestamp,
          rationale: patch.rationale ?? proposal.summary,
          metadata: { agentTaskId: task.id },
        });
      });
      results.push({ patchId: patch.id, status: "accepted" });
    } catch (error) {
      results.push({ patchId: patch.id, status: "failed", reason: errorMessage(error) });
    }
  }

  const accepted = results.filter((result) => result.status === "accepted").length;
  const failed = results.length - accepted;
  const status = failed === 0 ? "accepted" : accepted === 0 ? "rejected" : "partially_accepted";
  if (accepted > 0) {
    for (const affectedCanvasId of proposalCanvasIds(graph, task.id, proposal)) {
      touchCanvas(db, affectedCanvasId, timestamp);
    }
  }
  db.prepare(
    "UPDATE proposals SET status = ?, patch_results_json = ?, reviewed_at = ? WHERE id = ?",
  ).run(status, JSON.stringify(results), timestamp, proposalId);
  return getProposal(db, proposalId)!;
}

export function listProposalCanvasIds(db: CanvasStoreDatabase, proposalId: string) {
  const proposal = getProposal(db, proposalId);
  if (!proposal) return [];
  return [...proposalCanvasIds(createGraphManager(db), proposal.agentTaskId, proposal)].sort();
}

function proposalCanvasIds(
  graph: ReturnType<typeof createGraphManager>,
  taskId: string,
  proposal: CanvasProposalRecord,
) {
  const affectedObjectIds = new Set([
    taskId,
    ...proposal.objectPatches.map((patch) => patch.id),
    ...proposal.relationPatches.flatMap((patch) => [patch.sourceObjectId, patch.targetObjectId]),
    ...proposal.membershipPatches.flatMap((patch) => [patch.sourceObjectId, patch.targetObjectId]),
  ]);
  const affectedCanvasIds = new Set(
    graph
      .listPresentations()
      .filter((presentation) =>
        presentation.objectId ? affectedObjectIds.has(presentation.objectId) : false,
      )
      .map((presentation) => presentation.canvasId),
  );
  for (const patch of proposal.objectPatches) {
    if (patch.presentation) affectedCanvasIds.add(patch.presentation.canvasId);
  }
  return affectedCanvasIds;
}

function commitPatch(db: CanvasStoreDatabase, apply: () => void) {
  db.prepare("SAVEPOINT canvas_proposal_patch").run();
  try {
    apply();
    db.prepare("RELEASE SAVEPOINT canvas_proposal_patch").run();
  } catch (error) {
    db.prepare("ROLLBACK TO SAVEPOINT canvas_proposal_patch").run();
    db.prepare("RELEASE SAVEPOINT canvas_proposal_patch").run();
    throw error;
  }
}

export function cancelAgentTask(
  db: CanvasStoreDatabase,
  taskId: string,
  timestamp: string,
  diagnostic?: string,
): CanvasAgentTaskRecord {
  updateAgentTaskStatus(db, taskId, "cancelled", timestamp, diagnostic);
  return getAgentTask(db, taskId)!;
}

function createMockProposal(
  db: CanvasStoreDatabase,
  task: CanvasAgentTaskRecord,
  index: number,
  timestamp: string,
  canvasId?: string,
) {
  const imageRefinementProposal = createImagePromptRefinementProposal(
    db,
    task,
    index,
    timestamp,
    canvasId,
  );
  if (imageRefinementProposal) return imageRefinementProposal;

  const selectedObjectId = task.scope.selectedObjectIds[0];
  const objectId = stableId(`mock-agent-output:${task.id}:${index}`);
  const objectPatches: CanvasProposalObjectPatch[] = [
    {
      id: objectId,
      kind: "task",
      title: index === 0 ? "Mock agent next step" : "Mock agent follow-up",
      content: {
        summary: `Mock output for: ${task.objective}`,
        selectedObjectIds: task.scope.selectedObjectIds,
      },
      metadata: { primary: index === 0 },
      presentation: canvasId
        ? { canvasId, x: 120 + index * 280, y: 120 + index * 80, width: 260, height: 116 }
        : undefined,
    },
  ];
  const relationPatches: CanvasProposalRelationPatch[] = selectedObjectId
    ? [
        {
          id: stableId(`mock-agent-relation:${task.id}:${index}`),
          sourceObjectId: selectedObjectId,
          targetObjectId: objectId,
          kind: "produced",
          rationale: "Mock agent proposed this output from the selected context.",
        },
      ]
    : [];
  const proposal: CanvasProposalRecord = {
    id: stableId(`mock-agent-proposal:${task.id}:${index}`),
    agentTaskId: task.id,
    status: "proposed",
    summary: `Mock agent proposal ${index + 1} for ${task.objective}`,
    objectPatches,
    relationPatches,
    membershipPatches: [],
    createdAt: timestamp,
  };
  insertProposal(db, proposal);
  return getProposal(db, proposal.id)!;
}

function createImagePromptRefinementProposal(
  db: CanvasStoreDatabase,
  task: CanvasAgentTaskRecord,
  index: number,
  timestamp: string,
  canvasId?: string,
) {
  if (index !== 0 || !canvasId || !isImagePromptRefinementObjective(task.objective)) {
    return undefined;
  }
  const graph = createGraphManager(db);
  const selectedObjectId = task.scope.selectedObjectIds[0];
  if (!selectedObjectId) return undefined;
  const selectedObject = graph.getObject(selectedObjectId);
  if (!selectedObject || selectedObject.kind !== "image") return undefined;

  const selectedContent = objectRecord(selectedObject.content);
  const selectedIsGeneratedImage = Boolean(stringFromRecord(selectedContent, "imageDataUrl"));
  const evidenceImageObjectIds = selectedIsGeneratedImage ? [selectedObject.id] : [];
  const sourcePrompt = selectedIsGeneratedImage
    ? sourcePromptForGeneratedImage(graph, selectedObject.id)
    : selectedObject;
  if (!sourcePrompt) return undefined;
  const sourcePresentation = graph
    .listPresentations(canvasId)
    .find((presentation) => presentation.objectId === sourcePrompt.id);
  if (!sourcePresentation) return undefined;

  const sourceContent = objectRecord(sourcePrompt.content);
  const sourceMetadata = objectRecord(sourcePrompt.metadata);
  const basePrompt =
    stringFromRecord(sourceContent, "prompt") ||
    stringFromRecord(sourceContent, "sub") ||
    stringFromRecord(sourceContent, "body") ||
    sourcePrompt.title ||
    "";
  const proposedPrompt = refinedPromptText(basePrompt, task.objective);
  const objectId = stableId(`image-refinement-prompt:${task.id}:${index}`);
  const presentationY = nextAvailablePresentationY(
    graph.listPresentations(canvasId),
    sourcePresentation.x,
    sourcePresentation.y + 220,
    280,
    132,
  );
  const imageMetadata = {
    imageModel:
      stringFromRecord(sourceMetadata, "imageModel") ||
      stringFromRecord(sourceContent, "imageModel") ||
      "bytedance-seed/seedream-4.5",
    resolution:
      stringFromRecord(sourceMetadata, "resolution") ||
      stringFromRecord(sourceContent, "resolution") ||
      "2K",
    aspectRatio:
      stringFromRecord(sourceMetadata, "aspectRatio") ||
      stringFromRecord(sourceContent, "aspectRatio") ||
      "1:1",
    n: typeof sourceMetadata.n === "number" ? sourceMetadata.n : 1,
  };

  const objectPatches: CanvasProposalObjectPatch[] = [
    {
      id: objectId,
      kind: "image",
      title: "Refined prompt",
      content: {
        type: "image",
        kind: "image",
        glyph: "◆",
        glyphColor: "#e08aa7",
        tool: "image-gen",
        title: "Refined prompt",
        sub: proposedPrompt,
        prompt: proposedPrompt,
        ...imageMetadata,
      },
      metadata: {
        ...imageMetadata,
        agentTaskId: task.id,
        sourcePromptObjectId: sourcePrompt.id,
        evidenceImageObjectIds,
        userGuidance: task.objective,
      },
      presentation: {
        canvasId,
        x: sourcePresentation.x,
        y: presentationY,
        width: 280,
        height: 132,
      },
    },
  ];
  const relationPatches: CanvasProposalRelationPatch[] = [
    {
      id: stableId(`image-refinement-derived:${objectId}:${sourcePrompt.id}`),
      sourceObjectId: objectId,
      targetObjectId: sourcePrompt.id,
      kind: "derived_from",
      rationale: "Refined image prompt was derived from the source prompt.",
    },
    ...evidenceImageObjectIds.map((imageObjectId) => ({
      id: stableId(`image-refinement-reference:${objectId}:${imageObjectId}`),
      sourceObjectId: objectId,
      targetObjectId: imageObjectId,
      kind: "references" as const,
      rationale: "Generated image result was used as evidence for prompt refinement.",
    })),
  ];
  const proposal: CanvasProposalRecord = {
    id: stableId(`mock-agent-proposal:${task.id}:${index}`),
    agentTaskId: task.id,
    status: "proposed",
    summary: "Refined prompt",
    objectPatches,
    relationPatches,
    membershipPatches: [],
    createdAt: timestamp,
  };
  insertProposal(db, proposal);
  return getProposal(db, proposal.id)!;
}

function isImagePromptRefinementObjective(objective: string) {
  const normalized = objective.toLowerCase();
  return (
    normalized.includes("refine") && normalized.includes("prompt") && normalized.includes("image")
  );
}

function sourcePromptForGeneratedImage(
  graph: ReturnType<typeof createGraphManager>,
  imageObjectId: string,
): CanvasObjectRecord | undefined {
  for (const relation of graph.listRelations()) {
    if (relation.targetObjectId !== imageObjectId) continue;
    if (relation.kind !== "produced") continue;
    if (relation.status === "archived" || relation.status === "rejected") continue;
    const source = graph.getObject(relation.sourceObjectId);
    if (
      source?.kind === "image" &&
      !stringFromRecord(objectRecord(source.content), "imageDataUrl")
    ) {
      return source;
    }
  }
  return undefined;
}

function refinedPromptText(basePrompt: string, guidance: string) {
  const prompt = basePrompt.trim() || "A carefully composed image";
  return [
    prompt,
    "Refine with clearer subject hierarchy, specific visual details, deliberate lighting, coherent composition, and a production-ready finish.",
    `User guidance: ${guidance.trim()}`,
  ].join("\n\n");
}

function nextAvailablePresentationY(
  presentations: CanvasPresentationRecord[],
  x: number,
  desiredY: number,
  width: number,
  height: number,
) {
  const gap = 24;
  let y = desiredY;
  while (
    presentations.some((presentation) =>
      rectanglesOverlap(
        { x, y, width, height },
        {
          x: presentation.x,
          y: presentation.y,
          width: presentation.width,
          height: Math.max(presentation.height, 220),
        },
      ),
    )
  ) {
    y += height + gap;
  }
  return y;
}

function rectanglesOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

export function updateAgentTaskStatus(
  db: CanvasStoreDatabase,
  taskId: string,
  status: CanvasAgentTaskRecord["status"],
  timestamp: string,
  diagnostic?: string,
) {
  db.prepare("UPDATE agent_tasks SET status = ?, updated_at = ?, diagnostic = ? WHERE id = ?").run(
    status,
    timestamp,
    diagnostic ?? null,
    taskId,
  );
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function insertProposal(db: CanvasStoreDatabase, proposal: CanvasProposalRecord) {
  db.prepare(
    `
    INSERT INTO proposals (
      id,
      agent_task_id,
      status,
      summary,
      object_patches_json,
      relation_patches_json,
      membership_patches_json,
      presentation_hints_json,
      created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    proposal.id,
    proposal.agentTaskId,
    proposal.status,
    proposal.summary,
    JSON.stringify(proposal.objectPatches),
    JSON.stringify(proposal.relationPatches),
    JSON.stringify(proposal.membershipPatches),
    proposal.presentationHints ? JSON.stringify(proposal.presentationHints) : null,
    proposal.createdAt,
  );
}

function harnessProposalEnvelope(output: string): HarnessProposalEnvelope {
  const firstBrace = output.indexOf("{");
  const lastBrace = output.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace < firstBrace) {
    throw new Error("Harness output did not contain a JSON proposal envelope.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.slice(firstBrace, lastBrace + 1));
  } catch (error) {
    throw new Error(`Harness proposal envelope was not valid JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  const envelope = requiredRecord(parsed, "proposal envelope");
  const summary = requiredString(envelope.summary, "summary");
  const objectPatches = requiredArray(envelope.objectPatches, "objectPatches").map(
    (value, index): HarnessObjectPatch => {
      const patch = requiredRecord(value, `objectPatches[${index}]`);
      const kind = requiredString(patch.kind, `objectPatches[${index}].kind`);
      if (!harnessObjectKinds.has(kind as CanvasObjectKind)) {
        throw new Error(`Unsupported canvas object kind: ${kind}`);
      }
      return {
        ref: requiredString(patch.ref, `objectPatches[${index}].ref`),
        kind: kind as CanvasObjectKind,
        title: optionalString(patch.title, `objectPatches[${index}].title`),
        content: optionalRecord(patch.content, `objectPatches[${index}].content`),
        metadata: optionalRecord(patch.metadata, `objectPatches[${index}].metadata`),
      };
    },
  );
  const refs = new Set<string>();
  for (const patch of objectPatches) {
    if (refs.has(patch.ref)) throw new Error(`Duplicate harness object ref: ${patch.ref}`);
    refs.add(patch.ref);
  }
  return {
    summary,
    objectPatches,
    relationPatches: harnessRelations(envelope.relationPatches, "relationPatches"),
    membershipPatches: harnessRelations(envelope.membershipPatches, "membershipPatches"),
  };
}

function harnessRelations(value: unknown, label: string): HarnessRelationPatch[] {
  return requiredArray(value, label).map((candidate, index) => {
    const patch = requiredRecord(candidate, `${label}[${index}]`);
    const kind = requiredString(patch.kind, `${label}[${index}].kind`);
    if (!harnessRelationKinds.has(kind as CanvasRelationKind)) {
      throw new Error(`Unsupported canvas relation kind: ${kind}`);
    }
    return {
      sourceObjectId: requiredString(patch.sourceObjectId, `${label}[${index}].sourceObjectId`),
      targetObjectId: requiredString(patch.targetObjectId, `${label}[${index}].targetObjectId`),
      kind: kind as CanvasRelationKind,
      rationale: optionalString(patch.rationale, `${label}[${index}].rationale`),
    };
  });
}

function resolveHarnessObjectRef(value: string, objectIdByRef: Map<string, string>) {
  if (!value.startsWith("$")) return value;
  const id = objectIdByRef.get(value.slice(1));
  if (!id) throw new Error(`Unknown harness object ref: ${value}`);
  return id;
}

function requiredRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function optionalRecord(value: unknown, label: string) {
  if (value === undefined || value === null) return undefined;
  return requiredRecord(value, label);
}

function requiredArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
  return value;
}

function requiredString(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a string.`);
  return value.trim();
}

function optionalString(value: unknown, label: string) {
  if (value === undefined || value === null) return undefined;
  return requiredString(value, label);
}
