import type { SourceItemRecord } from "@agent-canvas/shared";
import type { ExternalDataAuditRecorder } from "../audit";
import type { createContentStore } from "../content-store";
import type { ExternalDataDatabase } from "../database";
import { sourceItemFromRow } from "../records";

const DAY_MS = 86_400_000;

export type SourcePurgePreview = {
  sourceItemId: string;
  deletedAt: string;
  deletedBy?: string;
  eligibleAt: string;
  revisionIds: string[];
  eligibleRevisionIds: string[];
  retainedRevisionIds: string[];
  blobHashes: string[];
  originalBlobsBecomingUnreferenced: Array<{ sha256: string; sizeBytes: number }>;
  derivedBlobsBecomingUnreferenced: Array<{ sha256: string; sizeBytes: number }>;
  activeHolds: Array<{
    id: string;
    blobSha256: string;
    holderKind: string;
    holderId: string;
    reason: string;
    durability: string;
    expiresAt?: string;
  }>;
  immediatelyReclaimableBytes: number;
  eventuallyReclaimableBytes: number;
  blockers: Array<{ kind: string; id: string }>;
  canPurge: boolean;
};

export type SourceDeletePreview = {
  sourceItemId: string;
  objectIds: string[];
  presentationIds: string[];
  canvasIds: string[];
  relationIds: string[];
};

/** Durable source lifecycle. Physical blob collection is deliberately separate
 * and delegated to the recoverable collector in gc.ts. */
export function createSourceLifecycle({
  db,
  contentStore,
  now,
  recordAudit,
  graceDays = 30,
  blobGraceDays = 7,
  assertLocalWritable = () => undefined,
  emitCanvasDelta,
}: {
  db: ExternalDataDatabase;
  contentStore: ReturnType<typeof createContentStore>;
  now: () => string;
  recordAudit?: ExternalDataAuditRecorder;
  graceDays?: number;
  blobGraceDays?: number;
  assertLocalWritable?: (action: string) => void;
  emitCanvasDelta?: (canvasId: string) => void;
}) {
  if (!Number.isSafeInteger(graceDays) || graceDays < 1 || graceDays > 3_650) {
    throw new Error("Source deletion grace period must be between one and 3650 days.");
  }
  if (!Number.isSafeInteger(blobGraceDays) || blobGraceDays < 0 || blobGraceDays > 3_650) {
    throw new Error("Blob collection grace period must be between zero and 3650 days.");
  }

  const previewSoftDelete = (sourceItemId: string): SourceDeletePreview => {
    if (!get(sourceItemId)) throw new Error("Unknown source item.");
    const objects = db
      .prepare(
        "SELECT id FROM objects WHERE referenced_record_kind = 'source_item' AND referenced_record_id = ? AND status != 'archived' ORDER BY id",
      )
      .all(sourceItemId) as Array<{ id: unknown }>;
    const objectIds = objects.map((row) => String(row.id));
    if (!objectIds.length) {
      return { sourceItemId, objectIds: [], presentationIds: [], canvasIds: [], relationIds: [] };
    }
    const marks = objectIds.map(() => "?").join(", ");
    const presentations = db
      .prepare(
        `SELECT id, canvas_id FROM presentations WHERE object_id IN (${marks}) AND status = 'visible' ORDER BY canvas_id, id`,
      )
      .all(...objectIds) as Array<{ id: unknown; canvas_id: unknown }>;
    const relations = db
      .prepare(
        `SELECT id FROM relations WHERE (source_object_id IN (${marks}) OR target_object_id IN (${marks})) AND status != 'archived' ORDER BY id`,
      )
      .all(...objectIds, ...objectIds) as Array<{ id: unknown }>;
    return {
      sourceItemId,
      objectIds,
      presentationIds: presentations.map((row) => String(row.id)),
      canvasIds: [...new Set(presentations.map((row) => String(row.canvas_id)))],
      relationIds: relations.map((row) => String(row.id)),
    };
  };

  const softDelete = (
    sourceItemId: string,
    { actorId, correlationId }: { actorId?: string; correlationId?: string } = {},
  ) => {
    assertLocalWritable("Soft-delete source");
    const item = get(sourceItemId);
    if (!item) throw new Error("Unknown source item.");
    if (item.state === "deleted") {
      const deletion = deletionMetadata(sourceItemId, item.deletedAt!);
      return { item, alreadyDeleted: true as const, eligibleAt: deletion.eligibleAt };
    }
    let preview: ReturnType<typeof previewSoftDelete>;
    const timestamp = now();
    db.exec("BEGIN IMMEDIATE");
    try {
      preview = previewSoftDelete(sourceItemId);
      db.prepare(
        "UPDATE source_items SET state = 'deleted', deleted_at = ?, last_seen_at = ? WHERE id = ? AND state != 'deleted'",
      ).run(timestamp, timestamp, sourceItemId);
      const rememberRelation = db.prepare(
        `
          INSERT INTO source_relation_tombstones (
            relation_id, source_item_id, prior_status, archived_at
          )
          SELECT id, ?, status, ?
          FROM relations
          WHERE id = ? AND status IN ('proposed', 'confirmed', 'rejected')
          ON CONFLICT (relation_id) DO NOTHING
        `,
      );
      for (const relationId of preview.relationIds) {
        rememberRelation.run(sourceItemId, timestamp, relationId);
      }
      const rememberPresentation = db.prepare(
        `
          INSERT INTO source_presentation_tombstones (
            presentation_id, source_item_id, archived_at
          ) VALUES (?, ?, ?)
          ON CONFLICT (presentation_id) DO UPDATE SET
            source_item_id = excluded.source_item_id,
            archived_at = excluded.archived_at
        `,
      );
      for (const presentationId of preview.presentationIds) {
        rememberPresentation.run(presentationId, sourceItemId, timestamp);
      }
      for (const objectId of preview.objectIds) {
        db.prepare(
          "UPDATE objects SET status = 'archived', archived_at = COALESCE(archived_at, ?), updated_at = ? WHERE id = ?",
        ).run(timestamp, timestamp, objectId);
        db.prepare(
          "UPDATE presentations SET status = 'archived', updated_at = ? WHERE object_id = ? AND status = 'visible'",
        ).run(timestamp, objectId);
        db.prepare(
          "UPDATE relations SET status = 'archived', updated_at = ? WHERE (source_object_id = ? OR target_object_id = ?) AND status != 'archived'",
        ).run(timestamp, objectId, objectId);
      }
      recordAudit?.({
        action: "source.delete.soft",
        actorKind: "user",
        actorId,
        sourceItemId,
        outcome: "succeeded",
        detail: {
          deletedAt: timestamp,
          eligibleAt: eligibleAt(timestamp),
          objectIds: preview.objectIds,
          presentationIds: preview.presentationIds,
          relationIds: preview.relationIds,
          correlationId,
        },
      });
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    const deleted = get(sourceItemId)!;
    for (const canvasId of preview.canvasIds) emitCanvasDelta?.(canvasId);
    return {
      item: deleted,
      alreadyDeleted: false as const,
      eligibleAt: eligibleAt(timestamp),
      preview,
    };
  };

  const previewRestore = (sourceItemId: string): SourceDeletePreview => {
    const item = get(sourceItemId);
    if (!item) throw new Error("Unknown source item.");
    if (item.state !== "deleted") throw new Error("Only soft-deleted sources can be restored.");
    const objects = db
      .prepare(
        "SELECT id FROM objects WHERE referenced_record_kind = 'source_item' AND referenced_record_id = ? AND status = 'archived' ORDER BY id",
      )
      .all(sourceItemId) as Array<{ id: unknown }>;
    const objectIds = objects.map((row) => String(row.id));
    if (!objectIds.length) {
      return { sourceItemId, objectIds: [], presentationIds: [], canvasIds: [], relationIds: [] };
    }
    const marks = objectIds.map(() => "?").join(", ");
    const presentations = db
      .prepare(
        `
          SELECT presentation.id, presentation.canvas_id
          FROM source_presentation_tombstones tombstone
          JOIN presentations presentation ON presentation.id = tombstone.presentation_id
          WHERE tombstone.source_item_id = ?
            AND presentation.object_id IN (${marks})
            AND presentation.status = 'archived'
          ORDER BY presentation.canvas_id, presentation.id
        `,
      )
      .all(sourceItemId, ...objectIds) as Array<{ id: unknown; canvas_id: unknown }>;
    const objectIdSet = new Set(objectIds);
    const relations = db
      .prepare(
        `
          SELECT relation.id, relation.source_object_id, relation.target_object_id,
                 source.status AS source_status, target.status AS target_status
          FROM source_relation_tombstones tombstone
          JOIN relations relation ON relation.id = tombstone.relation_id
          JOIN objects source ON source.id = relation.source_object_id
          JOIN objects target ON target.id = relation.target_object_id
          WHERE (relation.source_object_id IN (${marks}) OR relation.target_object_id IN (${marks}))
            AND relation.status = 'archived'
          ORDER BY relation.id
        `,
      )
      .all(...objectIds, ...objectIds) as Array<{
      id: unknown;
      source_object_id: unknown;
      target_object_id: unknown;
      source_status: unknown;
      target_status: unknown;
    }>;
    return {
      sourceItemId,
      objectIds,
      presentationIds: presentations.map((row) => String(row.id)),
      canvasIds: [...new Set(presentations.map((row) => String(row.canvas_id)))],
      relationIds: relations
        .filter(
          (row) =>
            (row.source_status === "active" || objectIdSet.has(String(row.source_object_id))) &&
            (row.target_status === "active" || objectIdSet.has(String(row.target_object_id))),
        )
        .map((row) => String(row.id)),
    };
  };

  const restore = async (
    sourceItemId: string,
    {
      presentationIds = [],
      actorId,
      correlationId,
    }: { presentationIds?: string[]; actorId?: string; correlationId?: string } = {},
  ) => {
    assertLocalWritable("Restore source");
    const item = get(sourceItemId);
    if (!item) throw new Error("Unknown source item.");
    if (item.state !== "deleted") return { item, restored: false as const };
    const timestamp = now();
    const nextState = await readyState(sourceItemId);
    const archivedObjects = db
      .prepare(
        "SELECT id FROM objects WHERE referenced_record_kind = 'source_item' AND referenced_record_id = ? AND status = 'archived' ORDER BY id",
      )
      .all(sourceItemId) as Array<{ id: unknown }>;
    const objectIds = archivedObjects.map((row) => String(row.id));
    const selected = [...new Set(presentationIds)];
    const canvasIds: string[] = [];
    const restoredRelations: Array<{ id: string; status: string }> = [];
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        "UPDATE source_items SET state = ?, deleted_at = NULL, last_seen_at = ? WHERE id = ? AND state = 'deleted'",
      ).run(nextState, timestamp, sourceItemId);
      for (const objectId of objectIds) {
        db.prepare(
          "UPDATE objects SET status = 'active', archived_at = NULL, updated_at = ? WHERE id = ?",
        ).run(timestamp, objectId);
      }
      if (objectIds.length) {
        const marks = objectIds.map(() => "?").join(", ");
        const rows = db
          .prepare(
            `
              SELECT relation.id, tombstone.prior_status
              FROM source_relation_tombstones tombstone
              JOIN relations relation ON relation.id = tombstone.relation_id
              JOIN objects source ON source.id = relation.source_object_id
              JOIN objects target ON target.id = relation.target_object_id
              WHERE (relation.source_object_id IN (${marks})
                     OR relation.target_object_id IN (${marks}))
                AND relation.status = 'archived'
                AND source.status = 'active'
                AND target.status = 'active'
              ORDER BY relation.id
            `,
          )
          .all(...objectIds, ...objectIds) as Array<{ id: unknown; prior_status: unknown }>;
        const restoreRelation = db.prepare(
          "UPDATE relations SET status = ?, updated_at = ? WHERE id = ? AND status = 'archived'",
        );
        const removeTombstone = db.prepare(
          "DELETE FROM source_relation_tombstones WHERE relation_id = ?",
        );
        for (const row of rows) {
          const id = String(row.id);
          const status = String(row.prior_status);
          restoreRelation.run(status, timestamp, id);
          removeTombstone.run(id);
          restoredRelations.push({ id, status });
        }
        db.prepare(
          `
            DELETE FROM source_relation_tombstones
            WHERE relation_id IN (
              SELECT relation.id
              FROM relations relation
              WHERE (relation.source_object_id IN (${marks})
                     OR relation.target_object_id IN (${marks}))
                AND relation.status != 'archived'
            )
          `,
        ).run(...objectIds, ...objectIds);
        if (restoredRelations.length) {
          const relationMarks = restoredRelations.map(() => "?").join(", ");
          const rows = db
            .prepare(
              `SELECT DISTINCT canvas_id FROM edge_presentations WHERE relation_id IN (${relationMarks}) AND status = 'visible'`,
            )
            .all(...restoredRelations.map((relation) => relation.id)) as Array<{
            canvas_id: unknown;
          }>;
          canvasIds.push(...rows.map((row) => String(row.canvas_id)));
        }
      }
      if (selected.length) {
        if (!objectIds.length) throw new Error("Source has no restorable graph object.");
        const presentationMarks = selected.map(() => "?").join(", ");
        const objectMarks = objectIds.map(() => "?").join(", ");
        const rows = db
          .prepare(
            `
              SELECT presentation.id, presentation.canvas_id
              FROM presentations presentation
              JOIN source_presentation_tombstones tombstone
                ON tombstone.presentation_id = presentation.id
               AND tombstone.source_item_id = ?
              WHERE presentation.id IN (${presentationMarks})
                AND presentation.object_id IN (${objectMarks})
                AND presentation.status = 'archived'
            `,
          )
          .all(sourceItemId, ...selected, ...objectIds) as Array<{
          id: unknown;
          canvas_id: unknown;
        }>;
        if (rows.length !== selected.length) {
          throw new Error("Restore selection contains an unavailable presentation.");
        }
        db.prepare(
          `UPDATE presentations SET status = 'visible', updated_at = ? WHERE id IN (${presentationMarks})`,
        ).run(timestamp, ...selected);
        canvasIds.push(...rows.map((row) => String(row.canvas_id)));
      }
      // A source restore is the end of this delete/undo cycle. Placements the
      // user did not select remain archived, but must not leak into a future
      // delete preview for the same source.
      db.prepare("DELETE FROM source_presentation_tombstones WHERE source_item_id = ?").run(
        sourceItemId,
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    const restored = get(sourceItemId)!;
    recordAudit?.({
      action: "source.delete.restore",
      actorKind: "user",
      actorId,
      sourceItemId,
      outcome: "succeeded",
      detail: {
        state: nextState,
        objectIds,
        restoredPresentationIds: selected,
        restoredRelations,
        correlationId,
      },
    });
    for (const canvasId of new Set(canvasIds)) emitCanvasDelta?.(canvasId);
    return {
      item: restored,
      restored: true as const,
      objectIds,
      presentationIds: selected,
      relations: restoredRelations,
    };
  };

  const previewPurge = (sourceItemId: string): SourcePurgePreview => {
    const item = get(sourceItemId);
    if (!item) throw new Error("Unknown source item.");
    if (item.state !== "deleted" || !item.deletedAt)
      throw new Error("Only soft-deleted sources can be purged.");
    const revisions = db
      .prepare("SELECT id FROM source_revisions WHERE source_item_id = ? ORDER BY captured_at, id")
      .all(sourceItemId) as Array<{ id: unknown }>;
    const revisionIds = revisions.map((row) => String(row.id));
    const originalBlobRows = db
      .prepare(
        `SELECT DISTINCT resource.blob_sha256 AS sha256, blob.size_bytes AS size_bytes
         FROM source_revision_resources resource
         JOIN source_revisions revision ON revision.id = resource.source_revision_id
         JOIN content_blobs blob ON blob.sha256 = resource.blob_sha256
         WHERE revision.source_item_id = ? AND resource.blob_sha256 IS NOT NULL
         UNION
         SELECT DISTINCT edit.edit_document_blob_sha256 AS sha256, blob.size_bytes AS size_bytes
         FROM source_image_edits edit
         JOIN content_blobs blob ON blob.sha256 = edit.edit_document_blob_sha256
         WHERE edit.source_item_id = ?`,
      )
      .all(sourceItemId, sourceItemId) as Array<{ sha256: unknown; size_bytes: unknown }>;
    const derivedBlobRows = db
      .prepare(
        `SELECT DISTINCT resource.blob_sha256 AS sha256, blob.size_bytes AS size_bytes
         FROM source_derived_resources resource
         JOIN source_derivations derivation ON derivation.id = resource.source_derivation_id
         JOIN source_revisions revision ON revision.id = derivation.source_revision_id
         JOIN content_blobs blob ON blob.sha256 = resource.blob_sha256
         WHERE revision.source_item_id = ?`,
      )
      .all(sourceItemId) as Array<{ sha256: unknown; size_bytes: unknown }>;
    const blobHashes = [
      ...new Set([...originalBlobRows, ...derivedBlobRows].map((row) => String(row.sha256))),
    ];
    const activeHolds = activeHoldsFor(blobHashes);
    const blockers = blockersFor(sourceItemId, revisionIds, blobHashes);
    const timestamp = now();
    const deletion = deletionMetadata(sourceItemId, item.deletedAt);
    const eligible = deletion.eligibleAt;
    if (Date.parse(timestamp) < Date.parse(eligible))
      blockers.unshift({ kind: "grace_period", id: eligible });
    const retained = retainedRevisionsFor(sourceItemId, revisionIds, activeHolds);
    const retainedRevisionIds = revisionIds.filter((id) => retained.has(id));
    const eligibleRevisionIds = revisionIds.filter((id) => !retained.has(id));
    const originalBlobsBecomingUnreferenced = reclaimableBlobRows(sourceItemId, originalBlobRows);
    const originalHashes = new Set(originalBlobsBecomingUnreferenced.map((blob) => blob.sha256));
    const derivedBlobsBecomingUnreferenced = reclaimableBlobRows(
      sourceItemId,
      derivedBlobRows,
    ).filter((blob) => !originalHashes.has(blob.sha256));
    const reclaimable = [...originalBlobsBecomingUnreferenced, ...derivedBlobsBecomingUnreferenced];
    const immediateCutoff = Date.parse(timestamp) - blobGraceDays * DAY_MS;
    const immediatelyReclaimableBytes = reclaimable.reduce((total, blob) => {
      const row = db
        .prepare(
          "SELECT COALESCE(verified_at, created_at) AS eligible_from FROM content_blobs WHERE sha256 = ?",
        )
        .get(blob.sha256) as { eligible_from?: unknown } | undefined;
      return row && Date.parse(String(row.eligible_from)) <= immediateCutoff
        ? total + blob.sizeBytes
        : total;
    }, 0);
    return {
      sourceItemId,
      deletedAt: item.deletedAt,
      deletedBy: deletion.actorId,
      eligibleAt: eligible,
      revisionIds,
      eligibleRevisionIds,
      retainedRevisionIds,
      blobHashes,
      originalBlobsBecomingUnreferenced,
      derivedBlobsBecomingUnreferenced,
      activeHolds,
      immediatelyReclaimableBytes,
      eventuallyReclaimableBytes: reclaimable.reduce((total, blob) => total + blob.sizeBytes, 0),
      blockers,
      canPurge: blockers.length === 0,
    };
  };

  const purge = (
    sourceItemId: string,
    { actorId, correlationId }: { actorId?: string; correlationId?: string } = {},
  ) => {
    assertLocalWritable("Purge source");
    const preview = previewPurge(sourceItemId);
    if (!preview.canPurge)
      throw new Error(
        `Source cannot be purged: ${preview.blockers.map((blocker) => blocker.kind).join(", ")}.`,
      );
    db.exec("BEGIN IMMEDIATE");
    try {
      // Repeat the review under the write lock; the caller cannot race a new
      // context package, hold, or restored state between preview and purge.
      const locked = previewPurge(sourceItemId);
      if (!locked.canPurge)
        throw new Error("Source purge became blocked by a concurrent reference.");
      db.prepare("DELETE FROM source_search WHERE source_item_id = ?").run(sourceItemId);
      db.prepare(
        `
          DELETE FROM source_relation_tombstones
          WHERE source_item_id = ?
             OR relation_id IN (
               SELECT relation.id
               FROM relations relation
               JOIN objects object
                 ON object.id = relation.source_object_id OR object.id = relation.target_object_id
               WHERE object.referenced_record_kind = 'source_item'
                 AND object.referenced_record_id = ?
             )
        `,
      ).run(sourceItemId, sourceItemId);
      db.prepare("DELETE FROM source_presentation_tombstones WHERE source_item_id = ?").run(
        sourceItemId,
      );
      db.prepare(
        "DELETE FROM source_derived_resources WHERE source_derivation_id IN (SELECT derivation.id FROM source_derivations derivation JOIN source_revisions revision ON revision.id = derivation.source_revision_id WHERE revision.source_item_id = ?)",
      ).run(sourceItemId);
      db.prepare(
        "DELETE FROM source_derivations WHERE source_revision_id IN (SELECT id FROM source_revisions WHERE source_item_id = ?)",
      ).run(sourceItemId);
      db.prepare("DELETE FROM source_image_edits WHERE source_item_id = ?").run(sourceItemId);
      db.prepare(
        "DELETE FROM source_revision_resources WHERE source_revision_id IN (SELECT id FROM source_revisions WHERE source_item_id = ?)",
      ).run(sourceItemId);
      db.prepare("DELETE FROM source_origin_bindings WHERE source_item_id = ?").run(sourceItemId);
      db.prepare("DELETE FROM source_revisions WHERE source_item_id = ?").run(sourceItemId);
      db.prepare("DELETE FROM source_items WHERE id = ? AND state = 'deleted'").run(sourceItemId);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    recordAudit?.({
      action: "source.delete.purge",
      actorKind: "user",
      actorId,
      sourceItemId,
      outcome: "succeeded",
      detail: {
        revisionCount: preview.revisionIds.length,
        blobCount: preview.blobHashes.length,
        correlationId,
      },
    });
    return preview;
  };

  const get = (sourceItemId: string): SourceItemRecord | undefined => {
    const row = db.prepare("SELECT * FROM source_items WHERE id = ?").get(sourceItemId);
    return row ? sourceItemFromRow(row as Record<string, unknown>) : undefined;
  };
  const eligibleAt = (deletedAt: string) =>
    new Date(Date.parse(deletedAt) + graceDays * DAY_MS).toISOString();

  const deletionMetadata = (sourceItemId: string, deletedAt: string) => {
    const row = db
      .prepare(
        `SELECT actor_id, json_extract(detail_json, '$.eligibleAt') AS eligible_at
         FROM external_data_audit
         WHERE source_item_id = ?
           AND action = 'source.delete.soft'
           AND outcome = 'succeeded'
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
      )
      .get(sourceItemId) as { actor_id?: unknown; eligible_at?: unknown } | undefined;
    const persisted = typeof row?.eligible_at === "string" ? row.eligible_at : undefined;
    return {
      actorId: typeof row?.actor_id === "string" ? row.actor_id : undefined,
      eligibleAt:
        persisted && Number.isFinite(Date.parse(persisted))
          ? new Date(persisted).toISOString()
          : eligibleAt(deletedAt),
    };
  };

  const activeHoldsFor = (blobHashes: string[]): SourcePurgePreview["activeHolds"] => {
    if (!blobHashes.length) return [];
    const marks = blobHashes.map(() => "?").join(", ");
    return (
      db
        .prepare(
          `SELECT id, blob_sha256, holder_kind, holder_id, reason, durability, expires_at
           FROM content_holds
           WHERE blob_sha256 IN (${marks})
             AND (durability = 'durable' OR expires_at IS NULL OR expires_at > ?)
           ORDER BY blob_sha256, holder_kind, holder_id, id`,
        )
        .all(...blobHashes, now()) as Array<Record<string, unknown>>
    ).map((row) => ({
      id: String(row.id),
      blobSha256: String(row.blob_sha256),
      holderKind: String(row.holder_kind),
      holderId: String(row.holder_id),
      reason: String(row.reason),
      durability: String(row.durability),
      expiresAt: typeof row.expires_at === "string" ? row.expires_at : undefined,
    }));
  };

  const retainedRevisionsFor = (
    sourceItemId: string,
    revisionIds: string[],
    holds: SourcePurgePreview["activeHolds"],
  ) => {
    const retained = new Set<string>();
    const sourceWide = db
      .prepare(
        "SELECT 1 FROM context_package_resources WHERE source_item_id = ? AND source_revision_id IS NULL LIMIT 1",
      )
      .get(sourceItemId);
    if (sourceWide) revisionIds.forEach((id) => retained.add(id));
    const contextRows = db
      .prepare(
        "SELECT DISTINCT source_revision_id FROM context_package_resources WHERE source_revision_id IN (SELECT id FROM source_revisions WHERE source_item_id = ?) AND source_revision_id IS NOT NULL",
      )
      .all(sourceItemId) as Array<{ source_revision_id: unknown }>;
    contextRows.forEach((row) => retained.add(String(row.source_revision_id)));
    const running = db
      .prepare(
        "SELECT DISTINCT source_revision_id FROM source_derivations WHERE source_revision_id IN (SELECT id FROM source_revisions WHERE source_item_id = ?) AND state IN ('queued', 'running')",
      )
      .all(sourceItemId) as Array<{ source_revision_id: unknown }>;
    running.forEach((row) => retained.add(String(row.source_revision_id)));
    for (const hold of holds) {
      const rows = db
        .prepare(
          `SELECT DISTINCT revision.id
           FROM source_revisions revision
           LEFT JOIN source_revision_resources original
             ON original.source_revision_id = revision.id
           LEFT JOIN source_derivations derivation
             ON derivation.source_revision_id = revision.id
           LEFT JOIN source_derived_resources derived
             ON derived.source_derivation_id = derivation.id
           WHERE revision.source_item_id = ?
             AND (original.blob_sha256 = ? OR derived.blob_sha256 = ?)`,
        )
        .all(sourceItemId, hold.blobSha256, hold.blobSha256) as Array<{ id: unknown }>;
      rows.forEach((row) => retained.add(String(row.id)));
    }
    return retained;
  };

  const reclaimableBlobRows = (
    sourceItemId: string,
    rows: Array<{ sha256: unknown; size_bytes: unknown }>,
  ) => {
    const unique = new Map<string, number>();
    for (const row of rows) unique.set(String(row.sha256), Number(row.size_bytes));
    return [...unique.entries()]
      .filter(([sha256]) => !hasExternalBlobReference(sourceItemId, sha256))
      .map(([sha256, sizeBytes]) => ({ sha256, sizeBytes }))
      .sort((left, right) => left.sha256.localeCompare(right.sha256));
  };

  const hasExternalBlobReference = (sourceItemId: string, sha256: string) =>
    Boolean(
      db
        .prepare(
          `SELECT 1
           WHERE EXISTS (
             SELECT 1
             FROM source_revision_resources resource
             JOIN source_revisions revision ON revision.id = resource.source_revision_id
             WHERE resource.blob_sha256 = ? AND revision.source_item_id != ?
           )
           OR EXISTS (
             SELECT 1
             FROM source_image_edits edit
             WHERE edit.edit_document_blob_sha256 = ? AND edit.source_item_id != ?
           )
           OR EXISTS (
             SELECT 1
             FROM source_derived_resources resource
             JOIN source_derivations derivation ON derivation.id = resource.source_derivation_id
             JOIN source_revisions revision ON revision.id = derivation.source_revision_id
             WHERE resource.blob_sha256 = ? AND revision.source_item_id != ?
           )
           OR EXISTS (SELECT 1 FROM context_package_resources WHERE blob_sha256 = ?)
           OR EXISTS (
             SELECT 1 FROM content_holds
             WHERE blob_sha256 = ?
               AND (durability = 'durable' OR expires_at IS NULL OR expires_at > ?)
           )
           OR EXISTS (
             SELECT 1 FROM objects
             WHERE content_json LIKE '%' || ? || '%' OR metadata_json LIKE '%' || ? || '%'
           )
           LIMIT 1`,
        )
        .get(
          sha256,
          sourceItemId,
          sha256,
          sourceItemId,
          sha256,
          sourceItemId,
          sha256,
          sha256,
          now(),
          sha256,
          sha256,
        ),
    );

  const blockersFor = (sourceItemId: string, revisionIds: string[], blobHashes: string[]) => {
    const blockers: SourcePurgePreview["blockers"] = [];
    const contextRows = db
      .prepare(
        "SELECT id FROM context_package_resources WHERE source_item_id = ? OR source_revision_id IN (SELECT id FROM source_revisions WHERE source_item_id = ?)",
      )
      .all(sourceItemId, sourceItemId) as Array<{ id: unknown }>;
    blockers.push(...contextRows.map((row) => ({ kind: "context_package", id: String(row.id) })));
    const editLineageRows = db
      .prepare(
        `SELECT DISTINCT edit.source_revision_id AS id
         FROM source_image_edits edit
         JOIN source_revisions lineage
           ON lineage.id = edit.document_base_revision_id
           OR lineage.id = edit.parent_revision_id
         WHERE lineage.source_item_id = ? AND edit.source_item_id != ?`,
      )
      .all(sourceItemId, sourceItemId) as Array<{ id: unknown }>;
    blockers.push(
      ...editLineageRows.map((row) => ({ kind: "image_edit_lineage", id: String(row.id) })),
    );
    const objectRows = db
      .prepare(
        "SELECT id FROM objects WHERE referenced_record_kind = 'source_item' AND referenced_record_id = ? AND status != 'archived'",
      )
      .all(sourceItemId) as Array<{ id: unknown }>;
    blockers.push(...objectRows.map((row) => ({ kind: "graph_object", id: String(row.id) })));
    if (blobHashes.length) {
      const marks = blobHashes.map(() => "?").join(", ");
      const holdRows = db
        .prepare(
          `SELECT id FROM content_holds WHERE blob_sha256 IN (${marks}) AND (durability = 'durable' OR expires_at IS NULL OR expires_at > ?)`,
        )
        .all(...blobHashes, now()) as Array<{ id: unknown }>;
      blockers.push(...holdRows.map((row) => ({ kind: "content_hold", id: String(row.id) })));
    }
    if (revisionIds.length) {
      const marks = revisionIds.map(() => "?").join(", ");
      const running = db
        .prepare(
          `SELECT id FROM source_derivations WHERE source_revision_id IN (${marks}) AND state IN ('queued', 'running')`,
        )
        .all(...revisionIds) as Array<{ id: unknown }>;
      blockers.push(...running.map((row) => ({ kind: "derivation", id: String(row.id) })));
    }
    return blockers;
  };
  const readyState = async (sourceItemId: string) => {
    const managed = db
      .prepare(
        "SELECT resource.blob_sha256, resource.role FROM source_items item JOIN source_revision_resources resource ON resource.source_revision_id = item.current_revision_id WHERE item.id = ? AND resource.availability = 'managed' ORDER BY resource.ordinal",
      )
      .all(sourceItemId) as Array<{ blob_sha256: unknown; role: unknown }>;
    let managedReady = managed.some((resource) => resource.role === "primary");
    for (const resource of managed) {
      if (
        typeof resource.blob_sha256 !== "string" ||
        !(await contentStore.verify(resource.blob_sha256))
      ) {
        managedReady = false;
        break;
      }
    }
    if (managedReady) {
      return "ready_on_main";
    }
    const readyOrigin = db
      .prepare(
        "SELECT 1 FROM source_origin_bindings WHERE source_item_id = ? AND availability = 'ready' LIMIT 1",
      )
      .get(sourceItemId);
    return readyOrigin ? "host_bound" : "missing";
  };

  return {
    get,
    previewSoftDelete,
    softDelete,
    previewRestore,
    restore,
    previewPurge,
    purge,
  };
}
