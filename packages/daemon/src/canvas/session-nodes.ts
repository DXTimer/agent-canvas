import { randomUUID } from "node:crypto";
import type { CanvasNodeRecord, SessionRecord, StartSessionRequest } from "@agent-canvas/shared";
import { stableId } from "../system/ids";
import { touchCanvas } from "./canvas-store-queries";
import { createGraphManager } from "./graph-manager";

type SessionNodeStatement = {
  all<T = Record<string, never>>(...params: unknown[]): T[];
  get<T = Record<string, never>>(...params: unknown[]): T;
  run(...params: unknown[]): unknown;
};

type SessionNodeDatabase = {
  prepare(sql: string): SessionNodeStatement;
};

type SourceCanvas = NonNullable<StartSessionRequest["sourceCanvas"]>;

type SessionCanvasNodeOptions = {
  db: SessionNodeDatabase;
  defaultCanvasId: string;
  session: SessionRecord;
  sourceCanvas?: StartSessionRequest["sourceCanvas"];
  liveCapabilities?: StartSessionRequest["liveCapabilities"];
  listCanvasNodes: () => CanvasNodeRecord[];
  emitCanvasDelta: (canvasId: string) => void;
};

type SessionCanvasForkLinkOptions = {
  db: SessionNodeDatabase;
  parentSessionId: string;
  childNode: CanvasNodeRecord;
  listCanvasNodes: () => CanvasNodeRecord[];
  emitCanvasDelta: (canvasId: string) => void;
};

export function createSessionCanvasNode({
  db,
  defaultCanvasId,
  session,
  sourceCanvas,
  liveCapabilities,
  listCanvasNodes,
  emitCanvasDelta,
}: SessionCanvasNodeOptions): CanvasNodeRecord {
  const graph = createGraphManager(db);
  const existing = listCanvasNodes().find((node) => node.referencedRecordId === session.id);
  if (existing) {
    return existing;
  }

  const index = graph
    .listPresentations()
    .filter((presentation) => presentation.status === "visible").length;
  const sourceNode = sourceCanvas
    ? listCanvasNodes().find(
        (candidate) =>
          candidate.canvasId === sourceCanvas.canvasId &&
          candidate.id === sourceCanvas.sourceNodeId,
      )
    : undefined;
  const node: CanvasNodeRecord & { referencedRecordId: string } = {
    id: randomUUID(),
    canvasId: sourceCanvas?.canvasId ?? defaultCanvasId,
    nodeType: "session",
    referencedRecordId: session.id,
    x: sourceNode ? sourceNode.x + 320 : 440 + (index % 3) * 300,
    y: sourceNode ? sourceNode.y + 24 : 96 + Math.floor(index / 3) * 190,
    width: 260,
    height: 132,
    metadata: {
      hostId: session.hostId,
      contextId: session.contextId,
      contextMode: session.contextMode,
      liveSourceInstanceIds: [
        ...new Set((liveCapabilities ?? []).map((capability) => capability.integrationInstanceId)),
      ],
      sourceCanvas: sourceCanvas
        ? {
            canvasId: sourceCanvas.canvasId,
            sourceNodeId: sourceCanvas.sourceNodeId,
            composedNodeIds: sourceCanvas.composedNodeIds,
          }
        : undefined,
    },
  };

  graph.createObject({
    id: node.id,
    kind: node.nodeType,
    referencedRecordKind: "session",
    referencedRecordId: node.referencedRecordId,
    metadata: node.metadata,
    createdBy: "system",
    timestamp: session.createdAt,
  });
  graph.createPresentation({
    id: node.id,
    canvasId: node.canvasId,
    objectId: node.id,
    kind: "card",
    x: node.x,
    y: node.y,
    width: node.width,
    height: node.height,
    createdBy: "system",
    timestamp: session.createdAt,
  });

  if (sourceCanvas) {
    createSessionLineageLinks({
      db,
      sessionNode: node,
      sourceCanvas,
      listCanvasNodes,
      emitCanvasDelta,
    });
  }

  touchCanvas(db, node.canvasId, session.createdAt);

  return node;
}

export function findSessionCanvasNode(nodes: CanvasNodeRecord[], sessionId: string) {
  return nodes.find((node) => node.nodeType === "session" && node.referencedRecordId === sessionId);
}

export function createSessionCanvasForkLink({
  db,
  parentSessionId,
  childNode,
  listCanvasNodes,
  emitCanvasDelta,
}: SessionCanvasForkLinkOptions) {
  const graph = createGraphManager(db);
  const parentNode = findSessionCanvasNode(listCanvasNodes(), parentSessionId);
  if (!parentNode || parentNode.canvasId !== childNode.canvasId) return;
  const linkId = stableId(
    `session-fork-link:${childNode.canvasId}:${parentNode.id}:${childNode.id}`,
  );
  if (graph.getRelation(linkId)) return;
  const parentPresentation = graph.getPresentation(parentNode.id);
  const childPresentation = graph.getPresentation(childNode.id);
  if (!parentPresentation?.objectId || !childPresentation?.objectId) return;
  graph.createRelation({
    id: linkId,
    sourceObjectId: parentPresentation.objectId,
    targetObjectId: childPresentation.objectId,
    kind: "produced",
    status: "confirmed",
    origin: "user",
    metadata: { legacyPort: "green", legacyKind: "produced" },
    createdBy: "system",
    timestamp: childNode.metadata?.createdAt
      ? String(childNode.metadata.createdAt)
      : new Date().toISOString(),
  });
  touchCanvas(db, childNode.canvasId, new Date().toISOString());
  emitCanvasDelta(childNode.canvasId);
}

function createSessionLineageLinks({
  db,
  sessionNode,
  sourceCanvas,
  listCanvasNodes,
  emitCanvasDelta,
}: {
  db: SessionNodeDatabase;
  sessionNode: CanvasNodeRecord;
  sourceCanvas: SourceCanvas;
  listCanvasNodes: () => CanvasNodeRecord[];
  emitCanvasDelta: (canvasId: string) => void;
}) {
  const graph = createGraphManager(db);
  const existingNodeIds = new Set(
    listCanvasNodes()
      .filter((node) => node.canvasId === sourceCanvas.canvasId)
      .map((node) => node.id),
  );
  const linkedNodeIds = new Set(sourceCanvas.composedNodeIds);
  linkedNodeIds.add(sourceCanvas.sourceNodeId);
  for (const nodeId of linkedNodeIds) {
    if (nodeId === sessionNode.id) continue;
    if (!existingNodeIds.has(nodeId)) continue;
    const sourceNode = listCanvasNodes().find((candidate) => candidate.id === nodeId);
    const isAgentTaskSource =
      nodeId === sourceCanvas.sourceNodeId && sourceNode?.nodeType === "agent_task";
    const kind = isAgentTaskSource
      ? "runs_on"
      : nodeId === sourceCanvas.sourceNodeId
        ? "spawned"
        : "references";
    const sourcePresentation = graph.getPresentation(nodeId);
    const sessionPresentation = graph.getPresentation(sessionNode.id);
    if (!sourcePresentation?.objectId || !sessionPresentation?.objectId) continue;
    graph.createRelation({
      id: randomUUID(),
      sourceObjectId: sourcePresentation.objectId,
      targetObjectId: sessionPresentation.objectId,
      kind: kind === "spawned" ? "produced" : kind,
      status: "confirmed",
      origin: "user",
      metadata: { legacyPort: "green", legacyKind: kind },
      createdBy: "system",
      timestamp: new Date().toISOString(),
    });
  }
  emitCanvasDelta(sourceCanvas.canvasId);
}
