import type {
  CanvasContextPackageObject,
  CanvasContextPackageRecord,
  CanvasObjectRecord,
  CanvasPresentationRecord,
  CanvasRelationRecord,
  ResolvedCanvasContextScope,
} from "@agent-canvas/shared";
import type { CanvasStoreDatabase } from "./canvas-store-database";
import { stableId } from "../system/ids";
import { createGraphManager } from "./graph-manager";
import { contextPackageFromRow } from "./records";

export type ResolveContextScopeInput = {
  selectedObjectIds: string[];
  selectedPresentationIds?: string[];
  canvasId?: string;
  intent?: string;
  scopeKind?: ResolvedCanvasContextScope["kind"];
  explicitExtraObjectIds?: string[];
};

export type BuildContextPackageInput = {
  id: string;
  objective: string;
  scope: ResolvedCanvasContextScope;
  tokenBudget?: number;
  timestamp: string;
};

const defaultTokenBudget = 4_000;
const canvasDraftTtlMs = 24 * 60 * 60 * 1_000;

export function cleanupExpiredCanvasContextPackages(
  db: CanvasStoreDatabase,
  timestamp: string,
): number {
  const cutoff = new Date(Date.parse(timestamp) - canvasDraftTtlMs).toISOString();
  const candidates = db
    .prepare(
      `SELECT package.id
       FROM context_packages package
       WHERE package.id LIKE 'canvas-context-%' AND package.created_at <= ?
         AND NOT EXISTS (SELECT 1 FROM sessions WHERE context_package_id = package.id)
         AND NOT EXISTS (SELECT 1 FROM agent_tasks WHERE context_package_id = package.id)
         AND NOT EXISTS (SELECT 1 FROM context_work_templates WHERE context_package_id = package.id)
         AND NOT EXISTS (SELECT 1 FROM context_work_runs WHERE context_package_id = package.id)
         AND NOT EXISTS (
           SELECT 1 FROM context_work_continuations
           WHERE previous_context_package_id = package.id OR next_context_package_id = package.id
         )
         AND NOT EXISTS (SELECT 1 FROM materializations WHERE context_package_id = package.id)`,
    )
    .all(cutoff) as Array<{ id: unknown }>;
  for (const candidate of candidates) {
    const id = String(candidate.id);
    db.prepare("DELETE FROM context_package_resources WHERE context_package_id = ?").run(id);
    db.prepare("DELETE FROM context_packages WHERE id = ?").run(id);
  }
  return candidates.length;
}

export function resolveContextScope(
  db: CanvasStoreDatabase,
  input: ResolveContextScopeInput,
): ResolvedCanvasContextScope {
  const graph = createGraphManager(db);
  const selectedObjectIds = uniqueSorted(input.selectedObjectIds).filter((id) =>
    graph.getObject(id),
  );
  const explicitExtraObjectIds = uniqueSorted(input.explicitExtraObjectIds ?? []).filter((id) =>
    graph.getObject(id),
  );
  let selectedPresentationIds = uniqueSorted(input.selectedPresentationIds ?? []).filter((id) => {
    const presentation = graph.getPresentation(id);
    return (
      presentation?.status === "visible" &&
      Boolean(presentation.objectId) &&
      selectedObjectIds.includes(presentation.objectId!)
    );
  });
  const rootObjectId = selectedObjectIds[0];
  const workspace = rootObjectId ? graph.containingWorkspaceForObject(rootObjectId) : undefined;
  const relations = graph
    .listRelations()
    .filter((relation) => relation.status === "confirmed")
    .sort((left, right) => left.id.localeCompare(right.id));
  const candidateRelatedObjectIds = uniqueSorted(
    relations.flatMap((relation) => {
      if (relation.kind === "contains" && relation.targetObjectId === rootObjectId) return [];
      if (selectedObjectIds.includes(relation.sourceObjectId)) return [relation.targetObjectId];
      if (selectedObjectIds.includes(relation.targetObjectId)) return [relation.sourceObjectId];
      return [];
    }),
  );
  const kind = input.scopeKind ?? (workspace ? "workspace" : "selected_object");
  if (kind === "whole_canvas" && !input.canvasId) {
    throw new Error("Whole-canvas context scope requires a canvas id.");
  }
  const traversalRelationIds = traversalRelationIdsForKind(kind, selectedObjectIds, relations);
  const workspaceMemberIds =
    kind === "workspace" && workspace
      ? relations
          .filter(
            (relation) => relation.kind === "contains" && relation.sourceObjectId === workspace.id,
          )
          .map((relation) => relation.targetObjectId)
      : [];
  const traversalObjectIds = relationEndpointIds(traversalRelationIds, relations);
  const canvasObjectIds =
    kind === "whole_canvas" && input.canvasId
      ? graph
          .listPresentations(input.canvasId)
          .filter(
            (presentation) => presentation.status === "visible" && Boolean(presentation.objectId),
          )
          .map((presentation) => presentation.objectId!)
      : [];
  if (kind === "whole_canvas" && input.canvasId) {
    selectedPresentationIds = uniqueSorted([
      ...selectedPresentationIds,
      ...graph
        .listPresentations(input.canvasId)
        .filter(
          (presentation) => presentation.status === "visible" && Boolean(presentation.objectId),
        )
        .map((presentation) => presentation.id),
    ]);
  }
  const includedObjectIds = uniqueSorted([
    ...selectedObjectIds,
    ...explicitExtraObjectIds,
    ...(kind === "direct_neighbors" ? candidateRelatedObjectIds : []),
    ...traversalObjectIds,
    ...canvasObjectIds,
    ...workspaceMemberIds,
    ...(kind === "workspace" && workspace ? [workspace.id] : []),
  ]);
  const relationIds = relations
    .filter(
      (relation) =>
        traversalRelationIds.includes(relation.id) ||
        (includedObjectIds.includes(relation.sourceObjectId) &&
          includedObjectIds.includes(relation.targetObjectId)),
    )
    .map((relation) => relation.id);
  const excludedObjectIds = uniqueSorted(
    candidateRelatedObjectIds.filter((objectId) => !includedObjectIds.includes(objectId)),
  );

  return {
    kind,
    canvasId: input.canvasId,
    rootObjectId,
    selectedObjectIds,
    selectedPresentationIds,
    candidateRelatedObjectIds,
    workspaceId: workspace?.id,
    explicitExtraObjectIds,
    excludedObjectIds,
    relationIds,
  };
}

function traversalRelationIdsForKind(
  kind: ResolvedCanvasContextScope["kind"],
  selectedObjectIds: string[],
  relations: CanvasRelationRecord[],
) {
  if (kind === "selected_subgraph") {
    return relations
      .filter(
        (relation) =>
          selectedObjectIds.includes(relation.sourceObjectId) &&
          selectedObjectIds.includes(relation.targetObjectId),
      )
      .map((relation) => relation.id);
  }
  if (kind === "provenance_chain") {
    return traverseRelations(selectedObjectIds, relations, (relation, frontier) => {
      if (!["produced", "derived_from"].includes(relation.kind)) return undefined;
      if (frontier.has(relation.sourceObjectId)) return relation.targetObjectId;
      if (frontier.has(relation.targetObjectId)) return relation.sourceObjectId;
      return undefined;
    });
  }
  if (kind === "branch") {
    return traverseRelations(selectedObjectIds, relations, (relation, frontier) => {
      if (!["produced", "derived_from"].includes(relation.kind)) return undefined;
      return frontier.has(relation.sourceObjectId) ? relation.targetObjectId : undefined;
    });
  }
  return [];
}

function traverseRelations(
  selectedObjectIds: string[],
  relations: CanvasRelationRecord[],
  nextObjectId: (relation: CanvasRelationRecord, frontier: Set<string>) => string | undefined,
) {
  const visitedObjects = new Set(selectedObjectIds);
  const visitedRelations = new Set<string>();
  let frontier = new Set(selectedObjectIds);
  while (frontier.size > 0) {
    const nextFrontier = new Set<string>();
    for (const relation of relations) {
      if (visitedRelations.has(relation.id)) continue;
      const next = nextObjectId(relation, frontier);
      if (!next) continue;
      visitedRelations.add(relation.id);
      if (!visitedObjects.has(next)) {
        visitedObjects.add(next);
        nextFrontier.add(next);
      }
    }
    frontier = nextFrontier;
  }
  return [...visitedRelations].sort((left, right) => left.localeCompare(right));
}

function relationEndpointIds(relationIds: string[], relations: CanvasRelationRecord[]) {
  const relationIdSet = new Set(relationIds);
  return uniqueSorted(
    relations
      .filter((relation) => relationIdSet.has(relation.id))
      .flatMap((relation) => [relation.sourceObjectId, relation.targetObjectId]),
  );
}

export function buildContextPackage(
  db: CanvasStoreDatabase,
  input: BuildContextPackageInput,
): CanvasContextPackageRecord {
  const graph = createGraphManager(db);
  const objectById = new Map(graph.listObjects().map((object) => [object.id, object]));
  const relationById = new Map(graph.listRelations().map((relation) => [relation.id, relation]));
  const workspace = input.scope.workspaceId
    ? graph.getWorkspace(input.scope.workspaceId)
    : undefined;
  const includedObjectIds = packageObjectIds(input.scope, relationById);
  const selectedPresentationByObjectId = selectedPresentationsByObject(graph, input.scope);
  let remainingBudget = input.tokenBudget ?? defaultTokenBudget;
  const packageObjects: CanvasContextPackageObject[] = [];

  for (const objectId of includedObjectIds) {
    const object = objectById.get(objectId);
    if (!object || object.status === "archived") continue;
    const inclusion = objectInclusion(input.scope, objectId);
    const packaged = packageObject(
      objectForPresentationPolicy(db, object, selectedPresentationByObjectId.get(objectId)),
      inclusion,
      remainingBudget,
    );
    remainingBudget -= packaged.content ? estimateObjectTokens(packaged.content) : 0;
    packageObjects.push(packaged);
  }

  const selectedObjects = packageObjects.filter((object) =>
    input.scope.selectedObjectIds.includes(object.id),
  );
  const relationSummary = input.scope.relationIds
    .map((relationId) => relationById.get(relationId))
    .filter((relation): relation is CanvasRelationRecord => Boolean(relation))
    .map((relation) => ({
      id: relation.id,
      sourceObjectId: relation.sourceObjectId,
      targetObjectId: relation.targetObjectId,
      kind: relation.kind,
      status: relation.status,
      origin: relation.origin,
      rationale: relation.rationale,
    }));
  const excludedObjects = input.scope.excludedObjectIds.map((id) => ({
    id,
    reason: "Related to the selection but outside the resolved scope.",
  }));
  const record: CanvasContextPackageRecord = {
    id: input.id,
    scope: input.scope,
    objective: input.objective,
    selectedObjects,
    includedObjects: packageObjects,
    relationSummary,
    workspace: workspace
      ? {
          id: workspace.id,
          title: workspace.title,
          objective: workspace.objective,
          instructions: workspace.instructions,
        }
      : undefined,
    excludedObjects,
    permissions: workspace?.permissions,
    tokenEstimate: estimateObjectTokens({
      objective: input.objective,
      objects: packageObjects,
      relations: relationSummary,
      workspace,
    }),
    createdAt: input.timestamp,
  };

  let packageInserted = false;
  try {
    db.prepare(
      `
    INSERT INTO context_packages (
      id,
      scope_json,
      objective,
      package_json,
      token_estimate,
      created_at
    )
    VALUES (?, ?, ?, ?, ?, ?)
    `,
    ).run(
      record.id,
      JSON.stringify(record.scope),
      record.objective,
      JSON.stringify(record),
      record.tokenEstimate,
      record.createdAt,
    );
    packageInserted = true;
    pinSourceResources(db, record.id, packageObjects, objectById, selectedPresentationByObjectId);
  } catch (error) {
    if (packageInserted) {
      db.prepare("DELETE FROM context_package_resources WHERE context_package_id = ?").run(
        record.id,
      );
      db.prepare("DELETE FROM context_packages WHERE id = ?").run(record.id);
    }
    throw error;
  }
  return record;
}

function pinSourceResources(
  db: CanvasStoreDatabase,
  contextPackageId: string,
  packageObjects: CanvasContextPackageObject[],
  objectById: Map<string, CanvasObjectRecord>,
  selectedPresentationByObjectId: Map<string, CanvasPresentationRecord>,
) {
  for (const packaged of packageObjects) {
    const object = objectById.get(packaged.id);
    if (object?.referencedRecordKind !== "source_item" || !object.referencedRecordId) {
      continue;
    }
    const sourceItem = db
      .prepare("SELECT * FROM source_items WHERE id = ?")
      .get(object.referencedRecordId) as Record<string, unknown> | undefined;
    if (!sourceItem) continue;
    const required = packaged.inclusion === "selected" || packaged.inclusion === "extra";
    const selectedPresentation = selectedPresentationByObjectId.get(object.id);
    const policy = selectedPresentation?.metadata?.sourceRevisionPolicy;
    const revisionId = resolvePresentationSourceRevisionId(
      sourceItem.current_revision_id ? String(sourceItem.current_revision_id) : undefined,
      selectedPresentation?.metadata,
    );
    const revision = revisionId
      ? (db.prepare("SELECT * FROM source_revisions WHERE id = ?").get(revisionId) as
          | Record<string, unknown>
          | undefined)
      : undefined;
    if (
      policy === "pinned" &&
      (!revision || String(revision.source_item_id) !== object.referencedRecordId)
    ) {
      throw new Error(
        `Pinned source revision is unavailable for presentation ${selectedPresentation?.id}.`,
      );
    }
    const manifest = revision
      ? (db
          .prepare(
            `
              SELECT blob_sha256 AS blobSha256, role, file_name AS fileName
              FROM source_revision_resources
              WHERE source_revision_id = ?
                AND blob_sha256 IS NOT NULL
                AND availability = 'managed'
              ORDER BY ordinal
            `,
          )
          .all(revisionId) as Array<{
          blobSha256: string;
          role: string;
          fileName: string;
        }>)
      : [];
    if (!revision || manifest.length === 0) {
      db.prepare(
        `
        INSERT INTO context_package_resources (
          id, context_package_id, source_item_id, source_revision_id,
          blob_sha256, role, path_hint, required, delivery,
          trust_level, sensitivity, inclusion_reason
        ) VALUES (?, ?, ?, ?, NULL, 'primary', NULL, ?, ?, ?, ?, ?)
      `,
      ).run(
        stableId(`context-resource:${contextPackageId}:${object.referencedRecordId}:missing`),
        contextPackageId,
        object.referencedRecordId,
        revisionId ?? null,
        required ? 1 : 0,
        revision ? "source_only" : "materialized_file",
        revision ? String(revision.trust_level) : "untrusted_external",
        revision ? String(revision.sensitivity) : "internal",
        revision
          ? "Source is retained as a provider- or host-bound reference without copied bytes."
          : "Source was selected before any revision was captured.",
      );
      continue;
    }
    for (const entry of manifest) {
      db.prepare(
        `
        INSERT INTO context_package_resources (
          id, context_package_id, source_item_id, source_revision_id,
          blob_sha256, role, path_hint, required, delivery,
          trust_level, sensitivity, inclusion_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'materialized_file', ?, ?, ?)
      `,
      ).run(
        stableId(
          `context-resource:${contextPackageId}:${revisionId}:${entry.blobSha256}:${entry.role}`,
        ),
        contextPackageId,
        object.referencedRecordId,
        revisionId,
        entry.blobSha256,
        entry.role,
        entry.fileName,
        required ? 1 : 0,
        String(revision.trust_level),
        String(revision.sensitivity),
        `Pinned from ${packaged.inclusion} source object ${packaged.id}.`,
      );
    }
  }
}

function selectedPresentationsByObject(
  graph: ReturnType<typeof createGraphManager>,
  scope: ResolvedCanvasContextScope,
) {
  const presentations = new Map<string, CanvasPresentationRecord>();
  for (const id of scope.selectedPresentationIds ?? []) {
    const presentation = graph.getPresentation(id);
    if (!presentation?.objectId || presentation.status !== "visible") continue;
    const existing = presentations.get(presentation.objectId);
    if (
      existing &&
      (existing.metadata?.sourceRevisionPolicy !== presentation.metadata?.sourceRevisionPolicy ||
        existing.metadata?.pinnedSourceRevisionId !== presentation.metadata?.pinnedSourceRevisionId)
    ) {
      throw new Error(
        `Context scope selects conflicting source revision policies for object ${presentation.objectId}.`,
      );
    }
    presentations.set(presentation.objectId, presentation);
  }
  return presentations;
}

function objectForPresentationPolicy(
  db: CanvasStoreDatabase,
  object: CanvasObjectRecord,
  presentation: CanvasPresentationRecord | undefined,
): CanvasObjectRecord {
  const metadata = presentation?.metadata;
  if (
    object.referencedRecordKind !== "source_item" ||
    metadata?.sourceRevisionPolicy !== "pinned"
  ) {
    return object;
  }
  const pinnedRevisionId = resolvePresentationSourceRevisionId(undefined, metadata);
  if (!pinnedRevisionId) {
    throw new Error(`Pinned source revision is unavailable for presentation ${presentation?.id}.`);
  }
  const revision = db
    .prepare(
      `SELECT metadata_json, content_hash
       FROM source_revisions
       WHERE id = ? AND source_item_id = ?`,
    )
    .get(pinnedRevisionId, object.referencedRecordId) as
    | { metadata_json?: unknown; content_hash?: unknown }
    | undefined;
  if (!revision) {
    throw new Error(`Pinned source revision is unavailable for presentation ${presentation?.id}.`);
  }
  const revisionMetadata = jsonRecord(revision.metadata_json);
  const primaryResource = db
    .prepare(
      `SELECT file_name, COALESCE(detected_media_type, declared_media_type) AS media_type
       FROM source_revision_resources
       WHERE source_revision_id = ?
       ORDER BY CASE role WHEN 'primary' THEN 0 ELSE 1 END, ordinal
       LIMIT 1`,
    )
    .get(pinnedRevisionId) as { file_name?: unknown; media_type?: unknown } | undefined;
  const pinnedSummary =
    typeof revisionMetadata.summary === "string" && revisionMetadata.summary.trim()
      ? revisionMetadata.summary
      : undefined;
  const pinnedContentHash =
    typeof revision.content_hash === "string" ? revision.content_hash : undefined;
  const pinnedMediaType =
    typeof primaryResource?.media_type === "string"
      ? primaryResource.media_type
      : typeof revisionMetadata.mediaType === "string"
        ? revisionMetadata.mediaType
        : undefined;
  const pinnedFileName =
    typeof primaryResource?.file_name === "string"
      ? primaryResource.file_name
      : typeof revisionMetadata.fileName === "string"
        ? revisionMetadata.fileName
        : undefined;
  return {
    ...object,
    content: {
      ...(object.content ?? {}),
      ...(pinnedSummary ? { sub: pinnedSummary, summary: pinnedSummary } : {}),
      dataMeta: `Pinned revision ${pinnedRevisionId.slice(0, 12)}`,
    },
    metadata: {
      ...(object.metadata ?? {}),
      sourceRevisionId: pinnedRevisionId,
      ...(pinnedSummary ? { summary: pinnedSummary } : {}),
      ...(pinnedContentHash ? { contentHash: pinnedContentHash } : {}),
      ...(pinnedMediaType ? { mediaType: pinnedMediaType } : {}),
      ...(pinnedFileName ? { fileName: pinnedFileName } : {}),
    },
  };
}

function jsonRecord(value: unknown): Record<string, unknown> {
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

export function resolvePresentationSourceRevisionId(
  currentRevisionId: string | undefined,
  metadata: Record<string, unknown> | undefined,
) {
  if (metadata?.sourceRevisionPolicy !== "pinned") return currentRevisionId;
  const pinnedRevisionId = metadata.pinnedSourceRevisionId;
  if (typeof pinnedRevisionId !== "string" || !pinnedRevisionId) {
    throw new Error("Pinned source presentation requires an exact revision id.");
  }
  return pinnedRevisionId;
}

export function getContextPackage(
  db: CanvasStoreDatabase,
  id: string,
): CanvasContextPackageRecord | undefined {
  const row = db.prepare("SELECT * FROM context_packages WHERE id = ?").get(id);
  return row ? contextPackageFromRow(row as Record<string, unknown>) : undefined;
}

function packageObjectIds(
  scope: ResolvedCanvasContextScope,
  relationById: Map<string, CanvasRelationRecord>,
) {
  const ids = [...scope.selectedObjectIds, ...scope.explicitExtraObjectIds];
  if (scope.kind === "workspace" && scope.workspaceId) ids.push(scope.workspaceId);
  for (const relationId of scope.relationIds) {
    const relation = relationById.get(relationId);
    if (!relation) continue;
    ids.push(relation.sourceObjectId, relation.targetObjectId);
  }
  return uniqueSorted(ids).filter((id) => !scope.excludedObjectIds.includes(id));
}

function objectInclusion(
  scope: ResolvedCanvasContextScope,
  objectId: string,
): CanvasContextPackageObject["inclusion"] {
  if (scope.selectedObjectIds.includes(objectId)) return "selected";
  if (scope.explicitExtraObjectIds.includes(objectId)) return "extra";
  if (scope.workspaceId === objectId || scope.kind === "workspace") return "workspace";
  return "related";
}

function packageObject(
  object: CanvasObjectRecord,
  inclusion: CanvasContextPackageObject["inclusion"],
  remainingBudget: number,
): CanvasContextPackageObject {
  const summary = summaryForObject(object);
  const base = {
    id: object.id,
    kind: object.kind,
    title: object.title,
    summary,
    inclusion,
  };
  if (object.content && estimateObjectTokens(object.content) <= remainingBudget) {
    return { ...base, content: object.content };
  }
  return {
    ...base,
    omissionReason: "Full content exceeded the context token budget; stored summary only.",
  };
}

function summaryForObject(object: CanvasObjectRecord) {
  const metadataSummary = object.metadata?.summary;
  if (typeof metadataSummary === "string" && metadataSummary.trim()) return metadataSummary;
  const contentSummary = object.content?.summary;
  if (typeof contentSummary === "string" && contentSummary.trim()) return contentSummary;
  return undefined;
}

function estimateObjectTokens(value: unknown) {
  return Math.ceil(JSON.stringify(value).length / 4);
}

function uniqueSorted(values: string[]) {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}
