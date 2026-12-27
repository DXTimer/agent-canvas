import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { createContentStore } from "../content-store";
import type { ExternalDataAuditRecorder } from "../audit";
import type { ExternalDataDatabase } from "../database";

const DAY_MS = 86_400_000;

export type BlobGcResult = {
  runId: string;
  dryRun: boolean;
  candidateCount: number;
  collectedCount: number;
  reclaimedBytes: number;
  skipped: Array<{ sha256: string; reason: string }>;
};

/**
 * Two-phase collection: a durable gc_quarantine hold is committed before the
 * physical byte moves, then metadata is removed only after reachability is
 * rechecked. Reconciliation restores a quarantined byte when a crash occurred
 * before metadata deletion, or completes removal when metadata is gone.
 */
export function createBlobGarbageCollector({
  db,
  contentStore,
  now,
  recordAudit,
  quarantineRoot,
  blobGraceDays = 7,
  assertLocalWritable = () => undefined,
  onCandidateQuarantined,
}: {
  db: ExternalDataDatabase;
  contentStore: ReturnType<typeof createContentStore>;
  now: () => string;
  recordAudit?: ExternalDataAuditRecorder;
  quarantineRoot: string;
  blobGraceDays?: number;
  assertLocalWritable?: (action: string) => void;
  /** Runs while the durable quarantine claim is held. Used by operational
   * instrumentation and deterministic race tests; collection remains safe if
   * a concurrent installer republishes the same immutable hash here. */
  onCandidateQuarantined?: (sha256: string) => Promise<void>;
}) {
  if (!Number.isSafeInteger(blobGraceDays) || blobGraceDays < 0 || blobGraceDays > 3_650) {
    throw new Error("Blob grace period must be between zero and 3650 days.");
  }

  const collect = async ({
    dryRun = false,
    correlationId,
  }: { dryRun?: boolean; correlationId?: string } = {}) => {
    assertLocalWritable("Collect unreferenced content");
    const runId = randomUUID();
    const timestamp = now();
    const candidates = eligible(timestamp);
    const result: BlobGcResult = {
      runId,
      dryRun,
      candidateCount: candidates.length,
      collectedCount: 0,
      reclaimedBytes: 0,
      skipped: [],
    };
    if (dryRun) {
      result.reclaimedBytes = candidates.reduce(
        (total, candidate) => total + candidate.sizeBytes,
        0,
      );
      return result;
    }
    await mkdir(quarantineRoot, { recursive: true, mode: 0o700 });
    for (const candidate of candidates) {
      const claim = claimCandidate(candidate.sha256, runId, timestamp);
      if (!claim) {
        result.skipped.push({ sha256: candidate.sha256, reason: "became_referenced" });
        continue;
      }
      const source = contentStore.blobPath(candidate.sha256);
      const quarantined = quarantinePath(candidate.sha256);
      try {
        await mkdir(dirname(quarantined), { recursive: true, mode: 0o700 });
        await rename(source, quarantined);
      } catch (error) {
        releaseClaim(candidate.sha256, runId);
        result.skipped.push({
          sha256: candidate.sha256,
          reason: `quarantine_move_failed:${
            typeof error === "object" && error && "code" in error
              ? String((error as NodeJS.ErrnoException).code ?? "error")
              : "error"
          }`,
        });
        continue;
      }
      try {
        await onCandidateQuarantined?.(candidate.sha256);
      } catch (error) {
        if (await contentStore.verify(candidate.sha256)) {
          await rm(quarantined, { force: true });
        } else {
          await rm(source, { force: true });
          await rename(quarantined, source);
        }
        releaseClaim(candidate.sha256, runId);
        throw error;
      }
      if (!finalizeCandidate(candidate.sha256, runId, timestamp)) {
        // A new durable reference appeared while we were moving bytes. Restore
        // before releasing the guard hold; failure leaves a recoverable hold.
        try {
          if (await contentStore.verify(candidate.sha256)) {
            // A concurrent installer already republished and verified the
            // immutable hash. Its inode is authoritative; discard only the
            // quarantined duplicate.
            await rm(quarantined, { force: true });
          } else {
            await rm(source, { force: true });
            await rename(quarantined, source);
          }
          releaseClaim(candidate.sha256, runId);
        } catch {
          result.skipped.push({ sha256: candidate.sha256, reason: "restore_after_race_failed" });
          continue;
        }
        result.skipped.push({ sha256: candidate.sha256, reason: "became_referenced" });
        continue;
      }
      await rm(quarantined, { force: true });
      releaseClaim(candidate.sha256, runId);
      result.collectedCount += 1;
      result.reclaimedBytes += candidate.sizeBytes;
    }
    recordAudit?.({
      action: "content.gc.run",
      actorKind: "system",
      bytes: result.reclaimedBytes,
      outcome: "succeeded",
      policyDecision: "two-phase, referenced and held blobs retained",
      detail: { ...result, correlationId },
    });
    return result;
  };

  const reconcile = async () => {
    assertLocalWritable("Reconcile content collection");
    const rows = db
      .prepare(
        "SELECT blob_sha256, holder_id FROM content_holds WHERE holder_kind = 'gc_quarantine'",
      )
      .all() as Array<{ blob_sha256: unknown; holder_id: unknown }>;
    let restored = 0;
    let removed = 0;
    let released = 0;
    for (const row of rows) {
      const sha256 = String(row.blob_sha256);
      const runId = String(row.holder_id);
      const source = contentStore.blobPath(sha256);
      const quarantined = quarantinePath(sha256);
      const exists = Boolean(
        db.prepare("SELECT 1 FROM content_blobs WHERE sha256 = ?").get(sha256),
      );
      let quarantineExists = await Bun.file(quarantined).exists();
      let sourceExists = await Bun.file(source).exists();
      if (exists && quarantineExists && !sourceExists) {
        await mkdir(dirname(source), { recursive: true, mode: 0o700 });
        await rename(quarantined, source);
        restored += 1;
        sourceExists = true;
        quarantineExists = false;
      }
      // A concurrent installer can recreate this immutable SHA after the GC
      // transaction deleted its old metadata but before the quarantined link
      // was removed. The live CAS copy is authoritative; retaining the stale
      // quarantine link would leak disk space across every reconciliation.
      if (exists && quarantineExists && sourceExists) {
        await rm(quarantined, { force: true });
        removed += 1;
        quarantineExists = false;
      }
      if (!exists && quarantineExists) {
        await rm(quarantined, { force: true });
        removed += 1;
        quarantineExists = false;
      }
      if (!exists || sourceExists || !quarantineExists) {
        releaseClaim(sha256, runId);
        released += 1;
      }
    }
    return { restored, removed, released };
  };

  const eligible = (timestamp: string) => {
    const cutoff = new Date(Date.parse(timestamp) - blobGraceDays * DAY_MS).toISOString();
    return (
      db
        .prepare(
          `SELECT blob.sha256, blob.size_bytes FROM content_blobs blob WHERE COALESCE(blob.verified_at, blob.created_at) < ? AND ${unreferencedSql("blob.sha256", "")}`,
        )
        .all(cutoff, timestamp) as Array<{ sha256: unknown; size_bytes: unknown }>
    ).map((row) => ({ sha256: String(row.sha256), sizeBytes: Number(row.size_bytes) }));
  };

  const claimCandidate = (sha256: string, runId: string, timestamp: string) => {
    const cutoff = new Date(Date.parse(timestamp) - blobGraceDays * DAY_MS).toISOString();
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db
        .prepare(
          `SELECT blob.sha256 FROM content_blobs blob WHERE blob.sha256 = ? AND COALESCE(blob.verified_at, blob.created_at) < ? AND ${unreferencedSql("blob.sha256", "")}`,
        )
        .get(sha256, cutoff, timestamp);
      if (!row) {
        db.exec("COMMIT");
        return false;
      }
      const id = createHash("sha256")
        .update(["gc-quarantine", sha256, runId].join("\0"))
        .digest("hex");
      db.prepare(
        "INSERT INTO content_holds (id, blob_sha256, holder_kind, holder_id, reason, durability, expires_at, created_at) VALUES (?, ?, 'gc_quarantine', ?, 'two-phase-collection', 'durable', NULL, ?)",
      ).run(id, sha256, runId, timestamp);
      db.exec("COMMIT");
      return true;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  const finalizeCandidate = (sha256: string, runId: string, timestamp: string) => {
    const cutoff = new Date(Date.parse(timestamp) - blobGraceDays * DAY_MS).toISOString();
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db
        .prepare(
          `SELECT blob.sha256 FROM content_blobs blob WHERE blob.sha256 = ? AND COALESCE(blob.verified_at, blob.created_at) < ? AND ${unreferencedSql("blob.sha256", "AND NOT (hold.holder_kind = 'gc_quarantine' AND hold.holder_id = ?)")}`,
        )
        .get(sha256, cutoff, timestamp, runId);
      if (!row) {
        db.exec("COMMIT");
        return false;
      }
      db.prepare("DELETE FROM content_replicas WHERE blob_sha256 = ?").run(sha256);
      db.prepare("DELETE FROM content_blobs WHERE sha256 = ?").run(sha256);
      db.exec("COMMIT");
      return true;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const releaseClaim = (sha256: string, runId: string) =>
    db
      .prepare(
        "DELETE FROM content_holds WHERE blob_sha256 = ? AND holder_kind = 'gc_quarantine' AND holder_id = ?",
      )
      .run(sha256, runId);
  const quarantinePath = (sha256: string) =>
    join(quarantineRoot, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  return { collect, reconcile, eligible };
}

function unreferencedSql(blob: string, additionalActiveHoldCondition: string) {
  return `NOT EXISTS (SELECT 1 FROM source_revision_resources resource WHERE resource.blob_sha256 = ${blob})
    AND NOT EXISTS (SELECT 1 FROM workflow_script_assets script WHERE script.blob_digest = ${blob})
    AND NOT EXISTS (SELECT 1 FROM workflow_script_log_chunks log WHERE log.blob_digest = ${blob})
    AND NOT EXISTS (SELECT 1 FROM workflow_primitive_artifacts artifact WHERE json_extract(artifact.record_json, '$.blobDigest') = ${blob})
    AND NOT EXISTS (SELECT 1 FROM source_image_edits edit WHERE edit.edit_document_blob_sha256 = ${blob})
    AND NOT EXISTS (
      SELECT 1
      FROM source_revisions revision,
        json_each(
          CASE
            WHEN json_valid(revision.content_manifest_json) = 1
             AND json_type(revision.content_manifest_json) = 'array'
              THEN revision.content_manifest_json
            ELSE '[]'
          END
        ) manifest
      WHERE json_extract(manifest.value, '$.blobSha256') = ${blob}
    )
    AND NOT EXISTS (SELECT 1 FROM source_derived_resources resource JOIN source_derivations derivation ON derivation.id = resource.source_derivation_id WHERE resource.blob_sha256 = ${blob} AND derivation.durability = 'durable')
    AND NOT EXISTS (SELECT 1 FROM context_package_resources resource WHERE resource.blob_sha256 = ${blob})
    AND NOT EXISTS (SELECT 1 FROM content_holds hold WHERE hold.blob_sha256 = ${blob} AND (hold.durability = 'durable' OR hold.expires_at IS NULL OR hold.expires_at > ?) ${additionalActiveHoldCondition})
    AND NOT EXISTS (SELECT 1 FROM objects object WHERE object.content_json LIKE '%' || ${blob} || '%' OR object.metadata_json LIKE '%' || ${blob} || '%')`;
}
