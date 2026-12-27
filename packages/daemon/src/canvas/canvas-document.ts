import type {
  CanvasDocument,
  CanvasDocumentMutation,
  CanvasPresentationRecord,
  MutateCanvasDocumentRequest,
  MutateCanvasDocumentResponse,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { canvasIdsPresentingObject } from "./canvas-store-queries";
import type { CanvasStoreDatabase } from "./canvas-store-database";
import { createGraphManager, GraphMutationError } from "./graph-manager";
import { canvasFromRow } from "./records";

const MAX_MUTATIONS_PER_REQUEST = 1_000;

export function getCanvasDocument(db: CanvasStoreDatabase, canvasId: string): CanvasDocument {
  const canvasRow = db.prepare("SELECT * FROM canvases WHERE id = ?").get(canvasId) as
    | Record<string, unknown>
    | undefined;
  if (!canvasRow) throw httpError(404, `Unknown canvas: ${canvasId}`);

  const graph = createGraphManager(db);
  const presentations = graph
    .listPresentations(canvasId)
    .filter((presentation) => presentation.status === "visible");
  const objectIds = new Set(
    presentations
      .map((presentation) => presentation.objectId)
      .filter((id): id is string => Boolean(id)),
  );
  const objects = graph
    .listObjects()
    .filter((object) => objectIds.has(object.id) && object.status === "active");
  const relations = graph
    .listRelations()
    .filter(
      (relation) =>
        relation.status !== "archived" &&
        relation.status !== "rejected" &&
        objectIds.has(relation.sourceObjectId) &&
        objectIds.has(relation.targetObjectId),
    );
  const relationIds = new Set(relations.map((relation) => relation.id));
  const edgePresentations = graph
    .listEdgePresentations(canvasId)
    .filter(
      (edgePresentation) =>
        edgePresentation.status === "visible" && relationIds.has(edgePresentation.relationId),
    );
  const canvas = canvasFromRow(canvasRow);

  return {
    canvas,
    revision: canvas.revision ?? 0,
    objects,
    relations,
    presentations,
    edgePresentations,
  };
}

export function mutateCanvasDocument(
  db: CanvasStoreDatabase,
  canvasId: string,
  request: MutateCanvasDocumentRequest,
  timestamp: string,
): MutateCanvasDocumentResponse {
  assertMutationEnvelope(canvasId, request);
  const requestJson = JSON.stringify(request);
  const replay = db
    .prepare(
      "SELECT request_json, response_json FROM canvas_document_mutations WHERE canvas_id = ? AND idempotency_key = ?",
    )
    .get(canvasId, request.idempotencyKey) as
    | { request_json?: unknown; response_json?: unknown }
    | undefined;
  if (replay?.response_json) {
    if (replay.request_json && String(replay.request_json) !== requestJson) {
      throw httpError(409, "Canvas document idempotency key was reused with another request.");
    }
    const response = JSON.parse(String(replay.response_json)) as MutateCanvasDocumentResponse;
    return { ...response, replayed: true };
  }

  db.prepare("SAVEPOINT canvas_document_mutation").run();
  try {
    const response = mutateCanvasDocumentTransaction(db, canvasId, request, timestamp);
    db.prepare(
      `
      INSERT INTO canvas_document_mutations (
        canvas_id, idempotency_key, request_json, response_json, created_at
      )
      VALUES (?, ?, ?, ?, ?)
    `,
    ).run(canvasId, request.idempotencyKey, requestJson, JSON.stringify(response), timestamp);
    db.prepare("RELEASE SAVEPOINT canvas_document_mutation").run();
    return response;
  } catch (error) {
    db.prepare("ROLLBACK TO SAVEPOINT canvas_document_mutation").run();
    db.prepare("RELEASE SAVEPOINT canvas_document_mutation").run();
    if (error instanceof GraphMutationError) throw httpError(400, error.message);
    throw error;
  }
}

function mutateCanvasDocumentTransaction(
  db: CanvasStoreDatabase,
  canvasId: string,
  request: MutateCanvasDocumentRequest,
  timestamp: string,
): MutateCanvasDocumentResponse {
  const canvas = db.prepare("SELECT revision FROM canvases WHERE id = ?").get(canvasId) as
    | { revision?: unknown }
    | undefined;
  if (!canvas) throw httpError(404, `Unknown canvas: ${canvasId}`);
  const revision = Number(canvas.revision ?? 0);
  if (revision !== request.expectedRevision) {
    throw httpError(
      409,
      `Canvas document revision conflict: expected ${request.expectedRevision}, current ${revision}.`,
    );
  }

  const graph = createGraphManager(db);
  const affectedCanvasIds = new Set([canvasId]);
  for (const mutation of request.mutations) {
    collectAffectedCanvases(db, graph, canvasId, mutation, affectedCanvasIds);
    applyMutation(db, graph, canvasId, mutation, timestamp);
  }

  for (const affectedCanvasId of affectedCanvasIds) {
    db.prepare("UPDATE canvases SET updated_at = ?, revision = revision + 1 WHERE id = ?").run(
      timestamp,
      affectedCanvasId,
    );
  }

  return {
    document: getCanvasDocument(db, canvasId),
    appliedIdempotencyKey: request.idempotencyKey,
    replayed: false,
    affectedCanvasIds: [...affectedCanvasIds].sort(),
  };
}

function applyMutation(
  db: CanvasStoreDatabase,
  graph: ReturnType<typeof createGraphManager>,
  canvasId: string,
  mutation: CanvasDocumentMutation,
  timestamp: string,
) {
  switch (mutation.type) {
    case "createObject":
      graph.createObject({
        ...mutation.object,
        createdBy: "user",
        timestamp,
      });
      return;
    case "updateObject":
      assertObjectAvailableOnCanvas(graph, canvasId, mutation.id);
      graph.updateObject({ id: mutation.id, ...mutation.patch, timestamp });
      return;
    case "archiveObject":
      assertObjectAvailableOnCanvas(graph, canvasId, mutation.id);
      graph.archiveObject(mutation.id, timestamp);
      archiveEdgesForObject(graph, mutation.id, timestamp);
      return;
    case "createRelation":
      assertRelationEndpointsAvailableOnCanvas(
        graph,
        canvasId,
        mutation.relation.sourceObjectId,
        mutation.relation.targetObjectId,
      );
      graph.createRelation({
        ...mutation.relation,
        createdBy: "user",
        timestamp,
        createEdgePresentations: false,
      });
      return;
    case "updateRelation": {
      assertRelationAvailableOnCanvas(graph, canvasId, mutation.id);
      const current = graph.getRelation(mutation.id);
      if (!current) throw new GraphMutationError(`Unknown relation: ${mutation.id}`);
      assertRelationEndpointsAvailableOnCanvas(
        graph,
        canvasId,
        mutation.patch.sourceObjectId ?? current.sourceObjectId,
        mutation.patch.targetObjectId ?? current.targetObjectId,
      );
      graph.updateRelation({ id: mutation.id, ...mutation.patch, timestamp });
      if (mutation.patch.status === "archived") {
        for (const edge of graph
          .listEdgePresentations()
          .filter((candidate) => candidate.relationId === mutation.id)) {
          graph.updateEdgePresentation({ id: edge.id, status: "archived", timestamp });
        }
      }
      return;
    }
    case "archiveRelation":
      assertRelationAvailableOnCanvas(graph, canvasId, mutation.id);
      graph.updateRelation({ id: mutation.id, status: "archived", timestamp });
      for (const edge of graph
        .listEdgePresentations()
        .filter((candidate) => candidate.relationId === mutation.id)) {
        graph.updateEdgePresentation({ id: edge.id, status: "archived", timestamp });
      }
      return;
    case "createPresentation":
      assertCanvasMatch(canvasId, mutation.presentation.canvasId, "presentation");
      graph.createPresentation({
        ...mutation.presentation,
        createdBy: "user",
        timestamp,
      });
      return;
    case "updatePresentation": {
      const presentation = graph.getPresentation(mutation.id);
      if (!presentation || presentation.canvasId !== canvasId) {
        throw new GraphMutationError(`Unknown presentation on ${canvasId}: ${mutation.id}`);
      }
      graph.updatePresentation({
        id: mutation.id,
        ...resolvePresentationPatch(db, graph, presentation, mutation.patch),
        timestamp,
      });
      return;
    }
    case "deletePresentation": {
      const presentation = graph.getPresentation(mutation.id);
      if (!presentation || presentation.canvasId !== canvasId) {
        throw new GraphMutationError(`Unknown presentation on ${canvasId}: ${mutation.id}`);
      }
      graph.deletePresentation(mutation.id);
      return;
    }
    case "createEdgePresentation":
      assertCanvasMatch(canvasId, mutation.edgePresentation.canvasId, "edge presentation");
      graph.createEdgePresentation({
        ...mutation.edgePresentation,
        createdBy: "user",
        timestamp,
      });
      return;
    case "updateEdgePresentation": {
      const edge = graph.getEdgePresentation(mutation.id);
      if (!edge || edge.canvasId !== canvasId) {
        throw new GraphMutationError(`Unknown edge presentation on ${canvasId}: ${mutation.id}`);
      }
      graph.updateEdgePresentation({ id: mutation.id, ...mutation.patch, timestamp });
      return;
    }
    case "deleteEdgePresentation": {
      const edge = graph.getEdgePresentation(mutation.id);
      if (!edge || edge.canvasId !== canvasId) {
        throw new GraphMutationError(`Unknown edge presentation on ${canvasId}: ${mutation.id}`);
      }
      graph.deleteEdgePresentation(mutation.id);
    }
  }
}

function resolvePresentationPatch(
  db: CanvasStoreDatabase,
  graph: ReturnType<typeof createGraphManager>,
  presentation: CanvasPresentationRecord,
  patch: Extract<CanvasDocumentMutation, { type: "updatePresentation" }>["patch"],
): Extract<CanvasDocumentMutation, { type: "updatePresentation" }>["patch"] {
  const metadata = patch.metadata;
  if (!metadata || metadata.pinCurrentSourceRevision !== true) return patch;
  if (metadata.sourceRevisionPolicy !== "pinned") {
    throw new GraphMutationError("Pin-current requires the pinned source revision policy.");
  }
  if (!presentation.objectId) {
    throw new GraphMutationError(`Presentation ${presentation.id} has no source object.`);
  }
  const object = graph.getObject(presentation.objectId);
  if (object?.referencedRecordKind !== "source_item" || !object.referencedRecordId) {
    throw new GraphMutationError(`Presentation ${presentation.id} does not reference a source.`);
  }
  const revision = db
    .prepare(
      `SELECT revision.id, revision.metadata_json, revision.content_hash
       FROM source_items item
       JOIN source_revisions revision ON revision.id = item.current_revision_id
       WHERE item.id = ? AND revision.source_item_id = item.id`,
    )
    .get(object.referencedRecordId) as
    | { id?: unknown; metadata_json?: unknown; content_hash?: unknown }
    | undefined;
  if (!revision || typeof revision.id !== "string") {
    throw new GraphMutationError(`Source ${object.referencedRecordId} has no current revision.`);
  }
  const revisionMetadata = jsonObject(revision.metadata_json);
  const primaryResource = db
    .prepare(
      `SELECT file_name, COALESCE(detected_media_type, declared_media_type) AS media_type
       FROM source_revision_resources
       WHERE source_revision_id = ?
       ORDER BY CASE role WHEN 'primary' THEN 0 ELSE 1 END, ordinal
       LIMIT 1`,
    )
    .get(revision.id) as { file_name?: unknown; media_type?: unknown } | undefined;
  const nextMetadata = { ...metadata };
  for (const key of [
    "pinCurrentSourceRevision",
    "pinnedSourceRevisionId",
    "pinnedSourceSummary",
    "pinnedSourceContentHash",
    "pinnedSourceMediaType",
    "pinnedSourceFileName",
  ]) {
    delete nextMetadata[key];
  }
  const summary =
    typeof revisionMetadata.summary === "string" && revisionMetadata.summary.trim()
      ? revisionMetadata.summary
      : undefined;
  const mediaType =
    typeof primaryResource?.media_type === "string"
      ? primaryResource.media_type
      : typeof revisionMetadata.mediaType === "string"
        ? revisionMetadata.mediaType
        : undefined;
  const fileName =
    typeof primaryResource?.file_name === "string"
      ? primaryResource.file_name
      : typeof revisionMetadata.fileName === "string"
        ? revisionMetadata.fileName
        : undefined;
  return {
    ...patch,
    metadata: {
      ...nextMetadata,
      sourceRevisionPolicy: "pinned",
      pinnedSourceRevisionId: revision.id,
      ...(summary ? { pinnedSourceSummary: summary } : {}),
      ...(typeof revision.content_hash === "string"
        ? { pinnedSourceContentHash: revision.content_hash }
        : {}),
      ...(mediaType ? { pinnedSourceMediaType: mediaType } : {}),
      ...(fileName ? { pinnedSourceFileName: fileName } : {}),
    },
  };
}

function jsonObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function collectAffectedCanvases(
  db: CanvasStoreDatabase,
  graph: ReturnType<typeof createGraphManager>,
  canvasId: string,
  mutation: CanvasDocumentMutation,
  affectedCanvasIds: Set<string>,
) {
  const addObjectCanvases = (objectId: string) => {
    for (const affectedCanvasId of canvasIdsPresentingObject(db, objectId)) {
      affectedCanvasIds.add(affectedCanvasId);
    }
  };
  switch (mutation.type) {
    case "updateObject":
    case "archiveObject":
      addObjectCanvases(mutation.id);
      return;
    case "createRelation":
      addObjectCanvases(mutation.relation.sourceObjectId);
      addObjectCanvases(mutation.relation.targetObjectId);
      return;
    case "updateRelation":
    case "archiveRelation": {
      const relation = graph.getRelation(mutation.id);
      if (relation) {
        addObjectCanvases(relation.sourceObjectId);
        addObjectCanvases(relation.targetObjectId);
      }
      if (mutation.type === "updateRelation") {
        if (mutation.patch.sourceObjectId) addObjectCanvases(mutation.patch.sourceObjectId);
        if (mutation.patch.targetObjectId) addObjectCanvases(mutation.patch.targetObjectId);
      }
      return;
    }
    case "createPresentation":
      affectedCanvasIds.add(mutation.presentation.canvasId);
      return;
    case "updatePresentation":
    case "deletePresentation":
    case "createObject":
    case "createEdgePresentation":
    case "updateEdgePresentation":
    case "deleteEdgePresentation":
      affectedCanvasIds.add(canvasId);
  }
}

function archiveEdgesForObject(
  graph: ReturnType<typeof createGraphManager>,
  objectId: string,
  timestamp: string,
) {
  const relationIds = new Set(
    graph
      .listRelations()
      .filter(
        (relation) => relation.sourceObjectId === objectId || relation.targetObjectId === objectId,
      )
      .map((relation) => relation.id),
  );
  for (const edge of graph
    .listEdgePresentations()
    .filter((candidate) => relationIds.has(candidate.relationId))) {
    graph.updateEdgePresentation({ id: edge.id, status: "archived", timestamp });
  }
}

function assertMutationEnvelope(canvasId: string, request: MutateCanvasDocumentRequest) {
  if (!request || request.canvasId !== canvasId) {
    throw httpError(400, "Canvas document body does not match the requested canvas.");
  }
  if (!Number.isInteger(request.expectedRevision) || request.expectedRevision < 0) {
    throw httpError(428, "Canvas document mutations require a non-negative expectedRevision.");
  }
  if (
    typeof request.idempotencyKey !== "string" ||
    !request.idempotencyKey.trim() ||
    request.idempotencyKey.length > 200
  ) {
    throw httpError(400, "Canvas document mutations require a valid idempotencyKey.");
  }
  if (
    !Array.isArray(request.mutations) ||
    request.mutations.length === 0 ||
    request.mutations.length > MAX_MUTATIONS_PER_REQUEST
  ) {
    throw httpError(
      400,
      `Canvas document mutations must contain at most ${MAX_MUTATIONS_PER_REQUEST} operations.`,
    );
  }
}

function assertCanvasMatch(canvasId: string, value: string, label: string) {
  if (value !== canvasId) {
    throw new GraphMutationError(`${label} does not belong to ${canvasId}.`);
  }
}

function assertObjectAvailableOnCanvas(
  graph: ReturnType<typeof createGraphManager>,
  canvasId: string,
  objectId: string,
) {
  const available = graph
    .listPresentations(canvasId)
    .some((presentation) => presentation.objectId === objectId);
  if (!available) throw new GraphMutationError(`Unknown object on ${canvasId}: ${objectId}`);
}

function assertRelationEndpointsAvailableOnCanvas(
  graph: ReturnType<typeof createGraphManager>,
  canvasId: string,
  sourceObjectId: string,
  targetObjectId: string,
) {
  assertObjectAvailableOnCanvas(graph, canvasId, sourceObjectId);
  assertObjectAvailableOnCanvas(graph, canvasId, targetObjectId);
}

function assertRelationAvailableOnCanvas(
  graph: ReturnType<typeof createGraphManager>,
  canvasId: string,
  relationId: string,
) {
  const relation = graph.getRelation(relationId);
  if (!relation) throw new GraphMutationError(`Unknown relation: ${relationId}`);
  assertRelationEndpointsAvailableOnCanvas(
    graph,
    canvasId,
    relation.sourceObjectId,
    relation.targetObjectId,
  );
}
