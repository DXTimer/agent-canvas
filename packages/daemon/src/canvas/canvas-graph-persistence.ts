import type {
  CanvasLinkKind,
  CanvasRelationKind,
  CanvasRelationRecord,
  SaveCanvasGraphRequest,
} from "@agent-canvas/shared";
import type { CanvasStoreDatabase } from "./canvas-store-database";
import { httpError } from "../http";
import {
  canvasIdsPresentingObject,
  listCanvasFrames,
  listCanvasLinks,
  listCanvasNodes,
  touchCanvas,
} from "./canvas-store-queries";
import { createGraphManager } from "./graph-manager";

export function saveCanvasGraph(
  db: CanvasStoreDatabase,
  canvasId: string,
  request: SaveCanvasGraphRequest,
  timestamp: string,
) {
  db.prepare("SAVEPOINT canvas_graph_save").run();
  try {
    const result = saveCanvasGraphTransaction(db, canvasId, request, timestamp);
    db.prepare("RELEASE SAVEPOINT canvas_graph_save").run();
    return result;
  } catch (error) {
    db.prepare("ROLLBACK TO SAVEPOINT canvas_graph_save").run();
    db.prepare("RELEASE SAVEPOINT canvas_graph_save").run();
    throw error;
  }
}

function saveCanvasGraphTransaction(
  db: CanvasStoreDatabase,
  canvasId: string,
  request: SaveCanvasGraphRequest,
  timestamp: string,
) {
  if (request.canvasId !== canvasId) {
    throw httpError(400, "Canvas graph body does not match the requested canvas.");
  }
  const canvas = db.prepare("SELECT id, revision FROM canvases WHERE id = ?").get(canvasId) as
    | { id: string; revision: number }
    | undefined;
  if (!canvas) {
    throw httpError(404, `Unknown canvas: ${canvasId}`);
  }
  const revision = Number(canvas.revision ?? 0);
  if (request.expectedRevision !== undefined && request.expectedRevision !== revision) {
    throw httpError(
      409,
      `Canvas graph revision conflict: expected ${request.expectedRevision}, current ${revision}.`,
    );
  }
  const graph = createGraphManager(db);
  const affectedCanvasIds = new Set([canvasId]);
  const visibleLinkIds = new Set(listCanvasLinks(db, canvasId).map((link) => link.id));

  for (const nodeId of request.deletes?.nodes ?? []) {
    const presentation = graph.getPresentation(nodeId);
    if (presentation && presentation.canvasId !== canvasId) {
      throw httpError(409, `Canvas node does not belong to ${canvasId}: ${nodeId}`);
    }
    if (presentation?.canvasId === canvasId) graph.deletePresentation(nodeId);
  }
  for (const linkId of request.deletes?.links ?? []) {
    const edge = graph.getEdgePresentation(linkId);
    const relation = graph.getRelation(
      edge?.relationId ?? relationIdFromCanvasLinkId(graph, linkId),
    );
    if (relation && !visibleLinkIds.has(linkId)) {
      throw httpError(409, `Canvas link does not belong to ${canvasId}: ${linkId}`);
    }
    if (relation) {
      addRelationCanvasIds(db, affectedCanvasIds, relation);
      if (edge) graph.deleteEdgePresentation(edge.id);
      const remainingEdges = graph
        .listEdgePresentations()
        .filter(
          (candidate) =>
            candidate.relationId === relation.id &&
            candidate.status === "visible" &&
            candidate.id !== edge?.id,
        );
      if (remainingEdges.length === 0) {
        graph.updateRelation({ id: relation.id, status: "archived", timestamp });
      }
    }
  }
  for (const frameId of request.deletes?.frames ?? []) {
    const presentation = graph.getPresentation(frameId);
    if (presentation && presentation.canvasId !== canvasId) {
      throw httpError(409, `Canvas frame does not belong to ${canvasId}: ${frameId}`);
    }
    if (presentation?.canvasId === canvasId) graph.deletePresentation(frameId);
  }
  for (const node of request.nodes ?? []) {
    if (node.canvasId !== canvasId) {
      throw httpError(400, `Canvas node body does not match ${canvasId}: ${node.id}`);
    }
    const existingPresentation = graph.getPresentation(node.id);
    if (existingPresentation && existingPresentation.canvasId !== canvasId) {
      throw httpError(409, `Canvas node id is already used by another canvas: ${node.id}`);
    }
    if (!existingPresentation && graph.getObject(node.id)) {
      throw httpError(409, `Canvas node id is already used by a durable object: ${node.id}`);
    }
    const objectId = existingPresentation?.objectId ?? node.id;
    if (graph.getObject(objectId)) {
      addObjectCanvasIds(db, affectedCanvasIds, objectId);
      graph.updateObject({
        id: objectId,
        kind: node.nodeType,
        referencedRecordKind: node.referencedRecordId ? node.nodeType : null,
        referencedRecordId: node.referencedRecordId ?? null,
        content: node.content ?? null,
        metadata: node.metadata ?? null,
        status: "active",
        timestamp,
      });
    } else {
      graph.createObject({
        id: objectId,
        kind: node.nodeType,
        referencedRecordKind: node.referencedRecordId ? node.nodeType : undefined,
        referencedRecordId: node.referencedRecordId,
        content: node.content,
        metadata: node.metadata,
        createdBy: "user",
        timestamp,
      });
    }

    if (existingPresentation) {
      graph.updatePresentation({
        id: node.id,
        canvasId,
        objectId,
        kind: "card",
        x: node.x,
        y: node.y,
        width: node.width,
        height: node.height,
        status: "visible",
        timestamp,
      });
    } else {
      graph.createPresentation({
        id: node.id,
        canvasId,
        objectId,
        kind: "card",
        x: node.x,
        y: node.y,
        width: node.width,
        height: node.height,
        createdBy: "user",
        timestamp,
      });
    }
  }
  for (const link of request.links ?? []) {
    if (link.canvasId !== canvasId) {
      throw httpError(400, `Canvas link body does not match ${canvasId}: ${link.id}`);
    }
    const relationInput = relationInputFromCanvasLink(
      graph,
      canvasId,
      link.id,
      link.from,
      link.to,
      link.kind,
    );
    const existing = graph.getRelation(relationInput.id);
    const existingEdge = graph.getEdgePresentation(link.id);
    addRelationCanvasIds(db, affectedCanvasIds, relationInput);
    const metadata = {
      ...(existing?.metadata ?? {}),
      legacyPort: link.port,
      legacyKind: link.kind,
      ...(link.style ? { visualStyle: link.style } : {}),
      ...(link.routing ? { visualRouting: link.routing } : {}),
    };
    if (existing) {
      graph.updateRelation({
        ...relationInput,
        status: "confirmed",
        origin: existing.origin,
        metadata,
        timestamp,
      });
    } else {
      graph.createRelation({
        ...relationInput,
        status: "confirmed",
        origin: "user",
        metadata,
        createdBy: "user",
        timestamp,
        createEdgePresentations: false,
      });
    }
    if (existingEdge) {
      graph.updateEdgePresentation({
        id: existingEdge.id,
        relationId: relationInput.id,
        sourcePresentationId: link.from,
        targetPresentationId: link.to,
        port: link.port,
        style: link.style ?? "solid",
        routing: link.routing ?? "arc",
        status: "visible",
        timestamp,
      });
    } else {
      graph.createEdgePresentation({
        id: link.id,
        canvasId,
        relationId: relationInput.id,
        sourcePresentationId: link.from,
        targetPresentationId: link.to,
        port: link.port,
        style: link.style,
        routing: link.routing,
        createdBy: "user",
        timestamp,
      });
    }
  }
  for (const frame of request.frames ?? []) {
    if (frame.canvasId !== canvasId) {
      throw httpError(400, `Canvas frame body does not match ${canvasId}: ${frame.id}`);
    }
    const existingFrame = graph.getPresentation(frame.id);
    if (existingFrame && existingFrame.canvasId !== canvasId) {
      throw httpError(409, `Canvas frame id is already used by another canvas: ${frame.id}`);
    }
    const objectId = frame.objectId ?? existingFrame?.objectId ?? null;
    if (existingFrame) {
      graph.updatePresentation({
        id: frame.id,
        canvasId,
        objectId,
        kind: "frame",
        x: frame.x,
        y: frame.y,
        width: frame.width,
        height: frame.height,
        title: frame.title,
        color: frame.color,
        status: "visible",
        timestamp,
      });
    } else {
      graph.createPresentation({
        id: frame.id,
        canvasId,
        objectId: objectId ?? undefined,
        kind: "frame",
        x: frame.x,
        y: frame.y,
        width: frame.width,
        height: frame.height,
        title: frame.title,
        color: frame.color,
        createdBy: "user",
        timestamp,
      });
    }
  }
  const nextRevision = revision + 1;
  for (const affectedCanvasId of affectedCanvasIds) {
    if (affectedCanvasId !== canvasId) touchCanvas(db, affectedCanvasId, timestamp);
  }
  db.prepare("UPDATE canvases SET updated_at = ?, revision = ? WHERE id = ?").run(
    timestamp,
    nextRevision,
    canvasId,
  );
  return {
    canvasId,
    revision: nextRevision,
    nodes: listCanvasNodes(db).filter((node) => node.canvasId === canvasId),
    links: listCanvasLinks(db, canvasId),
    frames: listCanvasFrames(db, canvasId),
  };
}

function addObjectCanvasIds(db: CanvasStoreDatabase, canvasIds: Set<string>, objectId: string) {
  for (const presentedCanvasId of canvasIdsPresentingObject(db, objectId)) {
    canvasIds.add(presentedCanvasId);
  }
}

function addRelationCanvasIds(
  db: CanvasStoreDatabase,
  canvasIds: Set<string>,
  relation: Pick<CanvasRelationRecord, "sourceObjectId" | "targetObjectId">,
) {
  const sourceCanvasIds = new Set(canvasIdsPresentingObject(db, relation.sourceObjectId));
  for (const targetCanvasId of canvasIdsPresentingObject(db, relation.targetObjectId)) {
    if (sourceCanvasIds.has(targetCanvasId)) canvasIds.add(targetCanvasId);
  }
}

function relationInputFromCanvasLink(
  graph: ReturnType<typeof createGraphManager>,
  canvasId: string,
  id: string,
  fromPresentationId: string,
  toPresentationId: string,
  kind: CanvasLinkKind,
): Pick<CanvasRelationRecord, "id" | "sourceObjectId" | "targetObjectId" | "kind"> {
  const fromPresentation = graph.getPresentation(fromPresentationId);
  const toPresentation = graph.getPresentation(toPresentationId);
  if (!fromPresentation?.objectId) {
    throw httpError(400, `Canvas link source has no durable object: ${fromPresentationId}`);
  }
  if (!toPresentation?.objectId) {
    throw httpError(400, `Canvas link target has no durable object: ${toPresentationId}`);
  }
  if (fromPresentation.canvasId !== canvasId || toPresentation.canvasId !== canvasId) {
    throw httpError(409, "Canvas links cannot connect presentations from another canvas.");
  }
  const relationKind = relationKindFromCanvasLinkKind(kind);
  const isReverseVisual =
    relationKind === "contains" ||
    relationKind === "uses" ||
    relationKind === "derived_from" ||
    relationKind === "references";
  return {
    id: relationIdFromCanvasLinkId(graph, id),
    sourceObjectId: isReverseVisual ? toPresentation.objectId : fromPresentation.objectId,
    targetObjectId: isReverseVisual ? fromPresentation.objectId : toPresentation.objectId,
    kind: relationKind,
  };
}

function relationKindFromCanvasLinkKind(kind: CanvasLinkKind): CanvasRelationKind {
  switch (kind) {
    case "spawned":
      return "produced";
    case "follows_up":
      return "derived_from";
    case "belongs_to":
      return "contains";
    case "uses":
    case "depends_on":
    case "produced":
    case "blocks":
    case "references":
    case "runs_on":
      return kind;
  }
}

function relationIdFromCanvasLinkId(graph: ReturnType<typeof createGraphManager>, id: string) {
  const edge = graph.getEdgePresentation(id);
  if (edge) return edge.relationId;
  if (graph.getRelation(id)) return id;
  if (id.startsWith("presentation-link:")) {
    const encodedRelationId = id.split(":")[1];
    if (encodedRelationId) {
      const relationId = decodeURIComponent(encodedRelationId);
      if (graph.getRelation(relationId)) return relationId;
    }
  }
  // Compatibility for projected link ids emitted before the unambiguous
  // presentation-link encoding was introduced.
  const projectedRelationId = graph
    .listRelations()
    .map((relation) => relation.id)
    .filter((relationId) => id.startsWith(`${relationId}:`))
    .sort((left, right) => right.length - left.length)[0];
  return projectedRelationId ?? id;
}
