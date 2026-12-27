import { createHash } from "node:crypto";
import type {
  CaptureSourceResponse,
  ContentManifestEntry,
  DiscoveredSourceItem,
  SourceItemRecord,
  SourceItemState,
  SourceSensitivity,
  SourceTrustLevel,
} from "@agent-canvas/shared";
import { createGraphManager } from "../canvas/graph-manager";
import { touchCanvas } from "../canvas/store";
import { stableId } from "../system/ids";
import type { ExternalDataDatabase } from "./database";
import { sourceItemFromRow, sourceRevisionFromRow } from "./records";
import type { ReturnTypeOfContentStore } from "./types";
import type { ExternalDataAuditRecorder } from "./audit";

export type CapturedRepresentation = {
  bytes?: Uint8Array;
  blobSha256?: string;
  mediaType: string;
  fileName: string;
  role: ContentManifestEntry["role"];
};

export type PersistCaptureInput = {
  connectionId: string;
  externalId: string;
  externalUrl?: string;
  kind: string;
  title: string;
  externalRevision?: string;
  sourceUpdatedAt?: string;
  metadata: Record<string, unknown>;
  representations: CapturedRepresentation[];
  trustLevel?: SourceTrustLevel;
  sensitivity?: SourceSensitivity;
  canvasId?: string;
  position?: { x: number; y: number };
  sourceState?: SourceItemState;
};

export function createCaptureStore({
  db,
  contentStore,
  now,
  emitCanvasDelta,
  indexRevision,
  recordAudit,
}: {
  db: ExternalDataDatabase;
  contentStore: ReturnTypeOfContentStore;
  now: () => string;
  emitCanvasDelta?: (canvasId: string) => void;
  indexRevision?: (itemId: string, revisionId: string) => Promise<void>;
  recordAudit?: ExternalDataAuditRecorder;
}) {
  const persistDiscovery = (
    connectionId: string,
    items: DiscoveredSourceItem[],
  ): SourceItemRecord[] => {
    if (!db.prepare("SELECT 1 FROM data_connections WHERE id = ?").get(connectionId)) {
      throw new Error(`Unknown data connection: ${connectionId}`);
    }
    const timestamp = now();
    const unique = new Map(items.map((item) => [item.externalId, item]));
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const item of unique.values()) {
        if (!item.externalId.trim()) continue;
        const itemId = stableId(`source-item:${connectionId}:${item.externalId}`);
        db.prepare(
          `
          INSERT INTO source_items (
            id, connection_id, external_id, external_url, kind, title,
            current_revision_id, state, first_seen_at, last_seen_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'metadata_only', ?, ?, NULL)
          ON CONFLICT(connection_id, external_id) DO UPDATE SET
            external_url = excluded.external_url,
            kind = excluded.kind,
            title = excluded.title,
            state = CASE
              WHEN source_items.current_revision_id IS NULL THEN 'metadata_only'
              ELSE source_items.state
            END,
            last_seen_at = excluded.last_seen_at,
            deleted_at = NULL
        `,
        ).run(
          itemId,
          connectionId,
          item.externalId,
          item.externalUrl ?? null,
          item.kind,
          item.title,
          timestamp,
          timestamp,
        );
      }
      recordAudit?.({
        action: "source.discovery",
        connectionId,
        outcome: "succeeded",
        detail: { itemCount: unique.size },
      });
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return [...unique.keys()]
      .map((externalId) =>
        db
          .prepare("SELECT * FROM source_items WHERE connection_id = ? AND external_id = ?")
          .get(connectionId, externalId),
      )
      .filter((row): row is Record<string, unknown> => Boolean(row))
      .map(sourceItemFromRow);
  };

  const persist = async (input: PersistCaptureInput): Promise<CaptureSourceResponse> => {
    if (
      !input.representations.length &&
      input.sourceState !== "host_bound" &&
      input.sourceState !== "source_available"
    ) {
      throw new Error("Captured source has no representations.");
    }
    if (!db.prepare("SELECT 1 FROM data_connections WHERE id = ?").get(input.connectionId)) {
      throw new Error(`Unknown data connection: ${input.connectionId}`);
    }
    const blobs = await Promise.all(
      input.representations.map(async (representation) => {
        if (representation.bytes) {
          return contentStore.putBytes(representation.bytes, representation.mediaType);
        }
        if (representation.blobSha256) {
          const blob = contentStore.get(representation.blobSha256);
          if (!blob || !(await contentStore.verify(blob.sha256))) {
            throw new Error(`Imported capture blob is unavailable: ${representation.blobSha256}`);
          }
          return blob;
        }
        throw new Error("Captured representation has neither bytes nor a blob hash.");
      }),
    );
    const contentManifest: ContentManifestEntry[] = blobs.map((blob, index) => ({
      blobSha256: blob.sha256,
      role: input.representations[index].role,
      mediaType: input.representations[index].mediaType,
      fileName: input.representations[index].fileName,
      sizeBytes: blob.sizeBytes,
    }));
    const contentHash = createHash("sha256").update(JSON.stringify(contentManifest)).digest("hex");
    const itemId = stableId(`source-item:${input.connectionId}:${input.externalId}`);
    enforceCaptureLimits({
      db,
      connectionId: input.connectionId,
      itemId,
      blobs,
      now: now(),
    });
    const revisionId = stableId(
      `source-revision:${itemId}:${input.externalRevision ?? contentHash}:${contentHash}`,
    );
    const timestamp = now();
    const trustLevel = input.trustLevel ?? "untrusted_external";
    const sensitivity = input.sensitivity ?? "internal";
    const sourceState = input.sourceState ?? "ready_on_main";

    let committed = false;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `
        INSERT INTO source_items (
          id, connection_id, external_id, external_url, kind, title,
          current_revision_id, state, first_seen_at, last_seen_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL)
        ON CONFLICT(connection_id, external_id) DO UPDATE SET
          external_url = excluded.external_url,
          kind = excluded.kind,
          title = excluded.title,
          last_seen_at = excluded.last_seen_at
      `,
      ).run(
        itemId,
        input.connectionId,
        input.externalId,
        input.externalUrl ?? null,
        input.kind,
        input.title,
        sourceState,
        timestamp,
        timestamp,
      );
      db.prepare(
        `
        INSERT OR IGNORE INTO source_revisions (
          id, source_item_id, external_revision, source_updated_at,
          metadata_json, content_manifest_json, content_hash,
          trust_level, sensitivity, captured_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ).run(
        revisionId,
        itemId,
        input.externalRevision ?? null,
        input.sourceUpdatedAt ?? null,
        JSON.stringify(input.metadata),
        JSON.stringify(contentManifest),
        contentHash,
        trustLevel,
        sensitivity,
        timestamp,
      );
      const installedRevision = db
        .prepare("SELECT id FROM source_revisions WHERE id = ? AND source_item_id = ?")
        .get(revisionId, itemId);
      const installedResourceCount = Number(
        (
          db
            .prepare(
              "SELECT count(*) AS count FROM source_revision_resources WHERE source_revision_id = ?",
            )
            .get(revisionId) as { count?: unknown }
        ).count ?? 0,
      );
      if (!installedRevision || installedResourceCount !== contentManifest.length) {
        throw new Error("Capture revision resources were not installed atomically.");
      }
      db.prepare(
        `
          UPDATE source_items
          SET current_revision_id = ?, state = ?, last_seen_at = ?, deleted_at = NULL
          WHERE id = ?
        `,
      ).run(revisionId, sourceState, timestamp, itemId);

      let objectId: string | undefined;
      let presentationId: string | undefined;
      if (input.canvasId) {
        const graph = createGraphManager(db);
        const existing = graph
          .listObjects()
          .find(
            (object) =>
              object.referencedRecordKind === "source_item" && object.referencedRecordId === itemId,
          );
        objectId = existing?.id ?? stableId(`source-object:${itemId}`);
        const content = {
          type: "data",
          title: input.title,
          sub: String(input.metadata.summary ?? input.kind),
          dataMeta: `${contentManifest.length} representation${contentManifest.length === 1 ? "" : "s"} · pinned ${contentHash.slice(0, 12)}`,
          glyph: "▤",
          glyphColor: "#7aa7e0",
          port: "blue",
        };
        const metadata = {
          sourceItemId: itemId,
          sourceRevisionId: revisionId,
          contentHash,
          trustLevel,
          sensitivity,
          summary: input.metadata.summary ?? input.title,
        };
        if (existing) {
          graph.updateObject({
            id: existing.id,
            title: input.title,
            content,
            metadata,
            timestamp,
          });
        } else {
          graph.createObject({
            id: objectId,
            kind: "source",
            title: input.title,
            referencedRecordKind: "source_item",
            referencedRecordId: itemId,
            content,
            metadata,
            createdBy: "user",
            timestamp,
          });
        }
        const existingPresentation = graph
          .listPresentations(input.canvasId)
          .find(
            (presentation) =>
              presentation.objectId === objectId && presentation.status === "visible",
          );
        if (existingPresentation) presentationId = existingPresentation.id;
        else {
          presentationId = stableId(`source-presentation:${input.canvasId}:${objectId}`);
          graph.createPresentation({
            id: presentationId,
            canvasId: input.canvasId,
            objectId,
            kind: "card",
            x: input.position?.x ?? 120,
            y: input.position?.y ?? 120,
            width: 300,
            height: 132,
            createdBy: "user",
            timestamp,
          });
        }
        touchCanvas(db, input.canvasId, timestamp);
      }
      recordAudit?.({
        action: "source.capture",
        connectionId: input.connectionId,
        sourceItemId: itemId,
        sourceRevisionId: revisionId,
        bytes: blobs.reduce((sum, blob) => sum + blob.sizeBytes, 0),
        outcome: "succeeded",
        detail: {
          sourceKind: input.kind,
          representationCount: contentManifest.length,
          sourceState,
          deduplicatedBlobCount: blobs.filter(
            (blob, index) =>
              blobs.findIndex((candidate) => candidate.sha256 === blob.sha256) < index,
          ).length,
        },
      });
      db.exec("COMMIT");
      committed = true;
      if (input.canvasId) emitCanvasDelta?.(input.canvasId);
      await indexRevision?.(itemId, revisionId).catch((error) => {
        console.warn(`Failed to update derived source search index for ${revisionId}:`, error);
      });
      return {
        item: sourceItemFromRow(
          db.prepare("SELECT * FROM source_items WHERE id = ?").get(itemId) as Record<
            string,
            unknown
          >,
        ),
        revision: sourceRevisionFromRow(
          db.prepare("SELECT * FROM source_revisions WHERE id = ?").get(revisionId) as Record<
            string,
            unknown
          >,
        ),
        blobs,
        objectId,
        presentationId,
      };
    } catch (error) {
      if (!committed) db.exec("ROLLBACK");
      throw error;
    }
  };

  return { persist, persistDiscovery };
}

function enforceCaptureLimits({
  db,
  connectionId,
  itemId,
  blobs,
  now,
}: {
  db: ExternalDataDatabase;
  connectionId: string;
  itemId: string;
  blobs: Array<{ sha256: string; sizeBytes: number }>;
  now: string;
}) {
  const row = db
    .prepare("SELECT sync_policy_json FROM data_connections WHERE id = ?")
    .get(connectionId) as { sync_policy_json?: unknown } | undefined;
  const policy = row ? (JSON.parse(String(row.sync_policy_json)) as Record<string, unknown>) : {};
  const itemBytes = [...new Map(blobs.map((blob) => [blob.sha256, blob])).values()].reduce(
    (sum, blob) => sum + blob.sizeBytes,
    0,
  );
  const maxItemBytes = policyInteger(
    policy.maxItemBytes,
    512 * 1024 * 1024,
    1,
    2 * 1024 * 1024 * 1024,
    "maxItemBytes",
  );
  if (itemBytes > maxItemBytes) {
    throw new Error(`Capture exceeds the connection's ${maxItemBytes} byte per-item quota.`);
  }
  const existingItem = Boolean(db.prepare("SELECT 1 FROM source_items WHERE id = ?").get(itemId));
  if (!existingItem) {
    const count = Number(
      (
        db
          .prepare("SELECT count(*) AS count FROM source_items WHERE connection_id = ?")
          .get(connectionId) as { count: number }
      ).count,
    );
    const maxItemCount = policyInteger(policy.maxItemCount, 100_000, 1, 1_000_000, "maxItemCount");
    if (count >= maxItemCount) {
      throw new Error(`Capture exceeds the connection's ${maxItemCount} item quota.`);
    }
  }
  const minSyncIntervalSeconds = policyInteger(
    policy.minSyncIntervalSeconds,
    0,
    0,
    7 * 24 * 60 * 60,
    "minSyncIntervalSeconds",
  );
  if (minSyncIntervalSeconds > 0) {
    const current = db
      .prepare(
        `
        SELECT revision.captured_at AS captured_at
        FROM source_items item
        JOIN source_revisions revision ON revision.id = item.current_revision_id
        WHERE item.id = ?
      `,
      )
      .get(itemId) as { captured_at?: unknown } | undefined;
    if (
      current?.captured_at &&
      Date.parse(now) - Date.parse(String(current.captured_at)) < minSyncIntervalSeconds * 1_000
    ) {
      throw new Error(
        `Capture is limited to one refresh every ${minSyncIntervalSeconds} seconds for this connection.`,
      );
    }
  }
  const currentBytes = Number(
    (
      db
        .prepare(
          `
          SELECT COALESCE(sum(blob.size_bytes), 0) AS bytes
          FROM content_blobs blob
          JOIN (
            SELECT DISTINCT json_extract(manifest.value, '$.blobSha256') AS sha256
            FROM source_items item
            JOIN source_revisions revision ON revision.source_item_id = item.id
            JOIN json_each(revision.content_manifest_json) manifest
            WHERE item.connection_id = ?
          ) referenced ON referenced.sha256 = blob.sha256
        `,
        )
        .get(connectionId) as { bytes: number }
    ).bytes,
  );
  const alreadyReferenced = new Set(
    db
      .prepare(
        `
        SELECT DISTINCT json_extract(manifest.value, '$.blobSha256') AS sha256
        FROM source_items item
        JOIN source_revisions revision ON revision.source_item_id = item.id
        JOIN json_each(revision.content_manifest_json) manifest
        WHERE item.connection_id = ?
      `,
      )
      .all(connectionId)
      .map((entry) => String((entry as { sha256: unknown }).sha256)),
  );
  const additionalBytes = [...new Map(blobs.map((blob) => [blob.sha256, blob])).values()]
    .filter((blob) => !alreadyReferenced.has(blob.sha256))
    .reduce((sum, blob) => sum + blob.sizeBytes, 0);
  const maxTotalBytes = policyInteger(
    policy.maxTotalBytes,
    10 * 1024 * 1024 * 1024,
    1,
    Number.MAX_SAFE_INTEGER,
    "maxTotalBytes",
  );
  if (currentBytes + additionalBytes > maxTotalBytes) {
    throw new Error(`Capture exceeds the connection's ${maxTotalBytes} byte total quota.`);
  }
}

function policyInteger(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
  key: string,
) {
  const resolved = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(resolved) || Number(resolved) < minimum || Number(resolved) > maximum) {
    throw new Error(
      `Connection sync policy ${key} must be an integer between ${minimum} and ${maximum}.`,
    );
  }
  return Number(resolved);
}
