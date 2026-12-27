import { readFile, rm } from "node:fs/promises";
import type { createContentStore } from "./content-store";
import type { ExternalDataAuditRecorder } from "./audit";
import type { ExternalDataDatabase } from "./database";

export function createExternalDataRetention({
  db,
  contentStore,
  now,
  recordAudit,
  blobGraceDays = 7,
}: {
  db: ExternalDataDatabase;
  contentStore: ReturnType<typeof createContentStore>;
  now: () => string;
  recordAudit?: ExternalDataAuditRecorder;
  blobGraceDays?: number;
}) {
  const run = async ({ dryRun = false }: { dryRun?: boolean } = {}) => {
    const timestamp = now();
    const connections = db
      .prepare("SELECT id, sync_policy_json FROM data_connections")
      .all() as Array<{ id: unknown; sync_policy_json: unknown }>;
    const revisionIds: string[] = [];
    for (const connection of connections) {
      const policy = JSON.parse(String(connection.sync_policy_json)) as Record<string, unknown>;
      if (policy.retentionDays === undefined) continue;
      const retentionDays = boundedDays(policy.retentionDays, "retentionDays", 1, 3_650);
      const cutoff = new Date(Date.parse(timestamp) - retentionDays * 86_400_000).toISOString();
      const rows = db
        .prepare(
          `
          SELECT revision.id
          FROM source_revisions revision
          JOIN source_items item ON item.id = revision.source_item_id
          WHERE item.connection_id = ?
            AND revision.captured_at < ?
            AND item.current_revision_id != revision.id
            AND NOT EXISTS (
              SELECT 1 FROM context_package_resources resource
              WHERE resource.source_revision_id = revision.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM source_image_edits edit
              WHERE edit.parent_revision_id = revision.id
                 OR edit.document_base_revision_id = revision.id
            )
            AND NOT EXISTS (
              SELECT 1
              FROM content_holds hold
              JOIN source_revision_resources resource
                ON resource.blob_sha256 = hold.blob_sha256
              WHERE resource.source_revision_id = revision.id
                AND (
                  hold.durability = 'durable'
                  OR hold.expires_at IS NULL
                  OR hold.expires_at > ?
                )
            )
            AND NOT EXISTS (
              SELECT 1
              FROM source_derivations derivation
              JOIN source_derived_resources resource
                ON resource.source_derivation_id = derivation.id
              JOIN content_holds hold
                ON hold.blob_sha256 = resource.blob_sha256
              WHERE derivation.source_revision_id = revision.id
                AND (
                  hold.durability = 'durable'
                  OR hold.expires_at IS NULL
                  OR hold.expires_at > ?
                )
            )
        `,
        )
        .all(String(connection.id), cutoff, timestamp, timestamp);
      revisionIds.push(...rows.map((row) => String((row as { id: unknown }).id)));
    }
    if (!dryRun && revisionIds.length) {
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const id of revisionIds) {
          db.prepare("DELETE FROM source_search WHERE source_revision_id = ?").run(id);
          db.prepare(
            `
              DELETE FROM source_derived_resources
              WHERE source_derivation_id IN (
                SELECT id FROM source_derivations WHERE source_revision_id = ?
              )
            `,
          ).run(id);
          db.prepare("DELETE FROM source_derivations WHERE source_revision_id = ?").run(id);
          db.prepare("DELETE FROM source_image_edits WHERE source_revision_id = ?").run(id);
          db.prepare("DELETE FROM source_revision_resources WHERE source_revision_id = ?").run(id);
          db.prepare("DELETE FROM source_revisions WHERE id = ?").run(id);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }

    const graceCutoff = new Date(Date.parse(timestamp) - blobGraceDays * 86_400_000).toISOString();
    const leasedBlobHashes = await activeMaterializationBlobHashes(db);
    const orphanCandidates = db
      .prepare(
        `
        SELECT blob.sha256, blob.size_bytes, blob.storage_class
        FROM content_blobs blob
        WHERE blob.created_at < ?
          AND NOT EXISTS (
            SELECT 1 FROM source_revisions revision, json_each(revision.content_manifest_json) manifest
            WHERE json_extract(manifest.value, '$.blobSha256') = blob.sha256
          )
          AND NOT EXISTS (
            SELECT 1 FROM source_revision_resources resource
            WHERE resource.blob_sha256 = blob.sha256
          )
          AND NOT EXISTS (
            SELECT 1 FROM source_image_edits edit
            WHERE edit.edit_document_blob_sha256 = blob.sha256
          )
          AND NOT EXISTS (
            SELECT 1
            FROM source_derived_resources resource
            JOIN source_derivations derivation
              ON derivation.id = resource.source_derivation_id
            WHERE resource.blob_sha256 = blob.sha256
              AND derivation.durability = 'durable'
          )
          AND NOT EXISTS (
            SELECT 1 FROM context_package_resources resource
            WHERE resource.blob_sha256 = blob.sha256
          )
          AND NOT EXISTS (
            SELECT 1 FROM content_holds hold
            WHERE hold.blob_sha256 = blob.sha256
              AND (
                hold.durability = 'durable'
                OR hold.expires_at IS NULL
                OR hold.expires_at > ?
              )
          )
          AND NOT EXISTS (SELECT 1 FROM workflow_script_assets script WHERE script.blob_digest = blob.sha256)
          AND NOT EXISTS (SELECT 1 FROM workflow_script_log_chunks log WHERE log.blob_digest = blob.sha256)
          AND NOT EXISTS (SELECT 1 FROM workflow_primitive_artifacts artifact WHERE json_extract(artifact.record_json, '$.blobDigest') = blob.sha256)
          AND NOT EXISTS (
            SELECT 1 FROM objects object
            WHERE object.content_json LIKE '%' || blob.sha256 || '%'
               OR object.metadata_json LIKE '%' || blob.sha256 || '%'
          )
        `,
      )
      .all(graceCutoff, timestamp) as Array<{
      sha256: unknown;
      size_bytes: unknown;
      storage_class: unknown;
    }>;
    const orphanBlobs = orphanCandidates.filter(
      (row) =>
        row.storage_class !== "cache" ||
        (leasedBlobHashes !== undefined && !leasedBlobHashes.has(String(row.sha256))),
    );
    let reclaimedBytes = 0;
    if (!dryRun) {
      for (const row of orphanBlobs) {
        const sha256 = String(row.sha256);
        db.exec("BEGIN IMMEDIATE");
        try {
          db.prepare("DELETE FROM content_replicas WHERE blob_sha256 = ?").run(sha256);
          db.prepare("DELETE FROM content_blobs WHERE sha256 = ?").run(sha256);
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        await rm(contentStore.blobPath(sha256), { force: true });
        reclaimedBytes += Number(row.size_bytes);
      }
    } else {
      reclaimedBytes = orphanBlobs.reduce((sum, row) => sum + Number(row.size_bytes), 0);
    }
    const result = {
      dryRun,
      revisionCount: revisionIds.length,
      blobCount: orphanBlobs.length,
      reclaimedBytes,
      evaluatedAt: timestamp,
    };
    recordAudit?.({
      action: "retention.run",
      actorKind: "system",
      bytes: reclaimedBytes,
      outcome: "succeeded",
      policyDecision: "pinned revisions and referenced blobs preserved",
      detail: result,
    });
    return result;
  };

  return { run };
}

async function activeMaterializationBlobHashes(db: ExternalDataDatabase) {
  const rows = db
    .prepare("SELECT root_path FROM materializations WHERE state = 'ready'")
    .all() as Array<{ root_path: unknown }>;
  const hashes = new Set<string>();
  try {
    for (const row of rows) {
      const manifest = JSON.parse(
        await readFile(`${String(row.root_path)}/manifest.json`, "utf8"),
      ) as { resources?: Array<{ blobSha256?: unknown }> };
      for (const resource of manifest.resources ?? []) {
        if (typeof resource.blobSha256 === "string" && /^[a-f0-9]{64}$/.test(resource.blobSha256)) {
          hashes.add(resource.blobSha256);
        }
      }
    }
  } catch {
    // A ready materialization with an unreadable manifest is inconsistent. Fail
    // closed by retaining all cache blobs until materialization cleanup repairs it.
    return undefined;
  }
  return hashes;
}

function boundedDays(value: unknown, key: string, minimum: number, maximum: number) {
  if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) {
    throw new Error(
      `Connection sync policy ${key} must be an integer between ${minimum} and ${maximum}.`,
    );
  }
  return Number(value);
}
