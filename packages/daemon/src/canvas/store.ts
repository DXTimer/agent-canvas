import type { CanvasNodeRecord, NormalizedEventRecord } from "@agent-canvas/shared";
import { stableId } from "../system/ids";
import { objectRecord } from "../system/records";
import type { CanvasStoreDatabase } from "./canvas-store-database";
import { createGraphManager } from "./graph-manager";
import {
  listCanvasNodes,
  touchCanvas,
  touchCanvasesPresentingObject,
} from "./canvas-store-queries";

export type { CanvasStoreDatabase } from "./canvas-store-database";
export {
  createCanvas,
  ensureDefaultCanvas,
  listCanvasFrames,
  listCanvasLinks,
  listCanvasNodes,
  listCanvases,
  touchCanvas,
  touchCanvasesPresentingObject,
  touchCanvasesPresentingRelation,
} from "./canvas-store-queries";

export function patchCanvasNodeMetadata(
  db: CanvasStoreDatabase,
  node: CanvasNodeRecord,
  patch: Record<string, unknown>,
  timestamp: string,
) {
  const graph = createGraphManager(db);
  const presentation = graph.getPresentation(node.id);
  if (!presentation?.objectId) return undefined;
  const metadata = { ...objectRecord(node.metadata), ...patch };
  graph.updateObject({ id: presentation.objectId, metadata, timestamp });
  touchCanvasesPresentingObject(db, presentation.objectId, timestamp);
  return listCanvasNodes(db).find((candidate) => candidate.id === node.id);
}

export function insertCanvasArtifactNode(
  db: CanvasStoreDatabase,
  canvasId: string,
  sessionNode: CanvasNodeRecord,
  event: NormalizedEventRecord,
  timestamp: string,
) {
  const graph = createGraphManager(db);
  const artifactNodeId = stableId(`canvas-artifact:${canvasId}:${event.sessionId}:${event.id}`);
  if (listCanvasNodes(db).some((node) => node.id === artifactNodeId)) return false;

  const index = graph
    .listPresentations(canvasId)
    .filter((presentation) => presentation.status === "visible").length;
  const title = event.type === "file_changed" ? "Changed file" : "Agent artifact";
  const artifactNode: CanvasNodeRecord = {
    id: artifactNodeId,
    canvasId,
    nodeType: "data",
    x: sessionNode.x + 320,
    y: sessionNode.y + (index % 4) * 96,
    width: 260,
    height: 116,
    content: {
      type: "data",
      title,
      sub: event.summary,
      dataMeta: event.body ?? event.summary,
      tool: "agent",
    },
    metadata: {
      aiRunArtifact: {
        sessionId: event.sessionId,
        eventId: event.id,
        eventType: event.type,
        rawRef: event.rawRef,
      },
    },
  };

  graph.createObject({
    id: artifactNode.id,
    kind: artifactNode.nodeType,
    content: artifactNode.content,
    metadata: artifactNode.metadata,
    createdBy: "agent",
    timestamp,
  });
  graph.createPresentation({
    id: artifactNode.id,
    canvasId: artifactNode.canvasId,
    objectId: artifactNode.id,
    kind: "card",
    x: artifactNode.x,
    y: artifactNode.y,
    width: artifactNode.width,
    height: artifactNode.height,
    createdBy: "agent",
    timestamp,
  });

  const sessionPresentation = graph.getPresentation(sessionNode.id);
  if (sessionPresentation?.objectId) {
    graph.createRelation({
      id: stableId(`canvas-artifact-link:${canvasId}:${event.sessionId}:${event.id}`),
      sourceObjectId: sessionPresentation.objectId,
      targetObjectId: artifactNode.id,
      kind: "produced",
      status: "confirmed",
      origin: "agent",
      metadata: { legacyPort: "green" },
      createdBy: "agent",
      timestamp,
    });
  }
  touchCanvas(db, canvasId, timestamp);
  return true;
}
