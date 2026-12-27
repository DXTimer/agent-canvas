import type {
  CanvasEdgePresentationRecord,
  CanvasFrameRecord,
  CanvasLinkRecord,
  CanvasNodeRecord,
  CanvasObjectRecord,
  CanvasPresentationRecord,
  CanvasProposalRecord,
  CanvasRelationRecord,
  CanvasRecord,
  CanvasAgentTaskRecord,
  CanvasContextPackageRecord,
  WorkspaceRecord,
} from "@agent-canvas/shared";

function jsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string" || !value) return undefined;
  return JSON.parse(value) as Record<string, unknown>;
}

export function canvasFromRow(row: Record<string, unknown>): CanvasRecord {
  return {
    id: String(row.id),
    title: String(row.title),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    revision: Number(row.revision ?? 0),
  };
}

export function canvasNodeFromRow(row: Record<string, unknown>): CanvasNodeRecord {
  return {
    id: String(row.id),
    canvasId: String(row.canvas_id),
    nodeType: row.node_type as CanvasNodeRecord["nodeType"],
    referencedRecordId: row.referenced_record_id ? String(row.referenced_record_id) : undefined,
    x: Number(row.x),
    y: Number(row.y),
    width: Number(row.width),
    height: Number(row.height),
    content: jsonRecord(row.content_json),
    metadata: jsonRecord(row.metadata_json),
  };
}

export function canvasLinkFromRow(row: Record<string, unknown>): CanvasLinkRecord {
  return {
    id: String(row.id),
    canvasId: String(row.canvas_id),
    from: String(row.from_node),
    to: String(row.to_node),
    port: row.port === "blue" ? "blue" : "green",
    kind: String(row.kind) as CanvasLinkRecord["kind"],
  };
}

export function canvasFrameFromRow(row: Record<string, unknown>): CanvasFrameRecord {
  return {
    id: String(row.id),
    canvasId: String(row.canvas_id),
    objectId: row.object_id ? String(row.object_id) : undefined,
    x: Number(row.x),
    y: Number(row.y),
    width: Number(row.width),
    height: Number(row.height),
    title: String(row.title),
    color: String(row.color),
  };
}

export function canvasObjectFromRow(row: Record<string, unknown>): CanvasObjectRecord {
  return {
    id: String(row.id),
    kind: row.kind as CanvasObjectRecord["kind"],
    title: row.title ? String(row.title) : undefined,
    referencedRecordKind: row.referenced_record_kind
      ? String(row.referenced_record_kind)
      : undefined,
    referencedRecordId: row.referenced_record_id ? String(row.referenced_record_id) : undefined,
    content: jsonRecord(row.content_json),
    metadata: jsonRecord(row.metadata_json),
    status: row.status as CanvasObjectRecord["status"],
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    archivedAt: row.archived_at ? String(row.archived_at) : undefined,
  };
}

export function canvasRelationFromRow(row: Record<string, unknown>): CanvasRelationRecord {
  return {
    id: String(row.id),
    sourceObjectId: String(row.source_object_id),
    targetObjectId: String(row.target_object_id),
    kind: row.kind as CanvasRelationRecord["kind"],
    status: row.status as CanvasRelationRecord["status"],
    origin: row.origin as CanvasRelationRecord["origin"],
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    rationale: row.rationale ? String(row.rationale) : undefined,
    metadata: jsonRecord(row.metadata_json),
  };
}

export function canvasPresentationFromRow(row: Record<string, unknown>): CanvasPresentationRecord {
  return {
    id: String(row.id),
    canvasId: String(row.canvas_id),
    objectId: row.object_id ? String(row.object_id) : undefined,
    kind: row.kind as CanvasPresentationRecord["kind"],
    shapeType: row.shape_type ? String(row.shape_type) : undefined,
    x: Number(row.x),
    y: Number(row.y),
    width: Number(row.width),
    height: Number(row.height),
    rotation: Number(row.rotation ?? 0),
    parentPresentationId: row.parent_presentation_id
      ? String(row.parent_presentation_id)
      : undefined,
    stackingIndex: row.stacking_index ? String(row.stacking_index) : undefined,
    title: row.title ? String(row.title) : undefined,
    color: row.color ? String(row.color) : undefined,
    metadata: jsonRecord(row.metadata_json),
    status: row.status as CanvasPresentationRecord["status"],
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function canvasEdgePresentationFromRow(
  row: Record<string, unknown>,
): CanvasEdgePresentationRecord {
  return {
    id: String(row.id),
    canvasId: String(row.canvas_id),
    relationId: String(row.relation_id),
    sourcePresentationId: String(row.source_presentation_id),
    targetPresentationId: String(row.target_presentation_id),
    port: row.port as CanvasEdgePresentationRecord["port"],
    style: row.style as CanvasEdgePresentationRecord["style"],
    routing: row.routing as CanvasEdgePresentationRecord["routing"],
    arrowProps: jsonRecord(row.arrow_props_json),
    status: row.status as CanvasEdgePresentationRecord["status"],
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function workspaceFromRow(row: Record<string, unknown>): WorkspaceRecord {
  return {
    id: String(row.id),
    title: String(row.title),
    objective: String(row.objective),
    status: String(row.status),
    instructions: row.instructions ? String(row.instructions) : undefined,
    contextPolicy: jsonRecord(row.context_policy_json),
    permissions: jsonRecord(row.permissions_json),
    defaultAgentPolicy: jsonRecord(row.default_agent_policy_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function contextPackageFromRow(row: Record<string, unknown>): CanvasContextPackageRecord {
  return JSON.parse(String(row.package_json)) as CanvasContextPackageRecord;
}

export function agentTaskFromRow(row: Record<string, unknown>): CanvasAgentTaskRecord {
  return {
    id: String(row.id),
    workspaceId: row.workspace_id ? String(row.workspace_id) : undefined,
    scope: JSON.parse(String(row.scope_json)) as CanvasAgentTaskRecord["scope"],
    objective: String(row.objective),
    status: row.status as CanvasAgentTaskRecord["status"],
    contextPackageId: String(row.context_package_id),
    agentKind: "unconfigured",
    permissions: jsonRecord(row.permissions_json),
    diagnostic: row.diagnostic ? String(row.diagnostic) : undefined,
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function proposalFromRow(row: Record<string, unknown>): CanvasProposalRecord {
  return {
    id: String(row.id),
    agentTaskId: String(row.agent_task_id),
    status: row.status as CanvasProposalRecord["status"],
    summary: String(row.summary),
    objectPatches: JSON.parse(
      String(row.object_patches_json),
    ) as CanvasProposalRecord["objectPatches"],
    relationPatches: JSON.parse(
      String(row.relation_patches_json),
    ) as CanvasProposalRecord["relationPatches"],
    membershipPatches: JSON.parse(
      String(row.membership_patches_json),
    ) as CanvasProposalRecord["membershipPatches"],
    presentationHints: jsonRecord(row.presentation_hints_json),
    patchResults: row.patch_results_json
      ? (JSON.parse(String(row.patch_results_json)) as CanvasProposalRecord["patchResults"])
      : undefined,
    createdAt: String(row.created_at),
    reviewedAt: row.reviewed_at ? String(row.reviewed_at) : undefined,
  };
}
