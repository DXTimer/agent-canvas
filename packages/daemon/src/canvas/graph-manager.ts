import type {
  CanvasEdgePresentationRecord,
  CanvasEdgePresentationStatus,
  CanvasLinkRouting,
  CanvasLinkStyle,
  CanvasObjectKind,
  CanvasObjectRecord,
  CanvasObjectStatus,
  CanvasPresentationKind,
  CanvasPresentationRecord,
  CanvasPresentationStatus,
  CanvasRelationKind,
  CanvasRelationOrigin,
  CanvasRelationRecord,
  CanvasRelationStatus,
  CanvasPort,
  WorkspaceRecord,
} from "@agent-canvas/shared";
import { stableId } from "../system/ids";
import type { CanvasStoreDatabase } from "./canvas-store-database";
import {
  canvasEdgePresentationFromRow,
  canvasObjectFromRow,
  canvasPresentationFromRow,
  canvasRelationFromRow,
  workspaceFromRow,
} from "./records";

const objectKinds = new Set<CanvasObjectKind>([
  "session",
  "harness_output",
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

const relationKinds = new Set<CanvasRelationKind>([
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

const relationStatuses = new Set<CanvasRelationStatus>([
  "proposed",
  "confirmed",
  "rejected",
  "archived",
]);

const relationOrigins = new Set<CanvasRelationOrigin>(["user", "agent", "inference", "layout"]);
const presentationKinds = new Set<CanvasPresentationKind>(["card", "frame", "view"]);
const presentationStatuses = new Set<CanvasPresentationStatus>(["visible", "archived"]);
const objectStatuses = new Set<CanvasObjectStatus>(["active", "archived"]);
const edgePresentationStatuses = new Set<CanvasEdgePresentationStatus>(["visible", "archived"]);
const canvasPorts = new Set<CanvasPort>(["green", "blue"]);
const linkStyles = new Set<CanvasLinkStyle>(["solid", "dashed", "dotted"]);
const linkRoutings = new Set<CanvasLinkRouting>(["arc", "straight", "elbow"]);

export type GraphMutationEvent =
  | { kind: "object"; id: string }
  | { kind: "relation"; id: string }
  | { kind: "presentation"; id: string; canvasId: string }
  | { kind: "edge-presentation"; id: string; canvasId: string };

export class GraphMutationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GraphMutationError";
  }
}

export type CreateObjectInput = {
  id: string;
  kind: CanvasObjectKind;
  title?: string;
  referencedRecordKind?: string;
  referencedRecordId?: string;
  content?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  status?: CanvasObjectStatus;
  createdBy: string;
  timestamp: string;
};

export type UpdateObjectInput = {
  id: string;
  kind?: CanvasObjectKind;
  title?: string | null;
  referencedRecordKind?: string | null;
  referencedRecordId?: string | null;
  content?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
  status?: CanvasObjectStatus;
  updatedBy?: string;
  timestamp: string;
};

export type CreateRelationInput = {
  id: string;
  sourceObjectId: string;
  targetObjectId: string;
  kind: CanvasRelationKind;
  status?: CanvasRelationStatus;
  origin?: CanvasRelationOrigin;
  createdBy: string;
  timestamp: string;
  rationale?: string;
  metadata?: Record<string, unknown>;
  createEdgePresentations?: boolean;
};

export type UpdateRelationInput = {
  id: string;
  sourceObjectId?: string;
  targetObjectId?: string;
  kind?: CanvasRelationKind;
  status?: CanvasRelationStatus;
  origin?: CanvasRelationOrigin;
  timestamp: string;
  rationale?: string | null;
  metadata?: Record<string, unknown> | null;
};

export type CreatePresentationInput = {
  id: string;
  canvasId: string;
  objectId?: string;
  kind: CanvasPresentationKind;
  shapeType?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
  parentPresentationId?: string;
  stackingIndex?: string;
  title?: string;
  color?: string;
  metadata?: Record<string, unknown>;
  status?: CanvasPresentationStatus;
  createdBy: string;
  timestamp: string;
};

export type UpdatePresentationInput = {
  id: string;
  canvasId?: string;
  objectId?: string | null;
  kind?: CanvasPresentationKind;
  shapeType?: string | null;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rotation?: number;
  parentPresentationId?: string | null;
  stackingIndex?: string | null;
  title?: string | null;
  color?: string | null;
  metadata?: Record<string, unknown> | null;
  status?: CanvasPresentationStatus;
  timestamp: string;
};

export type CreateEdgePresentationInput = {
  id: string;
  canvasId: string;
  relationId: string;
  sourcePresentationId: string;
  targetPresentationId: string;
  port: CanvasPort;
  style?: CanvasLinkStyle;
  routing?: CanvasLinkRouting;
  arrowProps?: Record<string, unknown>;
  status?: CanvasEdgePresentationStatus;
  createdBy: string;
  timestamp: string;
};

export type UpdateEdgePresentationInput = {
  id: string;
  relationId?: string;
  sourcePresentationId?: string;
  targetPresentationId?: string;
  port?: CanvasPort;
  style?: CanvasLinkStyle;
  routing?: CanvasLinkRouting;
  arrowProps?: Record<string, unknown> | null;
  status?: CanvasEdgePresentationStatus;
  timestamp: string;
};

type CreateWorkspaceInput = {
  id: string;
  title: string;
  objective: string;
  status?: string;
  instructions?: string;
  contextPolicy?: Record<string, unknown>;
  permissions?: Record<string, unknown>;
  defaultAgentPolicy?: Record<string, unknown>;
  createdBy: string;
  timestamp: string;
};

type AddToWorkspaceInput = {
  workspaceId: string;
  objectId: string;
  relationId?: string;
  origin?: CanvasRelationOrigin;
  createdBy: string;
  timestamp: string;
  rationale?: string;
};

export function createGraphManager(db: CanvasStoreDatabase) {
  const events: GraphMutationEvent[] = [];

  const recordEvent = (event: GraphMutationEvent) => {
    events.push(event);
  };

  const getObject = (id: string): CanvasObjectRecord | undefined => {
    const row = db.prepare("SELECT * FROM objects WHERE id = ?").get(id);
    return row ? canvasObjectFromRow(row as Record<string, unknown>) : undefined;
  };

  const getRelation = (id: string): CanvasRelationRecord | undefined => {
    const row = db.prepare("SELECT * FROM relations WHERE id = ?").get(id);
    return row ? canvasRelationFromRow(row as Record<string, unknown>) : undefined;
  };

  const getPresentation = (id: string): CanvasPresentationRecord | undefined => {
    const row = db.prepare("SELECT * FROM presentations WHERE id = ?").get(id);
    return row ? canvasPresentationFromRow(row as Record<string, unknown>) : undefined;
  };

  const getEdgePresentation = (id: string): CanvasEdgePresentationRecord | undefined => {
    const row = db.prepare("SELECT * FROM edge_presentations WHERE id = ?").get(id);
    return row ? canvasEdgePresentationFromRow(row as Record<string, unknown>) : undefined;
  };

  const getWorkspace = (id: string): WorkspaceRecord | undefined => {
    const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id);
    return row ? workspaceFromRow(row as Record<string, unknown>) : undefined;
  };

  const listObjects = (): CanvasObjectRecord[] =>
    db
      .prepare("SELECT * FROM objects ORDER BY id ASC")
      .all()
      .map((row) => canvasObjectFromRow(row as Record<string, unknown>));

  const listRelations = (): CanvasRelationRecord[] =>
    db
      .prepare("SELECT * FROM relations ORDER BY id ASC")
      .all()
      .map((row) => canvasRelationFromRow(row as Record<string, unknown>));

  const listPresentations = (canvasId?: string): CanvasPresentationRecord[] => {
    const rows = canvasId
      ? db.prepare("SELECT * FROM presentations WHERE canvas_id = ? ORDER BY id ASC").all(canvasId)
      : db.prepare("SELECT * FROM presentations ORDER BY id ASC").all();
    return rows.map((row) => canvasPresentationFromRow(row as Record<string, unknown>));
  };

  const listEdgePresentations = (canvasId?: string): CanvasEdgePresentationRecord[] => {
    const rows = canvasId
      ? db
          .prepare("SELECT * FROM edge_presentations WHERE canvas_id = ? ORDER BY id ASC")
          .all(canvasId)
      : db.prepare("SELECT * FROM edge_presentations ORDER BY id ASC").all();
    return rows.map((row) => canvasEdgePresentationFromRow(row as Record<string, unknown>));
  };

  const listWorkspaces = (): WorkspaceRecord[] =>
    db
      .prepare("SELECT * FROM workspaces ORDER BY updated_at DESC, id ASC")
      .all()
      .map((row) => workspaceFromRow(row as Record<string, unknown>));

  const assertObjectKind = (kind: CanvasObjectKind) => {
    if (!objectKinds.has(kind)) throw new GraphMutationError(`Invalid object kind: ${kind}`);
  };

  const assertRelationKind = (kind: CanvasRelationKind) => {
    if (!relationKinds.has(kind)) throw new GraphMutationError(`Invalid relation kind: ${kind}`);
  };

  const assertRelationStatus = (status: CanvasRelationStatus) => {
    if (!relationStatuses.has(status)) {
      throw new GraphMutationError(`Invalid relation status: ${status}`);
    }
  };

  const assertRelationOrigin = (origin: CanvasRelationOrigin) => {
    if (!relationOrigins.has(origin))
      throw new GraphMutationError(`Invalid relation origin: ${origin}`);
  };

  const assertPresentationKind = (kind: CanvasPresentationKind) => {
    if (!presentationKinds.has(kind)) {
      throw new GraphMutationError(`Invalid presentation kind: ${kind}`);
    }
  };

  const assertPresentationStatus = (status: CanvasPresentationStatus) => {
    if (!presentationStatuses.has(status)) {
      throw new GraphMutationError(`Invalid presentation status: ${status}`);
    }
  };

  const assertObjectStatus = (status: CanvasObjectStatus) => {
    if (!objectStatuses.has(status))
      throw new GraphMutationError(`Invalid object status: ${status}`);
  };

  const assertEdgePresentationStatus = (status: CanvasEdgePresentationStatus) => {
    if (!edgePresentationStatuses.has(status)) {
      throw new GraphMutationError(`Invalid edge presentation status: ${status}`);
    }
  };

  const assertEdgeAppearance = ({
    port,
    style,
    routing,
  }: {
    port: CanvasPort;
    style: CanvasLinkStyle;
    routing: CanvasLinkRouting;
  }) => {
    if (!canvasPorts.has(port)) throw new GraphMutationError(`Invalid canvas port: ${port}`);
    if (!linkStyles.has(style)) throw new GraphMutationError(`Invalid link style: ${style}`);
    if (!linkRoutings.has(routing)) {
      throw new GraphMutationError(`Invalid link routing: ${routing}`);
    }
  };

  const assertFiniteLayout = (input: { x: number; y: number; width: number; height: number }) => {
    if (
      !Number.isFinite(input.x) ||
      !Number.isFinite(input.y) ||
      !Number.isFinite(input.width) ||
      !Number.isFinite(input.height) ||
      input.width <= 0 ||
      input.height <= 0
    ) {
      throw new GraphMutationError(
        "Presentation layout coordinates must be finite and dimensions must be positive.",
      );
    }
  };

  const assertObjectExists = (objectId: string) => {
    if (!getObject(objectId)) throw new GraphMutationError(`Unknown object: ${objectId}`);
  };

  const assertCanvasExists = (canvasId: string) => {
    if (!db.prepare("SELECT id FROM canvases WHERE id = ?").get(canvasId)) {
      throw new GraphMutationError(`Unknown canvas: ${canvasId}`);
    }
  };

  const assertPresentationParent = (
    id: string,
    canvasId: string,
    parentPresentationId?: string | null,
  ) => {
    if (!parentPresentationId) return;
    if (parentPresentationId === id) {
      throw new GraphMutationError("A presentation cannot parent itself.");
    }
    const parent = getPresentation(parentPresentationId);
    if (!parent || parent.canvasId !== canvasId || parent.kind !== "frame") {
      throw new GraphMutationError(
        `Presentation parent must be a frame on ${canvasId}: ${parentPresentationId}`,
      );
    }
  };

  const assertEdgeEndpoints = ({
    canvasId,
    relationId,
    sourcePresentationId,
    targetPresentationId,
  }: {
    canvasId: string;
    relationId: string;
    sourcePresentationId: string;
    targetPresentationId: string;
  }) => {
    const relation = getRelation(relationId);
    if (!relation) throw new GraphMutationError(`Unknown relation: ${relationId}`);
    const source = getPresentation(sourcePresentationId);
    const target = getPresentation(targetPresentationId);
    if (!source?.objectId || source.canvasId !== canvasId) {
      throw new GraphMutationError(
        `Edge source must be an object presentation on ${canvasId}: ${sourcePresentationId}`,
      );
    }
    if (!target?.objectId || target.canvasId !== canvasId) {
      throw new GraphMutationError(
        `Edge target must be an object presentation on ${canvasId}: ${targetPresentationId}`,
      );
    }
    const endpointObjectIds = new Set([relation.sourceObjectId, relation.targetObjectId]);
    if (!endpointObjectIds.has(source.objectId) || !endpointObjectIds.has(target.objectId)) {
      throw new GraphMutationError(
        `Edge presentations do not represent relation endpoints: ${relationId}`,
      );
    }
  };

  const createObject = (input: CreateObjectInput): CanvasObjectRecord => {
    assertObjectKind(input.kind);
    const status = input.status ?? "active";
    assertObjectStatus(status);
    db.prepare(
      `
      INSERT INTO objects (
        id,
        kind,
        title,
        referenced_record_kind,
        referenced_record_id,
        content_json,
        metadata_json,
        status,
        created_by,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      input.id,
      input.kind,
      input.title ?? null,
      input.referencedRecordKind ?? null,
      input.referencedRecordId ?? null,
      input.content ? JSON.stringify(input.content) : null,
      input.metadata ? JSON.stringify(input.metadata) : null,
      status,
      input.createdBy,
      input.timestamp,
      input.timestamp,
    );
    recordEvent({ kind: "object", id: input.id });
    return getObject(input.id)!;
  };

  const updateObject = (input: UpdateObjectInput): CanvasObjectRecord => {
    const existing = getObject(input.id);
    if (!existing) throw new GraphMutationError(`Unknown object: ${input.id}`);
    const nextKind = input.kind ?? existing.kind;
    const nextStatus = input.status ?? existing.status;
    assertObjectKind(nextKind);
    assertObjectStatus(nextStatus);
    db.prepare(
      `
      UPDATE objects
      SET
        kind = ?,
        title = ?,
        referenced_record_kind = ?,
        referenced_record_id = ?,
        content_json = ?,
        metadata_json = ?,
        status = ?,
        updated_at = ?,
        archived_at = ?
      WHERE id = ?
    `,
    ).run(
      nextKind,
      input.title === undefined ? (existing.title ?? null) : input.title,
      input.referencedRecordKind === undefined
        ? (existing.referencedRecordKind ?? null)
        : input.referencedRecordKind,
      input.referencedRecordId === undefined
        ? (existing.referencedRecordId ?? null)
        : input.referencedRecordId,
      input.content === undefined
        ? existing.content
          ? JSON.stringify(existing.content)
          : null
        : input.content
          ? JSON.stringify(input.content)
          : null,
      input.metadata === undefined
        ? existing.metadata
          ? JSON.stringify(existing.metadata)
          : null
        : input.metadata
          ? JSON.stringify(input.metadata)
          : null,
      nextStatus,
      input.timestamp,
      nextStatus === "archived" ? (existing.archivedAt ?? input.timestamp) : null,
      input.id,
    );
    recordEvent({ kind: "object", id: input.id });
    return getObject(input.id)!;
  };

  const archiveObject = (id: string, timestamp: string): CanvasObjectRecord => {
    const object = updateObject({ id, status: "archived", timestamp });
    db.prepare(
      "UPDATE presentations SET status = 'archived', updated_at = ? WHERE object_id = ? AND status != 'archived'",
    ).run(timestamp, id);
    db.prepare(
      "UPDATE relations SET status = 'archived', updated_at = ? WHERE (source_object_id = ? OR target_object_id = ?) AND status != 'archived'",
    ).run(timestamp, id, id);
    for (const presentation of listPresentations().filter((item) => item.objectId === id)) {
      recordEvent({ kind: "presentation", id: presentation.id, canvasId: presentation.canvasId });
    }
    for (const relation of listRelations().filter(
      (item) => item.sourceObjectId === id || item.targetObjectId === id,
    )) {
      recordEvent({ kind: "relation", id: relation.id });
    }
    return object;
  };

  const createRelation = (input: CreateRelationInput): CanvasRelationRecord => {
    assertObjectExists(input.sourceObjectId);
    assertObjectExists(input.targetObjectId);
    assertRelationKind(input.kind);
    const status = input.status ?? "confirmed";
    const origin = input.origin ?? "user";
    assertRelationStatus(status);
    assertRelationOrigin(origin);
    db.prepare(
      `
      INSERT INTO relations (
        id,
        source_object_id,
        target_object_id,
        kind,
        status,
        origin,
        created_by,
        created_at,
        updated_at,
        rationale,
        metadata_json
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      input.id,
      input.sourceObjectId,
      input.targetObjectId,
      input.kind,
      status,
      origin,
      input.createdBy,
      input.timestamp,
      input.timestamp,
      input.rationale ?? null,
      input.metadata ? JSON.stringify(input.metadata) : null,
    );
    recordEvent({ kind: "relation", id: input.id });
    const relation = getRelation(input.id)!;
    if (input.createEdgePresentations !== false) createDefaultEdgePresentations(relation, input);
    return relation;
  };

  const updateRelation = (input: UpdateRelationInput): CanvasRelationRecord => {
    const existing = getRelation(input.id);
    if (!existing) throw new GraphMutationError(`Unknown relation: ${input.id}`);
    const sourceObjectId = input.sourceObjectId ?? existing.sourceObjectId;
    const targetObjectId = input.targetObjectId ?? existing.targetObjectId;
    const kind = input.kind ?? existing.kind;
    const status = input.status ?? existing.status;
    const origin = input.origin ?? existing.origin;
    assertObjectExists(sourceObjectId);
    assertObjectExists(targetObjectId);
    assertRelationKind(kind);
    assertRelationStatus(status);
    assertRelationOrigin(origin);
    db.prepare(
      `
      UPDATE relations
      SET
        source_object_id = ?,
        target_object_id = ?,
        kind = ?,
        status = ?,
        origin = ?,
        updated_at = ?,
        rationale = ?,
        metadata_json = ?
      WHERE id = ?
    `,
    ).run(
      sourceObjectId,
      targetObjectId,
      kind,
      status,
      origin,
      input.timestamp,
      input.rationale === undefined ? (existing.rationale ?? null) : input.rationale,
      input.metadata === undefined
        ? existing.metadata
          ? JSON.stringify(existing.metadata)
          : null
        : input.metadata
          ? JSON.stringify(input.metadata)
          : null,
      input.id,
    );
    recordEvent({ kind: "relation", id: input.id });
    return getRelation(input.id)!;
  };

  const createPresentation = (input: CreatePresentationInput): CanvasPresentationRecord => {
    assertCanvasExists(input.canvasId);
    if (input.objectId) assertObjectExists(input.objectId);
    assertPresentationKind(input.kind);
    const status = input.status ?? "visible";
    assertPresentationStatus(status);
    assertFiniteLayout(input);
    if (input.rotation !== undefined && !Number.isFinite(input.rotation)) {
      throw new GraphMutationError("Presentation rotation must be finite.");
    }
    assertPresentationParent(input.id, input.canvasId, input.parentPresentationId);
    db.prepare(
      `
      INSERT INTO presentations (
        id,
        canvas_id,
        object_id,
        kind,
        shape_type,
        x,
        y,
        width,
        height,
        rotation,
        parent_presentation_id,
        stacking_index,
        title,
        color,
        metadata_json,
        status,
        created_by,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      input.id,
      input.canvasId,
      input.objectId ?? null,
      input.kind,
      input.shapeType ?? null,
      input.x,
      input.y,
      input.width,
      input.height,
      input.rotation ?? 0,
      input.parentPresentationId ?? null,
      input.stackingIndex ?? null,
      input.title ?? null,
      input.color ?? null,
      input.metadata ? JSON.stringify(input.metadata) : null,
      status,
      input.createdBy,
      input.timestamp,
      input.timestamp,
    );
    recordEvent({ kind: "presentation", id: input.id, canvasId: input.canvasId });
    return getPresentation(input.id)!;
  };

  const updatePresentation = (input: UpdatePresentationInput): CanvasPresentationRecord => {
    const existing = getPresentation(input.id);
    if (!existing) throw new GraphMutationError(`Unknown presentation: ${input.id}`);
    const canvasId = input.canvasId ?? existing.canvasId;
    const objectId = input.objectId === undefined ? (existing.objectId ?? null) : input.objectId;
    const kind = input.kind ?? existing.kind;
    const shapeType =
      input.shapeType === undefined ? (existing.shapeType ?? null) : input.shapeType;
    const status = input.status ?? existing.status;
    const nextLayout = {
      x: input.x ?? existing.x,
      y: input.y ?? existing.y,
      width: input.width ?? existing.width,
      height: input.height ?? existing.height,
    };
    assertCanvasExists(canvasId);
    if (objectId) assertObjectExists(objectId);
    assertPresentationKind(kind);
    assertPresentationStatus(status);
    assertFiniteLayout(nextLayout);
    const rotation = input.rotation ?? existing.rotation;
    if (!Number.isFinite(rotation)) {
      throw new GraphMutationError("Presentation rotation must be finite.");
    }
    const parentPresentationId =
      input.parentPresentationId === undefined
        ? (existing.parentPresentationId ?? null)
        : input.parentPresentationId;
    assertPresentationParent(input.id, canvasId, parentPresentationId);
    db.prepare(
      `
      UPDATE presentations
      SET
        canvas_id = ?,
        object_id = ?,
        kind = ?,
        shape_type = ?,
        x = ?,
        y = ?,
        width = ?,
        height = ?,
        rotation = ?,
        parent_presentation_id = ?,
        stacking_index = ?,
        title = ?,
        color = ?,
        metadata_json = ?,
        status = ?,
        updated_at = ?
      WHERE id = ?
    `,
    ).run(
      canvasId,
      objectId,
      kind,
      shapeType,
      nextLayout.x,
      nextLayout.y,
      nextLayout.width,
      nextLayout.height,
      rotation,
      parentPresentationId,
      input.stackingIndex === undefined ? (existing.stackingIndex ?? null) : input.stackingIndex,
      input.title === undefined ? (existing.title ?? null) : input.title,
      input.color === undefined ? (existing.color ?? null) : input.color,
      input.metadata === undefined
        ? existing.metadata
          ? JSON.stringify(existing.metadata)
          : null
        : input.metadata
          ? JSON.stringify(input.metadata)
          : null,
      status,
      input.timestamp,
      input.id,
    );
    recordEvent({ kind: "presentation", id: input.id, canvasId });
    return getPresentation(input.id)!;
  };

  const deletePresentation = (id: string): CanvasPresentationRecord | undefined => {
    const existing = getPresentation(id);
    if (!existing) return undefined;
    for (const edge of listEdgePresentations(existing.canvasId).filter(
      (candidate) => candidate.sourcePresentationId === id || candidate.targetPresentationId === id,
    )) {
      db.prepare("DELETE FROM edge_presentations WHERE id = ?").run(edge.id);
      recordEvent({ kind: "edge-presentation", id: edge.id, canvasId: edge.canvasId });
    }
    db.prepare(
      "UPDATE presentations SET parent_presentation_id = NULL WHERE parent_presentation_id = ?",
    ).run(id);
    db.prepare("DELETE FROM presentations WHERE id = ?").run(id);
    recordEvent({ kind: "presentation", id, canvasId: existing.canvasId });
    return existing;
  };

  const createEdgePresentation = (
    input: CreateEdgePresentationInput,
  ): CanvasEdgePresentationRecord => {
    assertCanvasExists(input.canvasId);
    const status = input.status ?? "visible";
    const style = input.style ?? "solid";
    const routing = input.routing ?? "arc";
    assertEdgePresentationStatus(status);
    assertEdgeAppearance({ port: input.port, style, routing });
    assertEdgeEndpoints(input);
    db.prepare(
      `
      INSERT INTO edge_presentations (
        id,
        canvas_id,
        relation_id,
        source_presentation_id,
        target_presentation_id,
        port,
        style,
        routing,
        arrow_props_json,
        status,
        created_by,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      input.id,
      input.canvasId,
      input.relationId,
      input.sourcePresentationId,
      input.targetPresentationId,
      input.port,
      style,
      routing,
      input.arrowProps ? JSON.stringify(input.arrowProps) : null,
      status,
      input.createdBy,
      input.timestamp,
      input.timestamp,
    );
    recordEvent({ kind: "edge-presentation", id: input.id, canvasId: input.canvasId });
    return getEdgePresentation(input.id)!;
  };

  const updateEdgePresentation = (
    input: UpdateEdgePresentationInput,
  ): CanvasEdgePresentationRecord => {
    const existing = getEdgePresentation(input.id);
    if (!existing) throw new GraphMutationError(`Unknown edge presentation: ${input.id}`);
    const relationId = input.relationId ?? existing.relationId;
    const sourcePresentationId = input.sourcePresentationId ?? existing.sourcePresentationId;
    const targetPresentationId = input.targetPresentationId ?? existing.targetPresentationId;
    const port = input.port ?? existing.port;
    const style = input.style ?? existing.style;
    const routing = input.routing ?? existing.routing;
    const status = input.status ?? existing.status;
    assertEdgePresentationStatus(status);
    assertEdgeAppearance({ port, style, routing });
    assertEdgeEndpoints({
      canvasId: existing.canvasId,
      relationId,
      sourcePresentationId,
      targetPresentationId,
    });
    db.prepare(
      `
      UPDATE edge_presentations
      SET
        relation_id = ?,
        source_presentation_id = ?,
        target_presentation_id = ?,
        port = ?,
        style = ?,
        routing = ?,
        arrow_props_json = ?,
        status = ?,
        updated_at = ?
      WHERE id = ?
    `,
    ).run(
      relationId,
      sourcePresentationId,
      targetPresentationId,
      port,
      style,
      routing,
      input.arrowProps === undefined
        ? existing.arrowProps
          ? JSON.stringify(existing.arrowProps)
          : null
        : input.arrowProps
          ? JSON.stringify(input.arrowProps)
          : null,
      status,
      input.timestamp,
      input.id,
    );
    recordEvent({ kind: "edge-presentation", id: input.id, canvasId: existing.canvasId });
    return getEdgePresentation(input.id)!;
  };

  const deleteEdgePresentation = (id: string): CanvasEdgePresentationRecord | undefined => {
    const existing = getEdgePresentation(id);
    if (!existing) return undefined;
    db.prepare("DELETE FROM edge_presentations WHERE id = ?").run(id);
    recordEvent({ kind: "edge-presentation", id, canvasId: existing.canvasId });
    return existing;
  };

  function createDefaultEdgePresentations(
    relation: CanvasRelationRecord,
    input: Pick<CreateRelationInput, "createdBy" | "timestamp" | "metadata">,
  ) {
    const isReverseVisual =
      relation.kind === "contains" ||
      relation.kind === "uses" ||
      relation.kind === "derived_from" ||
      relation.kind === "references";
    const sourcePresentations = listPresentations().filter(
      (presentation) =>
        presentation.objectId === relation.sourceObjectId && presentation.status === "visible",
    );
    const targetPresentations = listPresentations().filter(
      (presentation) =>
        presentation.objectId === relation.targetObjectId && presentation.status === "visible",
    );
    for (const sourcePresentation of sourcePresentations) {
      for (const targetPresentation of targetPresentations) {
        if (sourcePresentation.canvasId !== targetPresentation.canvasId) continue;
        const visualSource = isReverseVisual ? targetPresentation : sourcePresentation;
        const visualTarget = isReverseVisual ? sourcePresentation : targetPresentation;
        const id = `edge:${relation.id}:${visualSource.id}:${visualTarget.id}`;
        if (getEdgePresentation(id)) continue;
        createEdgePresentation({
          id,
          canvasId: visualSource.canvasId,
          relationId: relation.id,
          sourcePresentationId: visualSource.id,
          targetPresentationId: visualTarget.id,
          port: input.metadata?.legacyPort === "blue" ? "blue" : "green",
          style: linkStyles.has(input.metadata?.visualStyle as CanvasLinkStyle)
            ? (input.metadata?.visualStyle as CanvasLinkStyle)
            : "solid",
          routing: linkRoutings.has(input.metadata?.visualRouting as CanvasLinkRouting)
            ? (input.metadata?.visualRouting as CanvasLinkRouting)
            : "arc",
          createdBy: input.createdBy,
          timestamp: input.timestamp,
        });
      }
    }
  }

  const createWorkspace = (input: CreateWorkspaceInput): WorkspaceRecord => {
    if (getWorkspace(input.id))
      throw new GraphMutationError(`Workspace already exists: ${input.id}`);
    if (getObject(input.id)) throw new GraphMutationError(`Object already exists: ${input.id}`);
    const status = input.status ?? "active";
    createObject({
      id: input.id,
      kind: "workspace",
      title: input.title,
      content: { objective: input.objective },
      metadata: {
        instructions: input.instructions,
        contextPolicy: input.contextPolicy,
        permissions: input.permissions,
        defaultAgentPolicy: input.defaultAgentPolicy,
      },
      createdBy: input.createdBy,
      timestamp: input.timestamp,
    });
    db.prepare(
      `
      INSERT INTO workspaces (
        id,
        title,
        objective,
        status,
        instructions,
        context_policy_json,
        permissions_json,
        default_agent_policy_json,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      input.id,
      input.title,
      input.objective,
      status,
      input.instructions ?? null,
      input.contextPolicy ? JSON.stringify(input.contextPolicy) : null,
      input.permissions ? JSON.stringify(input.permissions) : null,
      input.defaultAgentPolicy ? JSON.stringify(input.defaultAgentPolicy) : null,
      input.timestamp,
      input.timestamp,
    );
    return getWorkspace(input.id)!;
  };

  const addToWorkspace = (input: AddToWorkspaceInput): CanvasRelationRecord => {
    const workspace = getWorkspace(input.workspaceId);
    if (!workspace) throw new GraphMutationError(`Unknown workspace: ${input.workspaceId}`);
    assertObjectExists(input.objectId);
    const relationId =
      input.relationId ?? stableId(`workspace:${input.workspaceId}:contains:${input.objectId}`);
    const existing = getRelation(relationId);
    if (existing) {
      return updateRelation({
        id: relationId,
        sourceObjectId: input.workspaceId,
        targetObjectId: input.objectId,
        kind: "contains",
        status: "confirmed",
        origin: input.origin ?? "user",
        rationale: input.rationale ?? null,
        timestamp: input.timestamp,
      });
    }
    return createRelation({
      id: relationId,
      sourceObjectId: input.workspaceId,
      targetObjectId: input.objectId,
      kind: "contains",
      status: "confirmed",
      origin: input.origin ?? "user",
      createdBy: input.createdBy,
      timestamp: input.timestamp,
      rationale: input.rationale,
    });
  };

  const removeFromWorkspace = (workspaceId: string, objectId: string, timestamp: string) => {
    const relation = listRelations().find(
      (candidate) =>
        candidate.sourceObjectId === workspaceId &&
        candidate.targetObjectId === objectId &&
        candidate.kind === "contains" &&
        candidate.status !== "archived",
    );
    if (!relation) return undefined;
    return updateRelation({ id: relation.id, status: "archived", timestamp });
  };

  const containingWorkspaceForObject = (objectId: string): WorkspaceRecord | undefined => {
    const relation = listRelations().find(
      (candidate) =>
        candidate.targetObjectId === objectId &&
        candidate.kind === "contains" &&
        candidate.status === "confirmed",
    );
    return relation ? getWorkspace(relation.sourceObjectId) : undefined;
  };

  const drainEvents = (): GraphMutationEvent[] => events.splice(0, events.length);

  return {
    getObject,
    getRelation,
    getPresentation,
    getEdgePresentation,
    getWorkspace,
    listObjects,
    listRelations,
    listPresentations,
    listEdgePresentations,
    listWorkspaces,
    createObject,
    updateObject,
    archiveObject,
    createRelation,
    updateRelation,
    createPresentation,
    updatePresentation,
    deletePresentation,
    createEdgePresentation,
    updateEdgePresentation,
    deleteEdgePresentation,
    createWorkspace,
    addToWorkspace,
    removeFromWorkspace,
    containingWorkspaceForObject,
    drainEvents,
  };
}
