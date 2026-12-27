import type {
  CanvasFrameRecord,
  CanvasLinkRecord,
  CanvasNodeRecord,
  CanvasObjectRecord,
  CanvasPresentationRecord,
  CanvasRelationKind,
  CanvasRelationRecord,
  CanvasRecord,
} from "@agent-canvas/shared";
import type { CanvasStoreDatabase } from "./canvas-store-database";
import {
  canvasSourcePresentationMetadata,
  type CanvasSourceResourceProjection,
} from "./canvas-source-presentation";
import { createGraphManager } from "./graph-manager";
import { canvasFromRow } from "./records";

/**
 * Reads before it writes, because it is almost never the one that writes.
 *
 * Seven call sites open with this, and four of them are reads — listing
 * canvases, loading a document, asking the AI, composing context. As an
 * unconditional `INSERT ... ON CONFLICT DO NOTHING` every one of them took a
 * write lock to insert nothing: the conflict is resolved by SQLite, inside a
 * write transaction, after the statement has already started. The write census
 * saw `insert canvases` on the serving path for exactly this reason.
 *
 * The lookup is a primary-key hit and the row is created once in the life of a
 * database. Left as a check rather than a process-lifetime flag because a clean
 * backup restore replaces metadata wholesale, and this has to notice.
 */
export function ensureDefaultCanvas(db: CanvasStoreDatabase, canvasId: string, timestamp: string) {
  if (db.prepare("SELECT 1 FROM canvases WHERE id = ?").get(canvasId)) return;
  db.prepare(
    `
    INSERT INTO canvases (id, title, created_at, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO NOTHING
  `,
  ).run(canvasId, "Local canvas", timestamp, timestamp);
}

export function listCanvasNodes(db: CanvasStoreDatabase): CanvasNodeRecord[] {
  const graph = createGraphManager(db);
  const objects = new Map(graph.listObjects().map((object) => [object.id, object]));
  const sourceItem = db.prepare(
    "SELECT current_revision_id, kind FROM source_items WHERE id = ? AND deleted_at IS NULL",
  );
  const primaryResource = db.prepare(
    `SELECT resource.id, resource.file_name,
            COALESCE(resource.detected_media_type, resource.declared_media_type) AS media_type
     FROM source_revision_resources resource
     JOIN source_revisions revision ON revision.id = resource.source_revision_id
     WHERE resource.source_revision_id = ?
       AND revision.source_item_id = ?
       AND resource.role = 'primary'
       AND resource.availability = 'managed'
       AND resource.blob_sha256 IS NOT NULL
     ORDER BY resource.ordinal, resource.id
     LIMIT 1`,
  );
  const derivedResources = db.prepare(
    `SELECT resource.id, resource.file_name, resource.media_type,
            resource.role, derivation.processor
     FROM source_derived_resources resource
     JOIN source_derivations derivation
       ON derivation.id = resource.source_derivation_id
     JOIN source_revisions revision
       ON revision.id = derivation.source_revision_id
     WHERE derivation.source_revision_id = ?
       AND revision.source_item_id = ?
       AND derivation.state = 'completed'
     ORDER BY derivation.created_at DESC, resource.ordinal, resource.id`,
  );
  return graph
    .listPresentations()
    .filter(
      (presentation) =>
        presentation.kind === "card" && presentation.status === "visible" && presentation.objectId,
    )
    .map((presentation) =>
      canvasNodeFromPresentation(presentation, objects, {
        sourceItem: (sourceItemId) =>
          sourceItem.get(sourceItemId) as
            | { current_revision_id?: unknown; kind?: unknown }
            | undefined,
        primaryResource: (sourceRevisionId, sourceItemId) =>
          primaryResource.get(sourceRevisionId, sourceItemId) as
            | { id?: unknown; file_name?: unknown; media_type?: unknown }
            | undefined,
        derivedResources: (sourceRevisionId, sourceItemId) =>
          derivedResources.all(sourceRevisionId, sourceItemId) as Array<Record<string, unknown>>,
      }),
    )
    .filter((node): node is CanvasNodeRecord => Boolean(node))
    .sort((left, right) => {
      const referenceDelta = (left.referencedRecordId ?? "").localeCompare(
        right.referencedRecordId ?? "",
      );
      if (referenceDelta !== 0) return referenceDelta;
      return left.id.localeCompare(right.id);
    });
}

export function listCanvases(db: CanvasStoreDatabase): CanvasRecord[] {
  return db
    .prepare("SELECT * FROM canvases ORDER BY updated_at DESC")
    .all()
    .map((row) => canvasFromRow(row as Record<string, unknown>));
}

export function listCanvasLinks(db: CanvasStoreDatabase, canvasId: string): CanvasLinkRecord[] {
  const graph = createGraphManager(db);
  const relations = new Map(graph.listRelations().map((relation) => [relation.id, relation]));
  const presentations = new Map(
    graph.listPresentations(canvasId).map((presentation) => [presentation.id, presentation]),
  );
  return graph
    .listEdgePresentations(canvasId)
    .filter((edge) => edge.status === "visible")
    .map((edge): CanvasLinkRecord | undefined => {
      const relation = relations.get(edge.relationId);
      const source = presentations.get(edge.sourcePresentationId);
      const target = presentations.get(edge.targetPresentationId);
      if (
        !relation ||
        relation.status === "archived" ||
        relation.status === "rejected" ||
        source?.status !== "visible" ||
        target?.status !== "visible"
      ) {
        return undefined;
      }
      return {
        id: edge.id,
        canvasId,
        from: edge.sourcePresentationId,
        to: edge.targetPresentationId,
        port: edge.port,
        kind: canvasLinkKindFromRelation(relation),
        style: edge.style,
        routing: edge.routing,
        tldrawShapeId:
          typeof edge.arrowProps?.shapeId === "string" ? edge.arrowProps.shapeId : undefined,
      };
    })
    .filter((link): link is CanvasLinkRecord => Boolean(link))
    .sort((left, right) => left.id.localeCompare(right.id));
}

export function listCanvasFrames(db: CanvasStoreDatabase, canvasId: string): CanvasFrameRecord[] {
  const graph = createGraphManager(db);
  return graph
    .listPresentations(canvasId)
    .filter((presentation) => presentation.kind === "frame" && presentation.status === "visible")
    .map((presentation) => ({
      id: presentation.id,
      canvasId: presentation.canvasId,
      objectId: presentation.objectId,
      x: presentation.x,
      y: presentation.y,
      width: presentation.width,
      height: presentation.height,
      title: presentation.title ?? "Frame",
      color: presentation.color ?? "#94a3b8",
      tldrawShapeId:
        typeof presentation.metadata?.tldrawShapeId === "string"
          ? presentation.metadata.tldrawShapeId
          : undefined,
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

export function createCanvas(db: CanvasStoreDatabase, canvas: CanvasRecord) {
  db.prepare("INSERT INTO canvases (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    canvas.id,
    canvas.title,
    canvas.createdAt,
    canvas.updatedAt,
  );
}

export function touchCanvas(db: CanvasStoreDatabase, canvasId: string, timestamp: string) {
  db.prepare("UPDATE canvases SET updated_at = ?, revision = revision + 1 WHERE id = ?").run(
    timestamp,
    canvasId,
  );
}

export function canvasIdsPresentingObject(db: CanvasStoreDatabase, objectId: string) {
  return db
    .prepare(
      "SELECT DISTINCT canvas_id FROM presentations WHERE object_id = ? AND status = 'visible'",
    )
    .all(objectId)
    .map((row) => String((row as { canvas_id: unknown }).canvas_id));
}

export function touchCanvasesPresentingObject(
  db: CanvasStoreDatabase,
  objectId: string,
  timestamp: string,
) {
  for (const canvasId of canvasIdsPresentingObject(db, objectId)) {
    touchCanvas(db, canvasId, timestamp);
  }
}

export function touchCanvasesPresentingRelation(
  db: CanvasStoreDatabase,
  sourceObjectId: string,
  targetObjectId: string,
  timestamp: string,
) {
  const sourceCanvasIds = new Set(canvasIdsPresentingObject(db, sourceObjectId));
  for (const targetCanvasId of canvasIdsPresentingObject(db, targetObjectId)) {
    if (sourceCanvasIds.has(targetCanvasId)) touchCanvas(db, targetCanvasId, timestamp);
  }
}

function canvasNodeFromPresentation(
  presentation: CanvasPresentationRecord,
  objects: Map<string, CanvasObjectRecord>,
  sourceRecords: {
    sourceItem: (
      sourceItemId: string,
    ) => { current_revision_id?: unknown; kind?: unknown } | undefined;
    primaryResource: (
      sourceRevisionId: string,
      sourceItemId: string,
    ) => { id?: unknown; file_name?: unknown; media_type?: unknown } | undefined;
    derivedResources: (
      sourceRevisionId: string,
      sourceItemId: string,
    ) => Array<Record<string, unknown>>;
  },
): CanvasNodeRecord | undefined {
  if (!presentation.objectId) return undefined;
  const object = objects.get(presentation.objectId);
  if (!object || object.status === "archived") return undefined;
  const metadata = sourcePresentationMetadata(object, presentation, sourceRecords);
  return {
    id: presentation.id,
    canvasId: presentation.canvasId,
    nodeType: object.kind as CanvasNodeRecord["nodeType"],
    referencedRecordId: object.referencedRecordId,
    x: presentation.x,
    y: presentation.y,
    width: presentation.width,
    height: presentation.height,
    content: object.title ? { ...object.content, title: object.title } : object.content,
    metadata,
    shapeType: presentation.shapeType,
    tldrawShapeId:
      typeof presentation.metadata?.tldrawShapeId === "string"
        ? presentation.metadata.tldrawShapeId
        : undefined,
  };
}

function sourcePresentationMetadata(
  object: CanvasObjectRecord,
  presentation: CanvasPresentationRecord,
  sourceRecords: {
    sourceItem: (
      sourceItemId: string,
    ) => { current_revision_id?: unknown; kind?: unknown } | undefined;
    primaryResource: (
      sourceRevisionId: string,
      sourceItemId: string,
    ) => { id?: unknown; file_name?: unknown; media_type?: unknown } | undefined;
    derivedResources: (
      sourceRevisionId: string,
      sourceItemId: string,
    ) => Array<Record<string, unknown>>;
  },
) {
  const metadata: Record<string, unknown> = { ...object.metadata, ...presentation.metadata };
  delete metadata.primaryResourceId;
  delete metadata.canvasPresentationFamily;
  delete metadata.canvasPrimaryResourceId;
  delete metadata.canvasPrimaryResourceKind;
  delete metadata.canvasPrimaryMediaType;
  delete metadata.canvasPreviewResourceId;
  delete metadata.canvasPreviewResourceKind;
  delete metadata.canvasPreviewMediaType;
  delete metadata.canvasPreviewRole;
  delete metadata.canvasPreviewProcessor;
  delete metadata.canvasImagePreviewVariants;
  if (object.referencedRecordKind !== "source_item" || !object.referencedRecordId) {
    return metadata;
  }
  const item = sourceRecords.sourceItem(object.referencedRecordId);
  const currentRevisionId =
    typeof item?.current_revision_id === "string" ? item.current_revision_id : undefined;
  if (currentRevisionId) metadata.sourceRevisionId = currentRevisionId;
  if (typeof item?.kind === "string") metadata.sourceKind = item.kind;
  const pinnedRevisionId =
    presentation.metadata?.sourceRevisionPolicy === "pinned" &&
    typeof presentation.metadata.pinnedSourceRevisionId === "string"
      ? presentation.metadata.pinnedSourceRevisionId
      : undefined;
  const effectiveRevisionId = pinnedRevisionId ?? currentRevisionId;
  if (!effectiveRevisionId) return metadata;
  const resource = sourceRecords.primaryResource(effectiveRevisionId, object.referencedRecordId);
  if (!resource) return metadata;
  if (typeof resource.file_name === "string") metadata.fileName = resource.file_name;
  const mediaType =
    typeof resource.media_type === "string"
      ? resource.media_type.split(";", 1)[0]!.trim().toLowerCase()
      : undefined;
  if (mediaType) metadata.mediaType = mediaType;
  if (typeof resource.id === "string" && typeof resource.file_name === "string" && mediaType) {
    const primary: CanvasSourceResourceProjection = {
      id: resource.id,
      fileName: resource.file_name,
      mediaType,
      kind: "revision",
      role: "primary",
    };
    const derived = sourceRecords
      .derivedResources(effectiveRevisionId, object.referencedRecordId)
      .flatMap((row): CanvasSourceResourceProjection[] => {
        const id = typeof row.id === "string" ? row.id : undefined;
        const fileName = typeof row.file_name === "string" ? row.file_name : undefined;
        const derivedMediaType =
          typeof row.media_type === "string"
            ? row.media_type.split(";", 1)[0]!.trim().toLowerCase()
            : undefined;
        const role = typeof row.role === "string" ? row.role : undefined;
        if (!id || !fileName || !derivedMediaType || !role) return [];
        return [
          {
            id,
            fileName,
            mediaType: derivedMediaType,
            kind: "derived",
            role,
            processor: typeof row.processor === "string" ? row.processor : undefined,
          },
        ];
      });
    Object.assign(
      metadata,
      canvasSourcePresentationMetadata(
        typeof item?.kind === "string" ? item.kind : undefined,
        primary,
        derived,
      ),
    );
  }
  return metadata;
}

function canvasLinkKindFromRelation(relation: CanvasRelationRecord): CanvasLinkRecord["kind"] {
  const legacyKind = relation.metadata?.legacyKind;
  if (isCanvasLinkKind(legacyKind)) return legacyKind;
  return canvasLinkKindFromRelationKind(relation.kind);
}

function isCanvasLinkKind(value: unknown): value is CanvasLinkRecord["kind"] {
  return (
    value === "references" ||
    value === "spawned" ||
    value === "follows_up" ||
    value === "produced" ||
    value === "uses" ||
    value === "depends_on" ||
    value === "belongs_to" ||
    value === "blocks" ||
    value === "runs_on"
  );
}

function canvasLinkKindFromRelationKind(kind: CanvasRelationKind): CanvasLinkRecord["kind"] {
  switch (kind) {
    case "contains":
      return "belongs_to";
    case "derived_from":
      return "follows_up";
    case "uses":
    case "depends_on":
    case "produced":
    case "blocks":
    case "references":
    case "runs_on":
      return kind;
    case "assigned_to":
      return "references";
  }
}
