import { createHash } from "node:crypto";
import type {
  SourceOriginAvailability,
  SourceOriginBindingRecord,
  SourceOriginKind,
  SourceRevisionRecord,
} from "@agent-canvas/shared";
import type { ExternalDataAuditRecorder } from "../audit";
import type { createContentStore } from "../content-store";
import type { ExternalDataDatabase } from "../database";
import { sourceItemFromRow, sourceOriginBindingFromRow, sourceRevisionFromRow } from "../records";

export type RelinkSourceOriginInput = {
  sourceItemId: string;
  kind: SourceOriginKind;
  hostId: string;
  locatorRef: string;
  displayHint?: string;
  filesystemIdentity?: Record<string, unknown>;
  fingerprint?: Record<string, unknown>;
};

/**
 * Origin bindings are intentionally separate from source/revision identity.
 * This module never opens a path: descriptor-safe native capture belongs at
 * the host boundary. It records the reviewed binding and applies a completed
 * immutable refresh only after its revision is already durable.
 */
export function createSourceOrigins({
  db,
  contentStore,
  now,
  recordAudit,
  assertLocalWritable = () => undefined,
}: {
  db: ExternalDataDatabase;
  contentStore: ReturnType<typeof createContentStore>;
  now: () => string;
  recordAudit?: ExternalDataAuditRecorder;
  assertLocalWritable?: (action: string) => void;
}) {
  const list = (sourceItemId: string) =>
    (
      db
        .prepare(
          "SELECT * FROM source_origin_bindings WHERE source_item_id = ? ORDER BY created_at, id",
        )
        .all(sourceItemId) as Record<string, unknown>[]
    ).map(sourceOriginBindingFromRow);

  const relink = (input: RelinkSourceOriginInput): SourceOriginBindingRecord => {
    assertLocalWritable("Relink source origin");
    sourceItem(input.sourceItemId);
    const kind = enumValue(
      input.kind,
      ["filesystem_path", "platform_bookmark", "connector_identity"] as const,
      "origin kind",
    );
    const hostId = bounded(input.hostId, "origin host id", 300);
    const locatorRef = bounded(input.locatorRef, "origin locator", 2_000);
    const displayHint =
      input.displayHint === undefined
        ? undefined
        : bounded(input.displayHint, "origin display hint", 500);
    const timestamp = now();
    const id = createHash("sha256")
      .update(["source-origin", input.sourceItemId, kind, hostId, locatorRef].join("\0"))
      .digest("hex");
    db.prepare(
      `
        INSERT INTO source_origin_bindings (
          id, source_item_id, kind, host_id, locator_ref, display_hint,
          filesystem_identity_json, fingerprint_json, availability,
          last_checked_at, last_resolved_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unverified', NULL, NULL, ?, ?)
        ON CONFLICT(source_item_id, kind, host_id, locator_ref) DO UPDATE SET
          display_hint = excluded.display_hint,
          filesystem_identity_json = excluded.filesystem_identity_json,
          fingerprint_json = excluded.fingerprint_json,
          availability = 'unverified',
          updated_at = excluded.updated_at
      `,
    ).run(
      id,
      input.sourceItemId,
      kind,
      hostId,
      locatorRef,
      displayHint ?? null,
      JSON.stringify(input.filesystemIdentity ?? {}),
      JSON.stringify(input.fingerprint ?? {}),
      timestamp,
      timestamp,
    );
    const binding = get(id)!;
    recordAudit?.({
      action: "source.origin.relink",
      actorKind: "user",
      sourceItemId: input.sourceItemId,
      outcome: "succeeded",
      detail: { originBindingId: binding.id, kind: binding.kind, hostId: binding.hostId },
    });
    return binding;
  };

  const markChecked = async ({
    originBindingId,
    availability,
    fingerprint,
    filesystemIdentity,
  }: {
    originBindingId: string;
    availability: SourceOriginAvailability;
    fingerprint?: Record<string, unknown>;
    filesystemIdentity?: Record<string, unknown>;
  }) => {
    assertLocalWritable("Update source origin availability");
    const binding = get(originBindingId);
    if (!binding) throw new Error("Unknown source origin binding.");
    const state = enumValue(
      availability,
      ["unverified", "ready", "unavailable", "changed", "error"] as const,
      "origin availability",
    );
    const timestamp = now();
    db.prepare(
      `
        UPDATE source_origin_bindings
        SET availability = ?, fingerprint_json = ?, filesystem_identity_json = ?,
            last_checked_at = ?, last_resolved_at = CASE WHEN ? = 'ready' THEN ? ELSE last_resolved_at END,
            updated_at = ?
        WHERE id = ?
      `,
    ).run(
      state,
      JSON.stringify(fingerprint ?? binding.fingerprint),
      JSON.stringify(filesystemIdentity ?? binding.filesystemIdentity),
      timestamp,
      state,
      timestamp,
      timestamp,
      originBindingId,
    );
    const updated = get(originBindingId)!;
    // Managed bytes stay ready even when the mutable origin disappears. A
    // reference-only source, however, has no durable bytes to serve.
    if (!(await hasVerifiedManagedRevision(updated.sourceItemId))) {
      db.prepare(
        "UPDATE source_items SET state = ?, last_seen_at = ? WHERE id = ? AND state != 'deleted'",
      ).run(state === "ready" ? "host_bound" : "missing", timestamp, updated.sourceItemId);
    }
    return updated;
  };

  const prepareRefresh = (sourceItemId: string, originBindingId: string) => {
    const item = sourceItem(sourceItemId);
    if (item.state === "deleted")
      throw new Error("Deleted sources must be restored before refresh.");
    const binding = get(originBindingId);
    if (!binding || binding.sourceItemId !== sourceItemId)
      throw new Error("Origin binding does not belong to source.");
    if (binding.availability !== "ready") throw new Error("Origin is not ready for refresh.");
    return { item, binding, currentRevision: currentRevision(sourceItemId) };
  };

  const applyRefresh = async ({
    sourceItemId,
    originBindingId,
    sourceRevisionId,
  }: {
    sourceItemId: string;
    originBindingId: string;
    sourceRevisionId: string;
  }) => {
    assertLocalWritable("Apply source origin refresh");
    await verifyManagedRevision(sourceRevisionId);
    const timestamp = now();
    let changed: boolean;
    let applied: SourceRevisionRecord;
    db.exec("BEGIN IMMEDIATE");
    try {
      // Re-read every prerequisite under the same write lock as the current
      // revision pointer. A capture cannot become visible between validation
      // and the pointer update.
      const prepared = prepareRefresh(sourceItemId, originBindingId);
      const revision = db
        .prepare("SELECT * FROM source_revisions WHERE id = ? AND source_item_id = ?")
        .get(sourceRevisionId, sourceItemId) as Record<string, unknown> | undefined;
      if (!revision) throw new Error("Refresh revision does not belong to source.");
      const next = sourceRevisionFromRow(revision);
      const resourceState = db
        .prepare(
          `
            SELECT COUNT(*) AS resource_count,
              SUM(CASE WHEN role = 'primary' THEN 1 ELSE 0 END) AS primary_count,
              SUM(CASE
                WHEN availability != 'managed' OR blob_sha256 IN (
                  SELECT sha256 FROM content_blobs
                ) THEN 1 ELSE 0
              END) AS available_count,
              SUM(CASE WHEN role = 'primary' AND availability = 'managed' THEN 1 ELSE 0 END)
                AS managed_primary_count
            FROM source_revision_resources
            WHERE source_revision_id = ?
          `,
        )
        .get(sourceRevisionId) as Record<string, unknown>;
      const resourceCount = Number(resourceState.resource_count ?? 0);
      if (
        resourceCount < 1 ||
        Number(resourceState.primary_count ?? 0) !== 1 ||
        Number(resourceState.available_count ?? 0) !== resourceCount
      ) {
        throw new Error("Refresh revision resources are incomplete or unavailable.");
      }
      const unchanged = prepared.currentRevision?.contentHash === next.contentHash;
      changed = !unchanged;
      if (unchanged) {
        applied = prepared.currentRevision ?? next;
        if (prepared.currentRevision && prepared.currentRevision.id !== next.id) {
          const referenced = db
            .prepare(
              `
                SELECT 1
                FROM context_package_resources
                WHERE source_revision_id = ?
                UNION ALL
                SELECT 1 FROM source_derivations WHERE source_revision_id = ?
                LIMIT 1
              `,
            )
            .get(next.id, next.id);
          if (referenced) {
            throw new Error("Equal refresh revision was referenced before canonicalization.");
          }
          db.prepare("DELETE FROM source_revision_resources WHERE source_revision_id = ?").run(
            next.id,
          );
          db.prepare("DELETE FROM source_revisions WHERE id = ?").run(next.id);
        }
      } else {
        const nextState =
          Number(resourceState.managed_primary_count ?? 0) === 1 ? "ready_on_main" : "host_bound";
        db.prepare(
          "UPDATE source_items SET current_revision_id = ?, state = ?, last_seen_at = ? WHERE id = ? AND state != 'deleted'",
        ).run(sourceRevisionId, nextState, timestamp, sourceItemId);
        applied = next;
      }
      db.prepare(
        "UPDATE source_origin_bindings SET availability = 'ready', last_checked_at = ?, last_resolved_at = ?, updated_at = ? WHERE id = ?",
      ).run(timestamp, timestamp, timestamp, originBindingId);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    recordAudit?.({
      action: "source.origin.refresh",
      actorKind: "system",
      sourceItemId,
      sourceRevisionId: applied.id,
      outcome: "succeeded",
      detail: { originBindingId, changed },
    });
    return { changed, revision: applied };
  };

  const get = (id: string): SourceOriginBindingRecord | undefined => {
    const row = db.prepare("SELECT * FROM source_origin_bindings WHERE id = ?").get(id);
    return row ? sourceOriginBindingFromRow(row as Record<string, unknown>) : undefined;
  };
  const sourceItem = (id: string) => {
    const row = db.prepare("SELECT * FROM source_items WHERE id = ?").get(id);
    if (!row) throw new Error("Unknown source item.");
    return sourceItemFromRow(row as Record<string, unknown>);
  };
  const currentRevision = (sourceItemId: string): SourceRevisionRecord | undefined => {
    const row = db
      .prepare(
        "SELECT revision.* FROM source_revisions revision JOIN source_items item ON item.current_revision_id = revision.id WHERE item.id = ?",
      )
      .get(sourceItemId);
    return row ? sourceRevisionFromRow(row as Record<string, unknown>) : undefined;
  };
  const hasVerifiedManagedRevision = async (sourceItemId: string) => {
    const rows = db
      .prepare(
        `SELECT resource.blob_sha256, resource.role
           FROM source_items item
           JOIN source_revision_resources resource
             ON resource.source_revision_id = item.current_revision_id
           WHERE item.id = ?
             AND resource.availability = 'managed'
           ORDER BY resource.ordinal`,
      )
      .all(sourceItemId) as Array<{ blob_sha256: unknown; role: unknown }>;
    if (!rows.some((row) => row.role === "primary")) return false;
    for (const row of rows) {
      if (typeof row.blob_sha256 !== "string" || !(await contentStore.verify(row.blob_sha256))) {
        return false;
      }
    }
    return true;
  };

  const verifyManagedRevision = async (sourceRevisionId: string) => {
    const rows = db
      .prepare(
        "SELECT DISTINCT blob_sha256 FROM source_revision_resources WHERE source_revision_id = ? AND availability = 'managed'",
      )
      .all(sourceRevisionId) as Array<{ blob_sha256: unknown }>;
    for (const row of rows) {
      if (typeof row.blob_sha256 !== "string" || !(await contentStore.verify(row.blob_sha256))) {
        throw new Error("Refresh revision managed content is missing or corrupt.");
      }
    }
  };

  return { list, get, relink, markChecked, prepareRefresh, applyRefresh };
}

function enumValue<T extends readonly string[]>(
  value: unknown,
  values: T,
  label: string,
): T[number] {
  if (typeof value !== "string" || !values.includes(value)) throw new Error(`Invalid ${label}.`);
  return value as T[number];
}
function bounded(value: string, label: string, maximum: number) {
  const normalized = String(value ?? "").trim();
  if (!normalized || normalized.length > maximum || /[\0\r\n]/.test(normalized))
    throw new Error(`Invalid ${label}.`);
  return normalized;
}
