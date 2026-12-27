import { randomUUID } from "node:crypto";
import { statfsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExternalDataAuditRecorder } from "./audit";
import type { createContentStore } from "./content-store";
import type { ExternalDataDatabase } from "./database";
import type { DbClient } from "../db/worker/db-client";

const DEFAULT_MINIMUM_FREE_BYTES = 256 * 1024 * 1024;
const DEFAULT_TARGET_FREE_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_EVICTION_BYTES = 2 * 1024 * 1024 * 1024;

export type StoragePressureReliefRequest = {
  dryRun?: boolean;
  targetFreeBytes?: number;
  maximumEvictionBytes?: number;
  correlationId?: string;
};

export type StoragePressureReliefResult = {
  runId: string;
  correlationId: string;
  dryRun: boolean;
  availableBytesBefore: number;
  availableBytesAfter: number;
  targetFreeBytes: number;
  candidateCount: number;
  evictedCount: number;
  reclaimedBytes: number;
  skipped: Array<{ sha256: string; reason: string }>;
  targetReached: boolean;
};

/**
 * Storage pressure may evict only reproducible or worker-cache replicas. Each
 * removal is recoverable across interruption: the replica is claimed in
 * SQLite, renamed into private quarantine, reachability is rechecked, then the
 * replica is marked missing before quarantine is deleted.
 */
export function createStoragePressureController({
  db,
  client,
  contentStore,
  storagePath,
  quarantineRoot,
  locationId,
  now,
  recordAudit,
  assertLocalWritable = () => undefined,
  minimumFreeBytes = DEFAULT_MINIMUM_FREE_BYTES,
  targetFreeBytes = DEFAULT_TARGET_FREE_BYTES,
  maximumEvictionBytes = DEFAULT_MAX_EVICTION_BYTES,
}: {
  db: ExternalDataDatabase;
  /** Replica state transitions go through the worker; the scans stay on `db`. */
  client: DbClient;
  contentStore: ReturnType<typeof createContentStore>;
  storagePath: string;
  quarantineRoot: string;
  locationId: string;
  now: () => string;
  recordAudit?: ExternalDataAuditRecorder;
  assertLocalWritable?: (action: string) => void;
  minimumFreeBytes?: number;
  targetFreeBytes?: number;
  maximumEvictionBytes?: number;
}) {
  validateByteLimit(minimumFreeBytes, "minimum free bytes");
  validateByteLimit(targetFreeBytes, "target free bytes");
  validateByteLimit(maximumEvictionBytes, "maximum eviction bytes");
  if (targetFreeBytes < minimumFreeBytes) {
    throw new Error("Target free bytes cannot be below minimum free bytes.");
  }
  let activeOperation = Promise.resolve();

  const status = () => {
    const filesystem = statfsSync(storagePath);
    const availableBytes = safeFilesystemBytes(filesystem.bavail, filesystem.bsize);
    const totalBytes = safeFilesystemBytes(filesystem.blocks, filesystem.bsize);
    return {
      availableBytes,
      totalBytes,
      minimumFreeBytes,
      targetFreeBytes,
      pressure: availableBytes < minimumFreeBytes,
      evictableCacheBytes: candidates(now()).reduce(
        (sum, candidate) => sum + candidate.sizeBytes,
        0,
      ),
    };
  };

  const relieve = (request: StoragePressureReliefRequest = {}) =>
    serialize(async () => {
      assertLocalWritable("Relieve external-data storage pressure");
      const requestedTarget = request.targetFreeBytes ?? targetFreeBytes;
      const requestedMaximum = request.maximumEvictionBytes ?? maximumEvictionBytes;
      validateByteLimit(requestedTarget, "target free bytes");
      validateByteLimit(requestedMaximum, "maximum eviction bytes");
      const correlationId = validateCorrelationId(request.correlationId ?? randomUUID());
      const runId = randomUUID();
      const availableBytesBefore = status().availableBytes;
      const wantedBytes = Math.min(
        Math.max(0, requestedTarget - availableBytesBefore),
        requestedMaximum,
      );
      const eligible = candidates(now());
      const selected: typeof eligible = [];
      let selectedBytes = 0;
      for (const candidate of eligible) {
        if (selectedBytes >= wantedBytes) break;
        selected.push(candidate);
        selectedBytes += candidate.sizeBytes;
      }
      const result: StoragePressureReliefResult = {
        runId,
        correlationId,
        dryRun: request.dryRun ?? false,
        availableBytesBefore,
        availableBytesAfter: availableBytesBefore,
        targetFreeBytes: requestedTarget,
        candidateCount: eligible.length,
        evictedCount: 0,
        reclaimedBytes: request.dryRun ? selectedBytes : 0,
        skipped: [],
        targetReached: availableBytesBefore >= requestedTarget,
      };
      if (request.dryRun || wantedBytes === 0) {
        result.targetReached =
          availableBytesBefore + result.reclaimedBytes >= requestedTarget ||
          availableBytesBefore >= requestedTarget;
        return result;
      }

      await mkdir(quarantineRoot, { recursive: true, mode: 0o700 });
      for (const candidate of selected) {
        if (!claimCandidate(candidate.sha256, runId, correlationId)) {
          result.skipped.push({ sha256: candidate.sha256, reason: "became_ineligible" });
          continue;
        }
        const source = contentStore.blobPath(candidate.sha256);
        const quarantined = quarantinePath(candidate.sha256);
        try {
          await mkdir(dirname(quarantined), { recursive: true, mode: 0o700 });
          await rename(source, quarantined);
        } catch (error) {
          const missing = isMissingError(error);
          await updateReplica(candidate.sha256, missing ? "missing" : "ready", {
            error: missing ? "storage-pressure:source-missing" : null,
          });
          result.skipped.push({
            sha256: candidate.sha256,
            reason: missing ? "source_missing" : "quarantine_move_failed",
          });
          continue;
        }
        if (blocked(candidate.sha256, now())) {
          try {
            await rename(quarantined, source);
            await updateReplica(candidate.sha256, "ready", { error: null });
          } catch {
            result.skipped.push({
              sha256: candidate.sha256,
              reason: "restore_after_reference_race_failed",
            });
            continue;
          }
          result.skipped.push({ sha256: candidate.sha256, reason: "became_referenced" });
          continue;
        }
        await updateReplica(candidate.sha256, "missing", {
          error: `storage-pressure:evicted:${correlationId}`,
        });
        await rm(quarantined, { force: true });
        result.evictedCount += 1;
        result.reclaimedBytes += candidate.sizeBytes;
      }
      result.availableBytesAfter = status().availableBytes;
      result.targetReached =
        result.availableBytesAfter >= requestedTarget ||
        availableBytesBefore + result.reclaimedBytes >= requestedTarget;
      recordAudit?.({
        action: "storage.pressure.relieve",
        actorKind: "system",
        targetHostId: locationId,
        bytes: result.reclaimedBytes,
        outcome: "succeeded",
        policyDecision: "only unheld evictable cache replicas are eligible",
        detail: result,
      });
      return result;
    });

  const reconcile = () =>
    serialize(async () => {
      assertLocalWritable("Reconcile storage pressure eviction");
      const rows = db
        .prepare(
          `SELECT blob_sha256, state
           FROM content_replicas
           WHERE location_id = ?
             AND error LIKE 'storage-pressure:%'
             AND state IN ('pending', 'missing')`,
        )
        .all(locationId) as Array<{ blob_sha256: unknown; state: unknown }>;
      let restored = 0;
      let removed = 0;
      let markedMissing = 0;
      for (const row of rows) {
        const sha256 = String(row.blob_sha256);
        const source = contentStore.blobPath(sha256);
        const quarantined = quarantinePath(sha256);
        const sourceExists = await Bun.file(source).exists();
        const quarantineExists = await Bun.file(quarantined).exists();
        if (String(row.state) === "missing") {
          if (quarantineExists) {
            await rm(quarantined, { force: true });
            removed += 1;
          }
          continue;
        }
        if (quarantineExists && !sourceExists) {
          await mkdir(dirname(source), { recursive: true, mode: 0o700 });
          await rename(quarantined, source);
          await updateReplica(sha256, "ready", { error: null });
          restored += 1;
          continue;
        }
        if (quarantineExists) {
          await rm(quarantined, { force: true });
          removed += 1;
        }
        if (sourceExists) {
          await updateReplica(sha256, "ready", { error: null });
        } else {
          await updateReplica(sha256, "missing", { error: "storage-pressure:source-missing" });
          markedMissing += 1;
        }
      }
      return { restored, removed, markedMissing };
    });

  const candidates = (timestamp: string) =>
    (
      db
        .prepare(
          `SELECT blob.sha256, blob.size_bytes
           FROM content_blobs blob
           JOIN content_replicas replica ON replica.blob_sha256 = blob.sha256
           WHERE replica.location_id = ?
             AND replica.state = 'ready'
             AND replica.evictable = 1
             AND blob.storage_class = 'cache'
             AND ${eligibleSql("blob.sha256")}
           ORDER BY COALESCE(replica.last_accessed_at, replica.last_verified_at, '') ASC,
                    blob.sha256 ASC`,
        )
        .all(locationId, timestamp) as Array<{ sha256: unknown; size_bytes: unknown }>
    ).map((row) => ({ sha256: String(row.sha256), sizeBytes: Number(row.size_bytes) }));

  const claimCandidate = (sha256: string, runId: string, correlationId: string) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const eligible = db
        .prepare(
          `SELECT 1
           FROM content_blobs blob
           JOIN content_replicas replica ON replica.blob_sha256 = blob.sha256
           WHERE blob.sha256 = ?
             AND replica.location_id = ?
             AND replica.state = 'ready'
             AND replica.evictable = 1
             AND blob.storage_class = 'cache'
             AND ${eligibleSql("blob.sha256")}`,
        )
        .get(sha256, locationId, now());
      if (!eligible) {
        db.exec("COMMIT");
        return false;
      }
      db.prepare(
        `UPDATE content_replicas
         SET state = 'pending', error = ?
         WHERE blob_sha256 = ? AND location_id = ? AND state = 'ready'`,
      ).run(`storage-pressure:claimed:${runId}:${correlationId}`, sha256, locationId);
      db.exec("COMMIT");
      return true;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  const blocked = (sha256: string, timestamp: string) =>
    Boolean(
      db
        .prepare(`SELECT 1 WHERE NOT ${eligibleSql("?")}`)
        .get(sha256, sha256, sha256, sha256, sha256, sha256, sha256, timestamp),
    );

  const updateReplica = async (
    sha256: string,
    state: "ready" | "missing",
    { error }: { error: string | null },
  ) =>
    client.call("update_content_replica_state", {
      state,
      lastVerifiedAt: now(),
      error,
      blobSha256: sha256,
      locationId,
    });

  const quarantinePath = (sha256: string) =>
    join(quarantineRoot, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  const serialize = <T>(operation: () => Promise<T>) => {
    const next = activeOperation.then(operation, operation);
    activeOperation = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  return { status, relieve, reconcile };
}

function eligibleSql(blobExpression: string) {
  return `NOT EXISTS (
      SELECT 1 FROM source_revision_resources resource
      WHERE resource.blob_sha256 = ${blobExpression}
    )
    AND NOT EXISTS (
      SELECT 1 FROM source_image_edits edit
      WHERE edit.edit_document_blob_sha256 = ${blobExpression}
    )
    AND NOT EXISTS (
      SELECT 1
      FROM source_derived_resources resource
      JOIN source_derivations derivation ON derivation.id = resource.source_derivation_id
      WHERE resource.blob_sha256 = ${blobExpression}
        AND derivation.durability = 'durable'
    )
    AND NOT EXISTS (
      SELECT 1 FROM context_package_resources resource
      WHERE resource.blob_sha256 = ${blobExpression}
    )
    AND NOT EXISTS (
      SELECT 1 FROM objects object
      WHERE object.content_json LIKE '%' || ${blobExpression} || '%'
         OR object.metadata_json LIKE '%' || ${blobExpression} || '%'
    )
    AND NOT EXISTS (
      SELECT 1 FROM content_holds hold
      WHERE hold.blob_sha256 = ${blobExpression}
        AND (
          hold.durability = 'durable'
          OR hold.expires_at IS NULL
          OR hold.expires_at > ?
        )
    )`;
}

function validateByteLimit(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer.`);
  }
}

function validateCorrelationId(value: string) {
  const normalized = value.trim();
  if (!normalized || normalized.length > 300 || /[\r\n]/.test(normalized)) {
    throw new Error("Invalid storage-pressure correlation id.");
  }
  return normalized;
}

function safeFilesystemBytes(blocks: bigint | number, blockSize: bigint | number) {
  const bytes = Number(blocks) * Number(blockSize);
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error("Filesystem counters exceed the safe integer range.");
  }
  return bytes;
}

function isMissingError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}
