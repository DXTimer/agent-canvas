import { statfsSync } from "node:fs";
import type { ExternalDataDatabase } from "./database";

const ACTIVE_IMPORT_STATES = [
  "created",
  "receiving",
  "paused",
  "received",
  "finalizing",
  "processing",
] as const;

export type ExternalDataStatsOptions = {
  now?: () => string;
  storagePath?: string;
  hostId?: string;
  minimumFreeBytes?: number;
};

/**
 * Operational counters deliberately derive from canonical rows rather than an
 * in-memory telemetry accumulator. A daemon restart therefore cannot reset
 * queue, reservation, integrity, lifecycle, or deduplication visibility.
 */
export function createExternalDataStats(
  db: ExternalDataDatabase,
  {
    now = () => new Date().toISOString(),
    storagePath,
    hostId,
    minimumFreeBytes = 256 * 1024 * 1024,
  }: ExternalDataStatsOptions = {},
) {
  if (!Number.isSafeInteger(minimumFreeBytes) || minimumFreeBytes < 0) {
    throw new Error("Minimum free bytes must be a non-negative safe integer.");
  }

  const readyReplica = hostId
    ? "EXISTS (SELECT 1 FROM content_replicas replica WHERE replica.blob_sha256 = blob.sha256 AND replica.location_id = ? AND replica.state = 'ready')"
    : "EXISTS (SELECT 1 FROM content_replicas replica WHERE replica.blob_sha256 = blob.sha256 AND replica.state = 'ready')";
  const readyParameters = hostId ? [hostId] : [];

  const snapshot = () => {
    const timestamp = now();
    const importsByState = grouped(
      db,
      "SELECT state AS key, count(*) AS count FROM file_imports GROUP BY state",
    );
    const activeImportSummary = db
      .prepare(
        `SELECT COUNT(*) AS count,
                COALESCE(SUM(total_bytes), 0) AS total_bytes,
                COALESCE(SUM(received_bytes), 0) AS received_bytes,
                COALESCE(SUM(verified_bytes), 0) AS verified_bytes,
                COALESCE(SUM(reserved_bytes), 0) AS reserved_bytes,
                MIN(created_at) AS oldest_created_at
         FROM file_imports
         WHERE state IN (${ACTIVE_IMPORT_STATES.map(() => "?").join(", ")})`,
      )
      .get(...ACTIVE_IMPORT_STATES) as Record<string, unknown>;
    const oldestCreatedAt =
      activeImportSummary.oldest_created_at == null
        ? undefined
        : String(activeImportSummary.oldest_created_at);
    const receivedBytes = Number(activeImportSummary.received_bytes ?? 0);
    const activeElapsedSeconds = oldestCreatedAt
      ? Math.max(0, (Date.parse(timestamp) - Date.parse(oldestCreatedAt)) / 1_000)
      : 0;

    const logicalOriginalBytes = scalar(
      db,
      "SELECT COALESCE(SUM(size_bytes), 0) AS value FROM source_revision_resources WHERE blob_sha256 IS NOT NULL",
    );
    const logicalDurableDerivedBytes = scalar(
      db,
      `SELECT COALESCE(SUM(resource.size_bytes), 0) AS value
       FROM source_derived_resources resource
       JOIN source_derivations derivation ON derivation.id = resource.source_derivation_id
       WHERE derivation.durability = 'durable'`,
    );
    const logicalCacheDerivedBytes = scalar(
      db,
      `SELECT COALESCE(SUM(resource.size_bytes), 0) AS value
       FROM source_derived_resources resource
       JOIN source_derivations derivation ON derivation.id = resource.source_derivation_id
       WHERE derivation.durability = 'cache'`,
    );
    const physicalManagedBytes = scalar(
      db,
      `SELECT COALESCE(SUM(size_bytes), 0) AS value
       FROM (
         SELECT sha256, MAX(size_bytes) AS size_bytes
         FROM (
           SELECT blob_sha256 AS sha256, size_bytes
           FROM source_revision_resources
           WHERE blob_sha256 IS NOT NULL
           UNION ALL
           SELECT resource.blob_sha256 AS sha256, resource.size_bytes
           FROM source_derived_resources resource
           JOIN source_derivations derivation ON derivation.id = resource.source_derivation_id
           WHERE derivation.durability = 'durable'
         )
         GROUP BY sha256
       )`,
    );
    const physicalOriginalBytes = scalar(
      db,
      `SELECT COALESCE(SUM(blob.size_bytes), 0) AS value
       FROM content_blobs blob
       WHERE ${readyReplica}
         AND EXISTS (
           SELECT 1 FROM source_revision_resources resource
           WHERE resource.blob_sha256 = blob.sha256
         )`,
      ...readyParameters,
    );
    const physicalDurableDerivedBytes = scalar(
      db,
      `SELECT COALESCE(SUM(blob.size_bytes), 0) AS value
       FROM content_blobs blob
       WHERE ${readyReplica}
         AND NOT EXISTS (
           SELECT 1 FROM source_revision_resources resource
           WHERE resource.blob_sha256 = blob.sha256
         )
         AND EXISTS (
           SELECT 1
           FROM source_derived_resources resource
           JOIN source_derivations derivation ON derivation.id = resource.source_derivation_id
           WHERE resource.blob_sha256 = blob.sha256
             AND derivation.durability = 'durable'
         )`,
      ...readyParameters,
    );
    const physicalCacheBytes = scalar(
      db,
      `SELECT COALESCE(SUM(blob.size_bytes), 0) AS value
       FROM content_blobs blob
       WHERE ${readyReplica}
         AND blob.storage_class = 'cache'
         AND NOT EXISTS (
           SELECT 1 FROM source_revision_resources resource
           WHERE resource.blob_sha256 = blob.sha256
         )
         AND NOT EXISTS (
           SELECT 1
           FROM source_derived_resources resource
           JOIN source_derivations derivation ON derivation.id = resource.source_derivation_id
           WHERE resource.blob_sha256 = blob.sha256
             AND derivation.durability = 'durable'
         )`,
      ...readyParameters,
    );
    const durableHealth = {
      missing: scalar(
        db,
        `WITH durable(sha256) AS (
           SELECT blob_sha256 FROM source_revision_resources WHERE blob_sha256 IS NOT NULL
           UNION
           SELECT resource.blob_sha256
           FROM source_derived_resources resource
           JOIN source_derivations derivation ON derivation.id = resource.source_derivation_id
           WHERE derivation.durability = 'durable'
         )
         SELECT COUNT(*) AS value
         FROM durable
         LEFT JOIN content_blobs blob ON blob.sha256 = durable.sha256
         WHERE blob.sha256 IS NULL
            OR NOT ${readyReplica}`,
        ...readyParameters,
      ),
      corrupt: scalar(
        db,
        `SELECT COUNT(DISTINCT blob.sha256) AS value
         FROM content_blobs blob
         JOIN content_replicas replica ON replica.blob_sha256 = blob.sha256
         WHERE replica.state = 'corrupt'
           AND blob.sha256 IN (
             SELECT blob_sha256 FROM source_revision_resources WHERE blob_sha256 IS NOT NULL
             UNION
             SELECT resource.blob_sha256
             FROM source_derived_resources resource
             JOIN source_derivations derivation ON derivation.id = resource.source_derivation_id
             WHERE derivation.durability = 'durable'
           )
           ${hostId ? "AND replica.location_id = ?" : ""}`,
        ...(hostId ? [hostId] : []),
      ),
    };
    const held = db
      .prepare(
        `SELECT COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS bytes
         FROM (
           SELECT blob.sha256, blob.size_bytes
           FROM content_holds hold
           JOIN content_blobs blob ON blob.sha256 = hold.blob_sha256
           WHERE hold.durability = 'durable'
              OR hold.expires_at IS NULL
              OR hold.expires_at > ?
           GROUP BY blob.sha256, blob.size_bytes
         )`,
      )
      .get(timestamp) as Record<string, unknown>;
    const disk = diskHeadroom(storagePath, minimumFreeBytes);

    return {
      generatedAt: timestamp,
      connections: grouped(
        db,
        "SELECT status AS key, count(*) AS count FROM data_connections GROUP BY status",
      ),
      connectionKinds: grouped(
        db,
        "SELECT kind AS key, count(*) AS count FROM data_connections GROUP BY kind",
      ),
      sourceStates: grouped(
        db,
        "SELECT state AS key, count(*) AS count FROM source_items GROUP BY state",
      ),
      jobs: grouped(
        db,
        "SELECT state AS key, count(*) AS count FROM ingestion_jobs GROUP BY state",
      ),
      materializations: grouped(
        db,
        "SELECT state AS key, count(*) AS count FROM materializations GROUP BY state",
      ),
      auditOutcomes: grouped(
        db,
        "SELECT outcome AS key, count(*) AS count FROM external_data_audit GROUP BY outcome",
      ),
      auditCorrelation: {
        correlated: scalar(
          db,
          `SELECT COUNT(*) AS value
           FROM external_data_audit
           WHERE json_type(detail_json, '$.correlationId') = 'text'`,
        ),
        uncorrelatedImportActions: scalar(
          db,
          `SELECT COUNT(*) AS value
           FROM external_data_audit
           WHERE action LIKE 'file-import.%'
             AND json_type(detail_json, '$.correlationId') IS NULL`,
        ),
      },
      revisions: scalar(db, "SELECT count(*) AS value FROM source_revisions"),
      truncatedRevisions: scalar(
        db,
        "SELECT count(*) AS value FROM source_revisions WHERE json_extract(metadata_json, '$.truncated') = 1",
      ),
      imports: {
        byState: importsByState,
        active: Number(activeImportSummary.count ?? 0),
        totalBytes: Number(activeImportSummary.total_bytes ?? 0),
        receivedBytes,
        verifiedBytes: Number(activeImportSummary.verified_bytes ?? 0),
        reservedBytes: Number(activeImportSummary.reserved_bytes ?? 0),
        oldestAgeMs: oldestCreatedAt
          ? Math.max(0, Date.parse(timestamp) - Date.parse(oldestCreatedAt))
          : 0,
        averageReceiveBytesPerSecond:
          activeElapsedSeconds > 0 ? Math.floor(receivedBytes / activeElapsedSeconds) : 0,
        failures: importsByState.failed ?? 0,
        cancellations: importsByState.cancelled ?? 0,
      },
      deduplication: {
        logicalManagedBytes: logicalOriginalBytes + logicalDurableDerivedBytes,
        physicalManagedBytes,
        savingsBytes: Math.max(
          0,
          logicalOriginalBytes + logicalDurableDerivedBytes - physicalManagedBytes,
        ),
      },
      storage: {
        logical: {
          originalBytes: logicalOriginalBytes,
          durableDerivedBytes: logicalDurableDerivedBytes,
          cacheDerivedBytes: logicalCacheDerivedBytes,
        },
        physical: {
          originalBytes: physicalOriginalBytes,
          durableDerivedBytes: physicalDurableDerivedBytes,
          cacheBytes: physicalCacheBytes,
          totalBytes: physicalOriginalBytes + physicalDurableDerivedBytes + physicalCacheBytes,
        },
        durableHealth,
        disk,
      },
      staging: {
        activeReservations: Number(activeImportSummary.count ?? 0),
        reservedBytes: Number(activeImportSummary.reserved_bytes ?? 0),
        receivedBytes,
        diskHeadroomBytes: disk.availableBytes,
        pressure: disk.pressure,
      },
      derivatives: {
        byState: grouped(
          db,
          "SELECT state AS key, count(*) AS count FROM source_derivations GROUP BY state",
        ),
        failures: scalar(
          db,
          "SELECT COUNT(*) AS value FROM external_data_audit WHERE action = 'derivative.fail'",
        ),
        quarantines: scalar(
          db,
          "SELECT COUNT(*) AS value FROM external_data_audit WHERE action = 'derivative.quarantine'",
        ),
        regenerations: scalar(
          db,
          `SELECT COUNT(*) AS value
           FROM external_data_audit
           WHERE action = 'derivative.complete'
             AND json_extract(detail_json, '$.resultOutcome') = 'regenerated'`,
        ),
      },
      lifecycle: {
        softDeletedSources: scalar(
          db,
          "SELECT COUNT(*) AS value FROM source_items WHERE state = 'deleted'",
        ),
        pendingPurgeBytes: scalar(
          db,
          `SELECT COALESCE(SUM(blob.size_bytes), 0) AS value
           FROM content_blobs blob
           WHERE blob.sha256 IN (
             SELECT resource.blob_sha256
             FROM source_revision_resources resource
             JOIN source_revisions revision ON revision.id = resource.source_revision_id
             JOIN source_items item ON item.id = revision.source_item_id
             WHERE item.state = 'deleted' AND resource.blob_sha256 IS NOT NULL
             UNION
             SELECT resource.blob_sha256
             FROM source_derived_resources resource
             JOIN source_derivations derivation ON derivation.id = resource.source_derivation_id
             JOIN source_revisions revision ON revision.id = derivation.source_revision_id
             JOIN source_items item ON item.id = revision.source_item_id
             WHERE item.state = 'deleted'
           )`,
        ),
      },
      gc: {
        heldBlobCount: Number(held.count ?? 0),
        heldBytes: Number(held.bytes ?? 0),
        candidateBlobCount: scalar(db, gcCandidateSql("COUNT(*)")),
        candidateBytes: scalar(db, gcCandidateSql("COALESCE(SUM(blob.size_bytes), 0)")),
        quarantinedBlobCount: scalar(
          db,
          `SELECT COUNT(DISTINCT blob_sha256) AS value
           FROM content_holds
           WHERE holder_kind = 'gc_quarantine'`,
        ),
        reclaimedBytes: scalar(
          db,
          `SELECT COALESCE(SUM(bytes), 0) AS value
           FROM external_data_audit
           WHERE action IN ('content.gc.run', 'storage.pressure.relieve')
             AND outcome = 'succeeded'`,
        ),
      },
      blobs: {
        count: scalar(db, "SELECT count(*) AS value FROM content_blobs"),
        bytes: scalar(db, "SELECT COALESCE(sum(size_bytes), 0) AS value FROM content_blobs"),
        managedBytes: scalar(
          db,
          "SELECT COALESCE(sum(size_bytes), 0) AS value FROM content_blobs WHERE storage_class = 'managed'",
        ),
        cacheBytes: scalar(
          db,
          "SELECT COALESCE(sum(size_bytes), 0) AS value FROM content_blobs WHERE storage_class = 'cache'",
        ),
        corruptReplicas: scalar(
          db,
          "SELECT COUNT(*) AS value FROM content_replicas WHERE state = 'corrupt'",
        ),
        missingReplicas: scalar(
          db,
          "SELECT COUNT(*) AS value FROM content_replicas WHERE state = 'missing'",
        ),
      },
      transfers: {
        bytes: scalar(
          db,
          "SELECT COALESCE(sum(bytes), 0) AS value FROM external_data_audit WHERE action IN ('blob.transfer', 'blob.download', 'blob.upload', 'connector-blob.import') AND outcome = 'succeeded'",
        ),
        retries: scalar(
          db,
          "SELECT COUNT(*) AS value FROM external_data_audit WHERE action = 'blob.transfer.retry'",
        ),
        failures: scalar(
          db,
          "SELECT COUNT(*) AS value FROM external_data_audit WHERE action = 'blob.transfer' AND outcome = 'failed'",
        ),
        corruptReplicas: scalar(
          db,
          "SELECT COUNT(*) AS value FROM content_replicas WHERE state = 'corrupt'",
        ),
      },
      // Compatibility names retained for existing consumers.
      transferBytes: scalar(
        db,
        "SELECT COALESCE(sum(bytes), 0) AS value FROM external_data_audit WHERE action IN ('blob.transfer', 'blob.download', 'blob.upload', 'connector-blob.import') AND outcome = 'succeeded'",
      ),
      connectorErrors: scalar(
        db,
        "SELECT count(*) AS value FROM external_data_audit WHERE action IN ('ingestion.run', 'source.capture', 'source.discovery') AND outcome = 'failed'",
      ),
    };
  };
  return { snapshot };
}

function diskHeadroom(storagePath: string | undefined, minimumFreeBytes: number) {
  if (!storagePath) {
    return {
      available: false,
      availableBytes: 0,
      totalBytes: 0,
      minimumFreeBytes,
      pressure: false,
      error: "storage_path_not_configured",
    };
  }
  try {
    const filesystem = statfsSync(storagePath);
    const availableBytes = Number(filesystem.bavail) * Number(filesystem.bsize);
    const totalBytes = Number(filesystem.blocks) * Number(filesystem.bsize);
    if (!Number.isSafeInteger(availableBytes) || !Number.isSafeInteger(totalBytes)) {
      throw new Error("filesystem counters exceed safe integer range");
    }
    return {
      available: true,
      availableBytes,
      totalBytes,
      minimumFreeBytes,
      pressure: availableBytes < minimumFreeBytes,
    };
  } catch {
    return {
      available: false,
      availableBytes: 0,
      totalBytes: 0,
      minimumFreeBytes,
      pressure: true,
      error: "filesystem_stats_unavailable",
    };
  }
}

function gcCandidateSql(projection: string) {
  return `SELECT ${projection} AS value
    FROM content_blobs blob
    WHERE NOT EXISTS (
      SELECT 1 FROM source_revision_resources resource
      WHERE resource.blob_sha256 = blob.sha256
    )
      AND NOT EXISTS (
        SELECT 1
        FROM source_derived_resources resource
        JOIN source_derivations derivation ON derivation.id = resource.source_derivation_id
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
      )
      AND NOT EXISTS (
        SELECT 1 FROM objects object
        WHERE object.content_json LIKE '%' || blob.sha256 || '%'
           OR object.metadata_json LIKE '%' || blob.sha256 || '%'
      )`;
}

function grouped(db: ExternalDataDatabase, sql: string) {
  return Object.fromEntries(
    db
      .prepare(sql)
      .all()
      .map((row) => {
        const value = row as { key: unknown; count: unknown };
        return [String(value.key), Number(value.count)];
      }),
  );
}

function scalar(db: ExternalDataDatabase, sql: string, ...parameters: unknown[]) {
  const row = db.prepare(sql).get(...parameters) as { value?: unknown } | undefined;
  return Number(row?.value ?? 0);
}
