import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { statfs } from "node:fs/promises";
import type {
  CreateFileImportRequest,
  CreateFileImportResponse,
  FileImportOutcome,
  FileImportPartRecord,
  FileImportPartView,
  FileImportRecord,
  FileImportView,
  FileUploadCapability,
  FinalizeFileImportResponse,
  RetryFileImportResponse,
  UploadFileImportContentResponse,
} from "@agent-canvas/shared";
import { IMAGE_EDIT_DOCUMENT_MEDIA_TYPE } from "@agent-canvas/shared";
import { createGraphManager } from "../../canvas/graph-manager";
import {
  canvasSourcePresentationFamily,
  canvasSourcePresentationSize,
} from "../../canvas/canvas-source-presentation";
import { touchCanvas } from "../../canvas/store";
import { stableId } from "../../system/ids";
import type { ExternalDataAuditRecorder } from "../audit";
import type { ExternalDataDatabase } from "../database";
import { fileImportFromRow, fileImportPartFromRow } from "../records";
import type { RasterDimensions } from "../raster-dimensions";
import type { ReturnTypeOfContentStore } from "../types";
import { createSavedImageEditService, type ImageEditFinalizeHooks } from "./image-edit-service";
import {
  assertActor,
  assertImportActor,
  digestIdempotencyKey,
  hashManifest,
  inspectRasterDimensions,
  protocolError,
  requiredStagingId,
} from "./internal";
import { addRange, classifyRange, coveredBytes, isComplete, type ByteRange } from "./ranges";
import { createFileImportStaging, type UploadByteStream } from "./staging";
import {
  canonicalJson,
  normalizeAlias,
  semanticFileFamily,
  validateCreateFileImportRequest,
  type FileImportLimits,
  type ValidatedFileImportRequest,
} from "./validation";
import { imagePresentationSize } from "./image-presentation";

export const UPLOADS_CONNECTION_ID = "system:uploads";

export type FileImportActor = {
  kind: "user" | "daemon" | "session" | "system";
  id: string;
};

export type CreateFileImportServiceOptions = {
  db: ExternalDataDatabase;
  contentStore: ReturnTypeOfContentStore;
  stagingRoot: string;
  hostId: string;
  now: () => string;
  assertLocalWritable: (action: string) => void;
  recordAudit?: ExternalDataAuditRecorder;
  emitCanvasDelta?: (canvasId: string) => void;
  indexRevision?: (sourceItemId: string, sourceRevisionId: string) => Promise<void>;
  onSourceReady?: (event: FileImportSourceReadyEvent) => Promise<void>;
  limits?: Partial<
    FileImportLimits & {
      maxConcurrentImports: number;
      maxReservedBytes: number;
      maxManagedBytes: number;
      minFreeBytes: number;
      capabilityTtlMs: number;
    }
  >;
};

export type FileImportSourceReadyEvent = {
  importId: string;
  correlationId: string;
  sourceItemId: string;
  sourceRevisionId: string;
  outcome: FileImportOutcome;
  resources: Array<{
    resourceId: string;
    blobSha256: string;
    role: "primary" | "attachment";
    fileName: string;
    relativePath?: string;
    declaredMediaType?: string;
    detectedMediaType: string;
    sizeBytes: number;
  }>;
};

const DEFAULT_LIMITS = {
  maxFileBytes: 512 * 1024 * 1024,
  maxImportBytes: 2 * 1024 * 1024 * 1024,
  maxParts: 1_000,
  maxDirectoryDepth: 64,
  maxFileNameBytes: 255,
  maxConcurrentImports: 16,
  maxReservedBytes: 8 * 1024 * 1024 * 1024,
  maxManagedBytes: 64 * 1024 * 1024 * 1024,
  minFreeBytes: 256 * 1024 * 1024,
  capabilityTtlMs: 24 * 60 * 60 * 1_000,
};

export type InstalledPart = {
  part: FileImportPartRecord;
  sha256: string;
  detectedMediaType: string;
  blobOutcome: "created" | "reused";
  visualDimensions?: RasterDimensions;
};

export type SourceResourceInput = {
  partId?: string;
  blobSha256: string;
  role: "primary" | "attachment";
  fileName: string;
  relativePath?: string;
  declaredMediaType?: string;
  detectedMediaType: string;
  sizeBytes: number;
};

type FinalizeUnit = {
  title: string;
  kind: string;
  resources: SourceResourceInput[];
  primaryBlobOutcome: "created" | "reused";
  visualDimensions?: RasterDimensions;
};

export function createFileImportService(options: CreateFileImportServiceOptions) {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const staging = createFileImportStaging(options.stagingRoot);
  const partLocks = new Map<string, Promise<void>>();
  const importLocks = new Map<string, Promise<void>>();
  const notifiedReadyRevisions = new Set<string>();
  const activeStreams = new Map<
    string,
    { controller: AbortController; stream: UploadByteStream }
  >();
  // Assigned once, below, after `createInternal`/`finalize`/`getInternal` are
  // defined and the image-edit service is constructed from them. `finalize`
  // (defined next) only reads this via closure when it is invoked, which is
  // always after construction completes — see the `imageEditService` wiring
  // near the end of this factory.
  // eslint-disable-next-line prefer-const -- cannot be `const`: the binding must exist before the value can be built.
  let imageEditHooks!: ImageEditFinalizeHooks;

  const initialize = async () => {
    await staging.initialize();
    provisionUploadsConnection();
    await recover();
  };

  const provisionUploadsConnection = () => {
    const timestamp = options.now();
    options.db
      .prepare(
        `
        INSERT OR IGNORE INTO data_connections (
          id, kind, label, connector_host_id, non_secret_config_json,
          credential_binding_ref, sync_policy_json, status, last_checked_at,
          created_at, updated_at
        ) VALUES (?, 'uploads', 'Uploads', ?, ?, NULL, ?, 'active', ?, ?, ?)
      `,
      )
      .run(
        UPLOADS_CONNECTION_ID,
        options.hostId,
        JSON.stringify({ systemOwned: true, hidden: true }),
        JSON.stringify({
          managedCopyDefault: true,
          maxFileBytes: limits.maxFileBytes,
          maxImportBytes: limits.maxImportBytes,
        }),
        timestamp,
        timestamp,
        timestamp,
      );
    const row = options.db
      .prepare(
        `SELECT kind, connector_host_id, credential_binding_ref
         FROM data_connections WHERE id = ?`,
      )
      .get(UPLOADS_CONNECTION_ID) as Record<string, unknown> | undefined;
    if (
      !row ||
      row.kind !== "uploads" ||
      row.credential_binding_ref != null ||
      options.db
        .prepare("SELECT 1 FROM data_connection_credentials WHERE connection_id = ?")
        .get(UPLOADS_CONNECTION_ID)
    ) {
      throw new Error("Reserved Uploads connection is not system-owned and credential-free.");
    }
    // Portable metadata may have been restored onto a new main host. The
    // reserved connection follows the canonical main; this is not an origin
    // binding and carries no host-local credential or locator.
    options.db
      .prepare(
        `
        UPDATE data_connections
        SET label = 'Uploads', connector_host_id = ?,
            non_secret_config_json = ?, sync_policy_json = ?,
            status = 'active', updated_at = ?
        WHERE id = ? AND kind = 'uploads' AND credential_binding_ref IS NULL
      `,
      )
      .run(
        options.hostId,
        JSON.stringify({ systemOwned: true, hidden: true }),
        JSON.stringify({
          managedCopyDefault: true,
          maxFileBytes: limits.maxFileBytes,
          maxImportBytes: limits.maxImportBytes,
        }),
        timestamp,
        UPLOADS_CONNECTION_ID,
      );
  };

  const createInternal = async (
    request: CreateFileImportRequest,
    actor: FileImportActor,
    allowSavedImageEditIntent: boolean,
  ): Promise<CreateFileImportResponse> => {
    options.assertLocalWritable("Create file import");
    assertActor(actor);
    if (request.imageEdit && !allowSavedImageEditIntent) {
      throw protocolError(400, "Saved image edits must use the dedicated image-edit protocol.");
    }
    const validated = validateCreateFileImportRequest(request, limits);
    if (
      validated.canvasId &&
      !options.db.prepare("SELECT 1 FROM canvases WHERE id = ?").get(validated.canvasId)
    ) {
      throw protocolError(404, "Unknown destination canvas.");
    }
    if (
      validated.targetSourceItemId &&
      !options.db
        .prepare("SELECT 1 FROM source_items WHERE id = ? AND deleted_at IS NULL")
        .get(validated.targetSourceItemId)
    ) {
      throw protocolError(404, "Unknown active target source.");
    }
    const idempotencyKeyDigest = digestIdempotencyKey(actor, validated.idempotencyKey);
    const existingRow = options.db
      .prepare(
        `SELECT * FROM file_imports
         WHERE actor_kind = ? AND actor_id = ? AND idempotency_key_digest = ?`,
      )
      .get(actor.kind, actor.id, idempotencyKeyDigest) as Record<string, unknown> | undefined;
    if (existingRow) {
      const existing = fileImportFromRow(existingRow);
      if (existing.progress.requestDigest !== validated.requestDigest) {
        throw protocolError(409, "Idempotency key was already used for a different import.");
      }
      const uploads = await rotateCapabilities(existing, actor);
      return { fileImport: get(existing.id, actor), uploads, idempotentReplay: true };
    }

    await assertReservationAvailable(validated.totalBytes);
    const importId = randomUUID();
    const correlationId = randomUUID();
    const stagingDirectoryId = randomUUID();
    const timestamp = options.now();
    const capabilityExpiry = addMilliseconds(timestamp, limits.capabilityTtlMs);
    const partSeeds = validated.files.map((file, ordinal) => ({
      id: randomUUID(),
      stagingFileId: randomUUID(),
      capability: randomBytes(32).toString("base64url"),
      ordinal,
      file,
    }));
    await staging.createDirectory(stagingDirectoryId);
    try {
      for (const seed of partSeeds) {
        await staging.createFile(stagingDirectoryId, seed.stagingFileId);
      }
      options.db.exec("BEGIN IMMEDIATE");
      try {
        // The preflight check above protects disk headroom before staging is
        // allocated. Recheck database-backed reservations while holding the
        // write lock so concurrent distinct creates cannot both consume the
        // last logical quota slot.
        assertDatabaseReservationAvailable(validated.totalBytes);
        options.db
          .prepare(
            `
            INSERT INTO file_imports (
              id, idempotency_key_digest, actor_kind, actor_id, correlation_id,
              connection_id, acquisition_channel, mode, state, trust_level,
              sensitivity, destination_canvas_id, destination_x, destination_y,
              batch_layout, target_source_item_id, part_count, total_bytes,
              received_bytes, verified_bytes, reserved_bytes, progress_json,
              staging_directory_id, source_ready, result_json, failure_code,
              failure_detail, started_at, finished_at, created_at, updated_at
            ) VALUES (
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
              0, 0, ?, ?, ?, 0, NULL, NULL, NULL, ?, NULL, ?, ?
            )
          `,
          )
          .run(
            importId,
            idempotencyKeyDigest,
            actor.kind,
            actor.id,
            correlationId,
            UPLOADS_CONNECTION_ID,
            validated.acquisitionChannel,
            validated.mode,
            validated.totalBytes === 0 ? "received" : "created",
            validated.trustLevel,
            validated.sensitivity,
            validated.canvasId ?? null,
            validated.position?.x ?? null,
            validated.position?.y ?? null,
            validated.batchLayout ?? "grid",
            validated.targetSourceItemId ?? null,
            partSeeds.length,
            validated.totalBytes,
            validated.totalBytes,
            JSON.stringify(progressForRequest(validated)),
            stagingDirectoryId,
            timestamp,
            timestamp,
            timestamp,
          );
        for (const seed of partSeeds) {
          options.db
            .prepare(
              `
              INSERT INTO file_import_parts (
                id, file_import_id, ordinal, state, file_name, relative_path,
                declared_media_type, expected_size_bytes, client_sha256,
                received_bytes, verified_bytes, received_ranges_json,
                staging_file_id, staging_expires_at, upload_capability_digest,
                blob_sha256, source_revision_resource_id, failure_code,
                failure_detail, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, '[]', ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)
            `,
            )
            .run(
              seed.id,
              importId,
              seed.ordinal,
              seed.file.sizeBytes === 0 ? "received" : "pending",
              seed.file.fileName,
              seed.file.relativePath ?? null,
              seed.file.declaredMediaType ?? null,
              seed.file.sizeBytes,
              seed.file.clientSha256 ?? null,
              seed.stagingFileId,
              capabilityExpiry,
              seed.file.sizeBytes === 0 ? null : digestCapability(seed.capability),
              timestamp,
              timestamp,
            );
        }
        options.db.exec("COMMIT");
      } catch (error) {
        options.db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      await staging.removeDirectory(stagingDirectoryId).catch(() => undefined);
      const racedRow = options.db
        .prepare(
          `SELECT * FROM file_imports
           WHERE actor_kind = ? AND actor_id = ? AND idempotency_key_digest = ?`,
        )
        .get(actor.kind, actor.id, idempotencyKeyDigest) as Record<string, unknown> | undefined;
      if (racedRow) {
        const raced = fileImportFromRow(racedRow);
        if (raced.progress.requestDigest !== validated.requestDigest) {
          throw protocolError(409, "Idempotency key was already used for a different import.");
        }
        return {
          fileImport: get(raced.id, actor),
          uploads: await rotateCapabilities(raced, actor),
          idempotentReplay: true,
        };
      }
      throw error;
    }
    const uploads = partSeeds
      .filter((seed) => seed.file.sizeBytes > 0)
      .map(
        (seed): FileUploadCapability => ({
          fileId: seed.id,
          capability: seed.capability,
          expiresAt: capabilityExpiry,
        }),
      );
    recordAudit("file-import.create", actor, {
      importId,
      correlationId,
      bytes: validated.totalBytes,
      detail: {
        acquisitionChannel: validated.acquisitionChannel,
        partCount: validated.files.length,
      },
    });
    return { fileImport: get(importId, actor), uploads, idempotentReplay: false };
  };

  const create = (request: CreateFileImportRequest, actor: FileImportActor) =>
    createInternal(request, actor, false);

  const get = (importId: string, actor: FileImportActor): FileImportView => {
    const internal = getInternal(importId);
    assertImportActor(internal.fileImport, actor);
    return toView(internal.fileImport, internal.parts);
  };

  const list = (actor: FileImportActor): FileImportView[] => {
    assertActor(actor);
    return options.db
      .prepare(
        `
        SELECT id FROM file_imports
        WHERE actor_kind = ? AND actor_id = ?
        ORDER BY updated_at DESC, id DESC
        LIMIT 500
      `,
      )
      .all(actor.kind, actor.id)
      .map((row) => get(String((row as { id: unknown }).id), actor));
  };

  const putContent = async ({
    importId,
    fileId,
    actor,
    capability,
    range,
    contentLength,
    stream,
  }: {
    importId: string;
    fileId: string;
    actor: FileImportActor;
    capability: string;
    range: ByteRange;
    contentLength: number;
    stream: UploadByteStream;
  }): Promise<UploadFileImportContentResponse> =>
    withLock(partLocks, fileId, async () => {
      options.assertLocalWritable("Upload file import content");
      const internal = getInternal(importId);
      assertImportActor(internal.fileImport, actor);
      const part = internal.parts.find((candidate) => candidate.id === fileId);
      if (!part) throw protocolError(404, "Unknown file import part.");
      assertUploadCapability(part, capability, options.now());
      if (!["created", "receiving", "paused"].includes(internal.fileImport.state)) {
        throw protocolError(409, `Import cannot receive bytes while ${internal.fileImport.state}.`);
      }
      if (!["pending", "receiving"].includes(part.state)) {
        throw protocolError(409, `File part cannot receive bytes while ${part.state}.`);
      }
      if (range.end > part.expectedSizeBytes) {
        throw protocolError(416, "Upload range exceeds the declared file size.");
      }
      const expectedLength = range.end - range.start;
      if (
        !Number.isSafeInteger(contentLength) ||
        contentLength < 0 ||
        contentLength !== expectedLength
      ) {
        throw protocolError(400, "Content-Length must exactly match Content-Range.");
      }
      const rangeKind = classifyRange(part.receivedRanges, range);
      const directoryId = requiredStagingId(
        internal.fileImport.stagingDirectoryId,
        "import staging directory",
      );
      const stagingFileId = requiredStagingId(part.stagingFileId, "part staging file");
      const timestamp = options.now();
      options.db
        .prepare(
          "UPDATE file_imports SET state = 'receiving', started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ?",
        )
        .run(timestamp, timestamp, importId);
      options.db
        .prepare("UPDATE file_import_parts SET state = 'receiving', updated_at = ? WHERE id = ?")
        .run(timestamp, fileId);
      const controller = new AbortController();
      activeStreams.set(fileId, { controller, stream });
      try {
        await staging.writeRange({
          directoryId,
          fileId: stagingFileId,
          range,
          stream,
          duplicate: rangeKind === "duplicate",
          signal: controller.signal,
        });
      } catch (error) {
        if (errorCode(error) === "duplicate_range_mismatch") {
          await failImport(importId, "duplicate_range_mismatch", errorMessage(error), true);
        } else if (getInternal(importId).fileImport.state !== "cancelled") {
          options.db
            .prepare("UPDATE file_imports SET state = 'paused', updated_at = ? WHERE id = ?")
            .run(options.now(), importId);
        }
        throw publicImportError(error, "upload_write_failed", "Upload staging write failed.");
      } finally {
        activeStreams.delete(fileId);
      }
      const nextRanges =
        rangeKind === "duplicate" ? part.receivedRanges : addRange(part.receivedRanges, range);
      const nextReceivedBytes = coveredBytes(nextRanges);
      const complete = isComplete(nextRanges, part.expectedSizeBytes);
      options.db.exec("BEGIN IMMEDIATE");
      try {
        options.db
          .prepare(
            `
            UPDATE file_import_parts
            SET state = ?, received_bytes = ?, received_ranges_json = ?, updated_at = ?
            WHERE id = ?
          `,
          )
          .run(
            complete ? "received" : "receiving",
            nextReceivedBytes,
            JSON.stringify(nextRanges),
            options.now(),
            fileId,
          );
        updateImportProgress(importId);
        options.db.exec("COMMIT");
      } catch (error) {
        options.db.exec("ROLLBACK");
        throw error;
      }
      const refreshed = getInternal(importId);
      recordAudit(
        rangeKind === "duplicate" ? "file-import.range-retry" : "file-import.receive",
        actor,
        {
          importId,
          correlationId: refreshed.fileImport.correlationId,
          bytes: expectedLength,
          detail: { fileId, rangeStart: range.start, rangeEnd: range.end },
        },
      );
      return {
        fileImportId: importId,
        fileId,
        state: complete ? "received" : "receiving",
        receivedBytes: nextReceivedBytes,
        expectedSizeBytes: part.expectedSizeBytes,
        receivedRanges: nextRanges,
        complete,
        duplicateRange: rangeKind === "duplicate",
      };
    });

  const finalize = async (
    importId: string,
    actor: FileImportActor,
  ): Promise<FinalizeFileImportResponse> =>
    withLock(importLocks, importId, async () => {
      options.assertLocalWritable("Finalize file import");
      let internal = getInternal(importId);
      assertImportActor(internal.fileImport, actor);
      if (internal.fileImport.state === "completed" && internal.fileImport.sourceReady) {
        const outcomes = outcomesFromResult(internal.fileImport);
        return { fileImport: toView(internal.fileImport, internal.parts), outcomes };
      }
      if (!["received", "finalizing"].includes(internal.fileImport.state)) {
        throw protocolError(409, `Import cannot finalize while ${internal.fileImport.state}.`);
      }
      if (
        internal.parts.some(
          (part) =>
            part.receivedBytes !== part.expectedSizeBytes ||
            !isComplete(part.receivedRanges, part.expectedSizeBytes),
        )
      ) {
        throw protocolError(
          409,
          "Every file part must be completely received before finalization.",
        );
      }
      const timestamp = options.now();
      options.db
        .prepare(
          "UPDATE file_imports SET state = 'finalizing', updated_at = ? WHERE id = ? AND state IN ('received', 'finalizing')",
        )
        .run(timestamp, importId);
      internal = getInternal(importId);
      const directoryId = requiredStagingId(
        internal.fileImport.stagingDirectoryId,
        "import staging directory",
      );
      const stagedImageEditIntent = imageEditHooks.intentFromImport(internal.fileImport);
      const installedParts: InstalledPart[] = [];
      try {
        for (const part of internal.parts) {
          const stagingFileId = requiredStagingId(part.stagingFileId, "part staging file");
          const prefix = await staging.inspectPrefix(directoryId, stagingFileId, 128 * 1024);
          const detectedMediaType = detectMediaType(prefix, part.fileName);
          const visualDimensions = detectedMediaType.startsWith("image/")
            ? inspectRasterDimensions(prefix)
            : undefined;
          const progress = {
            ...internal.fileImport.progress,
            detectedMediaTypes: {
              ...((internal.fileImport.progress.detectedMediaTypes as
                | Record<string, string>
                | undefined) ?? {}),
              [part.id]: detectedMediaType,
            },
            phase: "verifying",
          };
          internal.fileImport.progress = progress;
          options.db
            .prepare("UPDATE file_imports SET progress_json = ?, updated_at = ? WHERE id = ?")
            .run(JSON.stringify(progress), options.now(), importId);
          const install = await options.contentStore
            .installPrivateFileWithOutcome({
              sourcePath: staging.filePath(directoryId, stagingFileId),
              mediaType:
                stagedImageEditIntent && part.ordinal === 1
                  ? IMAGE_EDIT_DOCUMENT_MEDIA_TYPE
                  : detectedMediaType,
              expectedSha256: part.clientSha256,
              expectedSizeBytes: part.expectedSizeBytes,
              replicaKind: "main",
              writeStorageClass: "managed",
              writeEvictable: false,
            })
            .catch((error: unknown) => {
              if (errorCode(error) === "content_size_mismatch") {
                throw importFailure(
                  "size_mismatch",
                  "Staged file size does not match the declared size.",
                );
              }
              if (errorCode(error) === "content_hash_mismatch") {
                throw importFailure(
                  "client_hash_mismatch",
                  "Server SHA-256 does not match the client hint.",
                );
              }
              throw error;
            });
          options.db
            .prepare(
              `
              UPDATE file_import_parts
              SET state = 'installed', verified_bytes = ?, blob_sha256 = ?, updated_at = ?
              WHERE id = ?
            `,
            )
            .run(part.expectedSizeBytes, install.blob.sha256, options.now(), part.id);
          installedParts.push({
            part,
            sha256: install.blob.sha256,
            detectedMediaType,
            blobOutcome: install.outcome,
            visualDimensions,
          });
          recordAudit(
            install.outcome === "created" ? "file-import.blob-create" : "file-import.blob-reuse",
            actor,
            {
              importId,
              correlationId: internal.fileImport.correlationId,
              bytes: part.expectedSizeBytes,
              detail: { fileId: part.id, blobSha256: install.blob.sha256 },
            },
          );
        }
        const imageEditIntent = stagedImageEditIntent;
        const preparedImageEdit = imageEditIntent
          ? await imageEditHooks.prepare(internal.fileImport, installedParts, imageEditIntent)
          : undefined;
        const units = preparedImageEdit
          ? []
          : await buildFinalizeUnits(internal.fileImport, installedParts);
        const outcomes: FileImportOutcome[] = [];
        const indexed: Array<{ sourceItemId: string; sourceRevisionId: string }> = [];
        const readyEvents: FileImportSourceReadyEvent[] = [];
        const canvasIds = new Set<string>();
        options.db.exec("BEGIN IMMEDIATE");
        try {
          const current = getInternal(importId);
          if (current.fileImport.state !== "finalizing") {
            throw protocolError(
              409,
              `Import finalization was interrupted by ${current.fileImport.state}.`,
            );
          }
          if (preparedImageEdit) {
            const finalized = imageEditHooks.commitUnit({
              fileImport: current.fileImport,
              prepared: preparedImageEdit,
              actor,
            });
            outcomes.push(finalized.outcome);
            indexed.push({
              sourceItemId: finalized.outcome.sourceItemId,
              sourceRevisionId: finalized.outcome.sourceRevisionId,
            });
            readyEvents.push({
              importId,
              correlationId: current.fileImport.correlationId,
              sourceItemId: finalized.outcome.sourceItemId,
              sourceRevisionId: finalized.outcome.sourceRevisionId,
              outcome: finalized.outcome,
              resources: finalized.resources.map((resource) => ({
                resourceId: resource.resourceId,
                blobSha256: resource.blobSha256,
                role: resource.role,
                fileName: resource.fileName,
                declaredMediaType: resource.declaredMediaType,
                detectedMediaType: resource.detectedMediaType,
                sizeBytes: resource.sizeBytes,
              })),
            });
            options.db
              .prepare("UPDATE file_import_parts SET source_revision_resource_id = ? WHERE id = ?")
              .run(finalized.resources[0]!.resourceId, preparedImageEdit.rendered.part.id);
          }
          for (const [index, unit] of units.entries()) {
            const finalized = finalizeUnit({
              fileImport: current.fileImport,
              unit,
              actor,
              index,
              distinctSource: Boolean(current.fileImport.progress.distinctSource),
            });
            outcomes.push(finalized.outcome);
            indexed.push({
              sourceItemId: finalized.outcome.sourceItemId,
              sourceRevisionId: finalized.outcome.sourceRevisionId,
            });
            readyEvents.push({
              importId,
              correlationId: current.fileImport.correlationId,
              sourceItemId: finalized.outcome.sourceItemId,
              sourceRevisionId: finalized.outcome.sourceRevisionId,
              outcome: finalized.outcome,
              resources: finalized.resources.map((resource) => ({
                resourceId: resource.resourceId,
                blobSha256: resource.blobSha256,
                role: resource.role,
                fileName: resource.fileName,
                relativePath: resource.relativePath,
                declaredMediaType: resource.declaredMediaType,
                detectedMediaType: resource.detectedMediaType,
                sizeBytes: resource.sizeBytes,
              })),
            });
            if (current.fileImport.destinationCanvasId) {
              canvasIds.add(current.fileImport.destinationCanvasId);
            }
            for (const resource of finalized.resources) {
              if (resource.partId) {
                options.db
                  .prepare(
                    "UPDATE file_import_parts SET source_revision_resource_id = ? WHERE id = ?",
                  )
                  .run(resource.resourceId, resource.partId);
              }
            }
          }
          const finishedAt = options.now();
          options.db
            .prepare(
              `
              UPDATE file_imports
              SET state = 'completed', source_ready = 1, result_json = ?,
                  verified_bytes = total_bytes, reserved_bytes = 0,
                  failure_code = NULL, failure_detail = NULL,
                  finished_at = ?, updated_at = ?
              WHERE id = ?
            `,
            )
            .run(JSON.stringify({ outcomes }), finishedAt, finishedAt, importId);
          options.db.exec("COMMIT");
        } catch (error) {
          options.db.exec("ROLLBACK");
          throw error;
        }
        await cleanupStaging(importId, directoryId).catch(() => undefined);
        for (const canvasId of canvasIds) options.emitCanvasDelta?.(canvasId);
        for (const item of uniqueIndexTargets(indexed)) {
          await options
            .indexRevision?.(item.sourceItemId, item.sourceRevisionId)
            .catch(() => undefined);
        }
        for (const event of uniqueReadyEvents(readyEvents)) {
          if (!options.onSourceReady || notifiedReadyRevisions.has(event.sourceRevisionId)) {
            continue;
          }
          notifiedReadyRevisions.add(event.sourceRevisionId);
          void options.onSourceReady(event).catch((error) => {
            recordAudit("file-import.source-ready-hook", actor, {
              importId,
              correlationId: event.correlationId,
              sourceItemId: event.sourceItemId,
              sourceRevisionId: event.sourceRevisionId,
              detail: {
                code: "post_commit_callback_failed",
                message: sanitizeFailureText(errorMessage(error)),
              },
              outcome: "failed",
            });
          });
        }
        for (const outcome of outcomes) {
          recordAudit("file-import.complete", actor, {
            importId,
            correlationId: internal.fileImport.correlationId,
            sourceItemId: outcome.sourceItemId,
            sourceRevisionId: outcome.sourceRevisionId,
            detail: {
              blob: outcome.blob,
              source: outcome.source,
              presentation: outcome.presentation,
              objectId: outcome.objectId,
              presentationId: outcome.presentationId,
            },
          });
          imageEditHooks.auditAfterFinalize({
            importId,
            correlationId: internal.fileImport.correlationId,
            actor,
            totalBytes: internal.fileImport.totalBytes,
            outcome,
          });
        }
        const view = get(importId, actor);
        return { fileImport: view, outcomes };
      } catch (error) {
        const publicError = publicImportError(
          error,
          "finalization_failed",
          "File import finalization failed.",
        );
        await failImport(
          importId,
          errorCode(publicError) ?? "finalization_failed",
          errorMessage(publicError),
          true,
        );
        recordAudit("file-import.failure", actor, {
          importId,
          correlationId: internal.fileImport.correlationId,
          detail: { code: errorCode(publicError) ?? "finalization_failed" },
          outcome: "failed",
        });
        throw publicError;
      }
    });

  const retry = async (
    importId: string,
    actor: FileImportActor,
  ): Promise<RetryFileImportResponse> =>
    withLock(importLocks, importId, async () => {
      options.assertLocalWritable("Retry file import");
      let internal = getInternal(importId);
      assertImportActor(internal.fileImport, actor);
      if (internal.fileImport.state === "completed") {
        return { fileImport: toView(internal.fileImport, internal.parts), uploads: [] };
      }
      if (["cancelled", "failed"].includes(internal.fileImport.state)) {
        await assertReservationAvailable(internal.fileImport.totalBytes);
        if (internal.fileImport.stagingDirectoryId) {
          await staging
            .removeDirectory(internal.fileImport.stagingDirectoryId)
            .catch(() => undefined);
        }
        const stagingDirectoryId = randomUUID();
        await staging.createDirectory(stagingDirectoryId);
        try {
          const stagedParts = internal.parts.map((part) => ({
            part,
            stagingFileId: randomUUID(),
          }));
          for (const staged of stagedParts) {
            await staging.createFile(stagingDirectoryId, staged.stagingFileId);
          }
          options.db.exec("BEGIN IMMEDIATE");
          try {
            // A failed import no longer reserves bytes. Recheck under the write
            // lock before reviving it so retries cannot race new imports.
            // Filesystem work is complete before the transaction begins, so an
            // await cannot expose this SQLite transaction to another request.
            assertDatabaseReservationAvailable(internal.fileImport.totalBytes);
            for (const { part, stagingFileId } of stagedParts) {
              options.db
                .prepare(
                  `
                  UPDATE file_import_parts
                  SET state = ?, received_bytes = 0, verified_bytes = 0,
                      received_ranges_json = '[]', staging_file_id = ?,
                      blob_sha256 = NULL, source_revision_resource_id = NULL,
                      failure_code = NULL, failure_detail = NULL, updated_at = ?
                  WHERE id = ?
                `,
                )
                .run(
                  part.expectedSizeBytes === 0 ? "received" : "pending",
                  stagingFileId,
                  options.now(),
                  part.id,
                );
            }
            options.db
              .prepare(
                `
                UPDATE file_imports
                SET state = ?, received_bytes = 0, verified_bytes = 0,
                    reserved_bytes = total_bytes, staging_directory_id = ?,
                    source_ready = 0, result_json = NULL, failure_code = NULL,
                    failure_detail = NULL, finished_at = NULL, updated_at = ?
                WHERE id = ?
              `,
              )
              .run(
                internal.fileImport.totalBytes === 0 ? "received" : "created",
                stagingDirectoryId,
                options.now(),
                importId,
              );
            options.db.exec("COMMIT");
          } catch (error) {
            options.db.exec("ROLLBACK");
            throw error;
          }
        } catch (error) {
          await staging.removeDirectory(stagingDirectoryId).catch(() => undefined);
          throw error;
        }
      } else if (internal.fileImport.state === "finalizing") {
        options.db
          .prepare("UPDATE file_imports SET state = 'received', updated_at = ? WHERE id = ?")
          .run(options.now(), importId);
      } else if (internal.fileImport.state === "paused") {
        options.db
          .prepare(
            "UPDATE file_imports SET state = CASE WHEN received_bytes = total_bytes THEN 'received' ELSE 'receiving' END, updated_at = ? WHERE id = ?",
          )
          .run(options.now(), importId);
      }
      internal = getInternal(importId);
      const uploads = await rotateCapabilities(internal.fileImport, actor);
      recordAudit("file-import.retry", actor, {
        importId,
        correlationId: internal.fileImport.correlationId,
        detail: { state: internal.fileImport.state },
      });
      return { fileImport: get(importId, actor), uploads };
    });

  const pause = async (importId: string, actor: FileImportActor): Promise<FileImportView> => {
    options.assertLocalWritable("Pause file import");
    const initial = getInternal(importId);
    assertImportActor(initial.fileImport, actor);
    if (!["created", "receiving", "received", "paused"].includes(initial.fileImport.state)) {
      throw protocolError(409, `Import cannot pause while ${initial.fileImport.state}.`);
    }
    for (const part of initial.parts) {
      const active = activeStreams.get(part.id);
      if (active) {
        active.controller.abort();
        active.stream.destroy?.(new Error("Upload paused."));
      }
    }
    await Promise.all(
      initial.parts.map((part) => withLock(partLocks, part.id, async () => undefined)),
    );
    options.db
      .prepare(
        `
        UPDATE file_imports
        SET state = 'paused',
            progress_json = json_set(progress_json, '$.phase', 'paused'),
            updated_at = ?
        WHERE id = ? AND state IN ('created','receiving','received','paused')
      `,
      )
      .run(options.now(), importId);
    const paused = getInternal(importId);
    recordAudit("file-import.pause", actor, {
      importId,
      correlationId: paused.fileImport.correlationId,
      detail: { receivedBytes: paused.fileImport.receivedBytes },
    });
    return toView(paused.fileImport, paused.parts);
  };

  const cancel = async (importId: string, actor: FileImportActor): Promise<FileImportView> => {
    options.assertLocalWritable("Cancel file import");
    const initial = getInternal(importId);
    assertImportActor(initial.fileImport, actor);
    if (initial.fileImport.state === "completed") {
      throw protocolError(409, "A completed import cannot be cancelled.");
    }
    if (initial.fileImport.state !== "cancelled") {
      const timestamp = options.now();
      options.db.exec("BEGIN IMMEDIATE");
      try {
        options.db
          .prepare(
            `
            UPDATE file_imports
            SET state = 'cancelled', reserved_bytes = 0, failure_code = NULL,
                failure_detail = NULL, finished_at = ?, updated_at = ?
            WHERE id = ?
          `,
          )
          .run(timestamp, timestamp, importId);
        options.db
          .prepare(
            `
            UPDATE file_import_parts
            SET state = 'cancelled', upload_capability_digest = NULL,
                staging_expires_at = NULL, updated_at = ?
            WHERE file_import_id = ?
          `,
          )
          .run(timestamp, importId);
        options.db.exec("COMMIT");
      } catch (error) {
        options.db.exec("ROLLBACK");
        throw error;
      }
      for (const part of initial.parts) {
        const active = activeStreams.get(part.id);
        if (active) {
          active.controller.abort();
          active.stream.destroy?.(new Error("Upload cancelled."));
        }
      }
    }
    await Promise.all(
      initial.parts.map((part) => withLock(partLocks, part.id, async () => undefined)),
    );
    if (initial.fileImport.stagingDirectoryId) {
      await cleanupStaging(importId, initial.fileImport.stagingDirectoryId);
    }
    recordAudit("file-import.cancel", actor, {
      importId,
      correlationId: initial.fileImport.correlationId,
      detail: { partCount: initial.parts.length },
      outcome: "cancelled",
    });
    return get(importId, actor);
  };

  const recover = async () => {
    const rows = options.db
      .prepare(
        `SELECT * FROM file_imports
         WHERE state IN ('created','receiving','paused','received','finalizing','processing','completed','cancelled')`,
      )
      .all()
      .map((row) => fileImportFromRow(row as Record<string, unknown>));
    const referencedDirectories = new Set<string>();
    for (const fileImport of rows) {
      if (fileImport.stagingDirectoryId) referencedDirectories.add(fileImport.stagingDirectoryId);
      if (fileImport.state === "completed" || fileImport.state === "cancelled") {
        if (fileImport.stagingDirectoryId) {
          await cleanupStaging(fileImport.id, fileImport.stagingDirectoryId).catch(() => undefined);
        }
        continue;
      }
      const internal = getInternal(fileImport.id);
      let valid = Boolean(fileImport.stagingDirectoryId);
      if (valid) {
        for (const part of internal.parts) {
          if (!part.stagingFileId) {
            valid = false;
            break;
          }
          const stagedSize = await staging
            .size(fileImport.stagingDirectoryId!, part.stagingFileId)
            .catch(() => -1);
          const maximumReceivedEnd = part.receivedRanges.reduce(
            (maximum, range) => Math.max(maximum, range.end),
            0,
          );
          if (stagedSize < maximumReceivedEnd) {
            valid = false;
            break;
          }
        }
      }
      if (!valid) {
        await failImport(
          fileImport.id,
          "staging_missing",
          "Upload staging could not be recovered.",
          true,
        );
        continue;
      }
      if (fileImport.state === "receiving" || fileImport.state === "finalizing") {
        options.db
          .prepare("UPDATE file_imports SET state = 'paused', updated_at = ? WHERE id = ?")
          .run(options.now(), fileImport.id);
      }
      options.db
        .prepare(
          "UPDATE file_import_parts SET state = CASE WHEN received_bytes = expected_size_bytes THEN 'received' ELSE 'receiving' END, updated_at = ? WHERE file_import_id = ? AND state IN ('receiving','verified','installed')",
        )
        .run(options.now(), fileImport.id);
    }
    for (const directoryId of await staging.listDirectoryIds()) {
      if (!referencedDirectories.has(directoryId)) {
        await staging.removeDirectory(directoryId).catch(() => undefined);
      }
    }
  };

  const buildFinalizeUnits = async (
    fileImport: FileImportRecord,
    installed: InstalledPart[],
  ): Promise<FinalizeUnit[]> => {
    if (fileImport.acquisitionChannel !== "directory") {
      return installed.map((entry) => ({
        title: entry.part.fileName,
        kind: semanticFileFamily(entry.part.fileName, entry.detectedMediaType),
        primaryBlobOutcome: entry.blobOutcome,
        visualDimensions: entry.visualDimensions,
        resources: [
          {
            partId: entry.part.id,
            blobSha256: entry.sha256,
            role: "primary",
            fileName: entry.part.fileName,
            relativePath: entry.part.relativePath,
            declaredMediaType: entry.part.declaredMediaType,
            detectedMediaType: entry.detectedMediaType,
            sizeBytes: entry.part.expectedSizeBytes,
          },
        ],
      }));
    }
    const manifest = installed
      .map((entry) => ({
        path: entry.part.relativePath,
        fileName: entry.part.fileName,
        sizeBytes: entry.part.expectedSizeBytes,
        sha256: entry.sha256,
        declaredMediaType: entry.part.declaredMediaType,
        detectedMediaType: entry.detectedMediaType,
      }))
      .sort((left, right) => String(left.path).localeCompare(String(right.path)));
    const manifestBytes = Buffer.from(canonicalJson({ version: 1, files: manifest }));
    const manifestInstall = await options.contentStore.putBytesWithOutcome(
      manifestBytes,
      "application/vnd.agent-canvas.directory+json",
      { replicaKind: "main", writeStorageClass: "managed", writeEvictable: false },
    );
    const firstSegment = installed[0]?.part.relativePath?.split("/", 1)[0];
    return [
      {
        title: firstSegment || "Imported directory",
        kind: "directory",
        primaryBlobOutcome: manifestInstall.outcome,
        resources: [
          {
            blobSha256: manifestInstall.blob.sha256,
            role: "primary",
            fileName: "directory-manifest.json",
            declaredMediaType: "application/vnd.agent-canvas.directory+json",
            detectedMediaType: "application/vnd.agent-canvas.directory+json",
            sizeBytes: manifestInstall.blob.sizeBytes,
          },
          ...installed.map(
            (entry): SourceResourceInput => ({
              partId: entry.part.id,
              blobSha256: entry.sha256,
              role: "attachment",
              fileName: entry.part.fileName,
              relativePath: entry.part.relativePath,
              declaredMediaType: entry.part.declaredMediaType,
              detectedMediaType: entry.detectedMediaType,
              sizeBytes: entry.part.expectedSizeBytes,
            }),
          ),
        ],
      },
    ];
  };

  const finalizeUnit = ({
    fileImport,
    unit,
    actor,
    index,
    distinctSource,
  }: {
    fileImport: FileImportRecord;
    unit: FinalizeUnit;
    actor: FileImportActor;
    index: number;
    distinctSource: boolean;
  }) => {
    const primary = unit.resources[0];
    const targetId = fileImport.targetSourceItemId;
    const candidate = targetId
      ? targetSource(targetId)
      : distinctSource
        ? undefined
        : automaticReuseCandidate(fileImport, unit);
    const currentPrimary = candidate ? currentPrimaryResource(String(candidate.id)) : undefined;
    const equalCurrent =
      candidate &&
      currentPrimary?.blob_sha256 === primary.blobSha256 &&
      Number(currentPrimary.size_bytes) === primary.sizeBytes;
    let sourceItemId: string;
    let sourceRevisionId: string;
    let sourceOutcome: FileImportOutcome["source"];
    let resources: Array<SourceResourceInput & { resourceId: string }>;
    if (candidate && equalCurrent && candidate.current_revision_id) {
      sourceItemId = String(candidate.id);
      sourceRevisionId = String(candidate.current_revision_id);
      sourceOutcome = "reused";
      resources = existingResources(sourceRevisionId, unit.resources);
    } else {
      sourceItemId = candidate ? String(candidate.id) : randomUUID();
      sourceRevisionId = randomUUID();
      sourceOutcome = candidate ? "revised" : "created";
      resources = insertRevision({
        fileImport,
        unit,
        sourceItemId,
        sourceRevisionId,
        newSource: !candidate,
      });
    }
    const graph = createGraphManager(options.db);
    const existingObject = graph
      .listObjects()
      .find(
        (object) =>
          object.referencedRecordKind === "source_item" &&
          object.referencedRecordId === sourceItemId,
      );
    const objectId = existingObject?.id ?? stableId(`source-object:${sourceItemId}`);
    const totalBytes = unit.resources.reduce((total, resource) => total + resource.sizeBytes, 0);
    const content = {
      type: unit.kind === "image" ? "image" : "data",
      kind: "source",
      title: unit.title,
      sub: `Managed ${unit.kind}`,
      dataMeta: `${totalBytes} bytes · ${primary.blobSha256.slice(0, 12)}`,
      glyph: unit.kind === "image" ? "◫" : "▤",
      glyphColor: "#7aa7e0",
      tool: "source",
      port: "blue",
    };
    const metadata = {
      sourceItemId,
      sourceRevisionId,
      sourceKind: unit.kind,
      sourceState: "ready_on_main",
      connectionId: candidate?.connection_id ?? UPLOADS_CONNECTION_ID,
      connectionLabel: "Uploads",
      contentHash: hashManifest(unit.resources),
      trustLevel: fileImport.trustLevel,
      sensitivity: fileImport.sensitivity,
      captureMode: "managed",
      capturedAt: options.now(),
      representationCount: unit.resources.length,
      totalBytes,
      fileName: unit.title,
      mediaType: primary.detectedMediaType,
      summary: `Managed upload ${unit.title}`,
      correlationId: fileImport.correlationId,
      ...(unit.visualDimensions
        ? {
            pixelWidth: unit.visualDimensions.width,
            pixelHeight: unit.visualDimensions.height,
          }
        : {}),
    };
    if (existingObject) {
      graph.updateObject({
        id: objectId,
        title: unit.title,
        content,
        metadata,
        status: "active",
        updatedBy: actor.id,
        timestamp: options.now(),
      });
    } else {
      graph.createObject({
        id: objectId,
        kind: "source",
        title: unit.title,
        referencedRecordKind: "source_item",
        referencedRecordId: sourceItemId,
        content,
        metadata,
        createdBy: actor.id,
        timestamp: options.now(),
      });
    }
    let presentation: FileImportOutcome["presentation"] = "not_requested";
    let presentationId: string | undefined;
    if (fileImport.destinationCanvasId) {
      const existingPresentation = graph
        .listPresentations(fileImport.destinationCanvasId)
        .find(
          (candidatePresentation) =>
            candidatePresentation.objectId === objectId &&
            candidatePresentation.status === "visible",
        );
      if (existingPresentation) {
        presentation = "already_on_canvas";
        presentationId = existingPresentation.id;
      } else {
        const column = index % 3;
        const row = Math.floor(index / 3);
        const imageSize =
          unit.kind === "image"
            ? imagePresentationSize(unit.visualDimensions?.width, unit.visualDimensions?.height)
            : undefined;
        const presentationFamily = canvasSourcePresentationFamily(
          unit.kind,
          primary.fileName,
          primary.detectedMediaType ?? primary.declaredMediaType ?? "application/octet-stream",
        );
        const familySize = canvasSourcePresentationSize(presentationFamily);
        presentationId = stableId(
          `source-presentation:${fileImport.destinationCanvasId}:${objectId}`,
        );
        graph.createPresentation({
          id: presentationId,
          canvasId: fileImport.destinationCanvasId,
          objectId,
          kind: "card",
          x: (fileImport.destinationX ?? 120) + column * 560,
          y: (fileImport.destinationY ?? 120) + row * 560,
          width: imageSize?.width ?? familySize.width,
          height: imageSize?.height ?? familySize.height,
          createdBy: actor.id,
          timestamp: options.now(),
        });
        presentation = "created";
      }
      touchCanvas(options.db, fileImport.destinationCanvasId, options.now());
    }
    return {
      outcome: {
        blob: unit.primaryBlobOutcome,
        source: sourceOutcome,
        presentation,
        sourceItemId,
        sourceRevisionId,
        objectId,
        presentationId,
        blobSha256: primary.blobSha256,
      } satisfies FileImportOutcome,
      resources,
    };
  };

  const insertRevision = ({
    fileImport,
    unit,
    sourceItemId,
    sourceRevisionId,
    newSource,
  }: {
    fileImport: FileImportRecord;
    unit: FinalizeUnit;
    sourceItemId: string;
    sourceRevisionId: string;
    newSource: boolean;
  }): Array<SourceResourceInput & { resourceId: string }> => {
    const timestamp = options.now();
    const contentHash = hashManifest(unit.resources);
    const manifest = unit.resources.map((resource) => ({
      blobSha256: resource.blobSha256,
      role: resource.role,
      mediaType: resource.detectedMediaType,
      fileName: resource.fileName,
      sizeBytes: resource.sizeBytes,
      ...(resource.relativePath ? { relativePath: resource.relativePath } : {}),
    }));
    if (newSource) {
      options.db
        .prepare(
          `
          INSERT INTO source_items (
            id, connection_id, external_id, external_url, kind, title,
            current_revision_id, state, first_seen_at, last_seen_at, deleted_at
          ) VALUES (?, ?, ?, NULL, ?, ?, NULL, 'capturing', ?, ?, NULL)
        `,
        )
        .run(
          sourceItemId,
          UPLOADS_CONNECTION_ID,
          `upload:${sourceItemId}`,
          unit.kind,
          unit.title,
          timestamp,
          timestamp,
        );
    }
    options.db
      .prepare(
        `
        INSERT INTO source_revisions (
          id, source_item_id, external_revision, source_updated_at,
          metadata_json, content_manifest_json, content_hash,
          trust_level, sensitivity, captured_at
        ) VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        sourceRevisionId,
        sourceItemId,
        JSON.stringify({
          fileName: unit.title,
          uploadAlias: normalizeAlias(unit.title),
          mediaType: unit.resources[0].detectedMediaType,
          semanticFileFamily: unit.kind,
          sizeBytes: unit.resources[0].sizeBytes,
          captureMode: "managed",
          acquisitionChannel: fileImport.acquisitionChannel,
          correlationId: fileImport.correlationId,
          importId: fileImport.id,
          summary: `Managed upload ${unit.title}`,
          ...(unit.visualDimensions
            ? {
                pixelWidth: unit.visualDimensions.width,
                pixelHeight: unit.visualDimensions.height,
              }
            : {}),
        }),
        "[]",
        contentHash,
        fileImport.trustLevel,
        fileImport.sensitivity,
        timestamp,
      );
    const resources = unit.resources.map((resource, ordinal) => {
      const resourceId = stableId(`source-resource:${sourceRevisionId}:${ordinal}`);
      options.db
        .prepare(
          `
          INSERT INTO source_revision_resources (
            id, source_revision_id, blob_sha256, role, file_name,
            relative_path, declared_media_type, detected_media_type,
            size_bytes, ordinal, availability, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'managed', ?)
        `,
        )
        .run(
          resourceId,
          sourceRevisionId,
          resource.blobSha256,
          resource.role,
          resource.fileName,
          resource.relativePath ?? null,
          resource.declaredMediaType ?? null,
          resource.detectedMediaType,
          resource.sizeBytes,
          ordinal,
          timestamp,
        );
      return { ...resource, resourceId };
    });
    // Normalized resources are canonical. The JSON field remains a
    // compatibility projection for older readers; inserting an empty
    // projection avoids the legacy INSERT trigger racing the canonical rows.
    options.db
      .prepare("UPDATE source_revisions SET content_manifest_json = ? WHERE id = ?")
      .run(JSON.stringify(manifest), sourceRevisionId);
    options.db
      .prepare(
        `
        UPDATE source_items
        SET current_revision_id = ?, kind = ?, title = ?, state = 'ready_on_main',
            last_seen_at = ?, deleted_at = NULL
        WHERE id = ?
      `,
      )
      .run(sourceRevisionId, unit.kind, unit.title, timestamp, sourceItemId);
    return resources;
  };

  const automaticReuseCandidate = (fileImport: FileImportRecord, unit: FinalizeUnit) => {
    const primary = unit.resources[0];
    const rows = options.db
      .prepare(
        `
        SELECT item.*, revision.trust_level, revision.sensitivity,
               resource.file_name, resource.detected_media_type, resource.size_bytes
        FROM source_items item
        JOIN source_revisions revision ON revision.id = item.current_revision_id
        JOIN source_revision_resources resource
          ON resource.source_revision_id = revision.id AND resource.role = 'primary'
        WHERE item.connection_id = ?
          AND item.deleted_at IS NULL
          AND item.state = 'ready_on_main'
          AND resource.blob_sha256 = ?
          AND resource.size_bytes = ?
      `,
      )
      .all(UPLOADS_CONNECTION_ID, primary.blobSha256, primary.sizeBytes) as Record<
      string,
      unknown
    >[];
    const compatible = rows.filter(
      (row) =>
        row.trust_level === fileImport.trustLevel &&
        row.sensitivity === fileImport.sensitivity &&
        normalizeAlias(String(row.file_name)) === normalizeAlias(unit.title) &&
        String(row.kind) === unit.kind &&
        semanticFileFamily(String(row.file_name), String(row.detected_media_type ?? "")) ===
          unit.kind,
    );
    return compatible.length === 1 ? compatible[0] : undefined;
  };

  const targetSource = (sourceItemId: string) => {
    const row = options.db
      .prepare("SELECT * FROM source_items WHERE id = ? AND deleted_at IS NULL")
      .get(sourceItemId) as Record<string, unknown> | undefined;
    if (!row || ["blocked", "missing", "deleted"].includes(String(row.state))) {
      throw protocolError(409, "Target source cannot accept a new revision.");
    }
    return row;
  };

  const currentPrimaryResource = (sourceItemId: string) =>
    options.db
      .prepare(
        `
        SELECT resource.*
        FROM source_items item
        JOIN source_revision_resources resource
          ON resource.source_revision_id = item.current_revision_id
        WHERE item.id = ? AND resource.role = 'primary'
        ORDER BY resource.ordinal ASC LIMIT 1
      `,
      )
      .get(sourceItemId) as Record<string, unknown> | undefined;

  const existingResources = (
    sourceRevisionId: string,
    incoming: SourceResourceInput[],
  ): Array<SourceResourceInput & { resourceId: string }> => {
    const rows = options.db
      .prepare(
        "SELECT * FROM source_revision_resources WHERE source_revision_id = ? ORDER BY ordinal ASC",
      )
      .all(sourceRevisionId) as Record<string, unknown>[];
    return incoming.map((resource, ordinal) => ({
      ...resource,
      resourceId: String(rows[ordinal]?.id ?? ""),
    }));
  };

  const rotateCapabilities = async (
    fileImport: FileImportRecord,
    actor: FileImportActor,
  ): Promise<FileUploadCapability[]> => {
    assertImportActor(fileImport, actor);
    if (["completed", "cancelled"].includes(fileImport.state)) return [];
    const parts = getInternal(fileImport.id).parts.filter(
      (part) => part.receivedBytes < part.expectedSizeBytes,
    );
    const expiresAt = addMilliseconds(options.now(), limits.capabilityTtlMs);
    const uploads = parts.map((part) => ({
      fileId: part.id,
      capability: randomBytes(32).toString("base64url"),
      expiresAt,
    }));
    options.db.exec("BEGIN IMMEDIATE");
    try {
      for (const upload of uploads) {
        options.db
          .prepare(
            `
            UPDATE file_import_parts
            SET upload_capability_digest = ?, staging_expires_at = ?, updated_at = ?
            WHERE id = ?
          `,
          )
          .run(digestCapability(upload.capability), expiresAt, options.now(), upload.fileId);
      }
      options.db.exec("COMMIT");
    } catch (error) {
      options.db.exec("ROLLBACK");
      throw error;
    }
    return uploads;
  };

  const assertReservationAvailable = async (requestedBytes: number) => {
    assertDatabaseReservationAvailable(requestedBytes);
    await staging.initialize();
    const filesystem = await statfs(staging.rootDir);
    const available = Number(filesystem.bavail) * Number(filesystem.bsize);
    if (!Number.isFinite(available) || available - requestedBytes < limits.minFreeBytes) {
      throw protocolError(507, "Insufficient disk headroom for upload reservation.");
    }
  };

  const assertDatabaseReservationAvailable = (requestedBytes: number) => {
    const active = options.db
      .prepare(
        `SELECT COUNT(*) AS count, COALESCE(SUM(reserved_bytes), 0) AS bytes
         FROM file_imports
         WHERE state IN ('created','receiving','paused','received','finalizing','processing')`,
      )
      .get() as { count: number; bytes: number };
    if (Number(active.count) >= limits.maxConcurrentImports) {
      throw protocolError(429, "Concurrent import quota is exhausted.");
    }
    if (Number(active.bytes) + requestedBytes > limits.maxReservedBytes) {
      throw protocolError(413, "Import reservation quota is exhausted.");
    }
    const managed = options.db
      .prepare(
        "SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM content_blobs WHERE storage_class = 'managed'",
      )
      .get() as { bytes: number };
    if (Number(managed.bytes) + Number(active.bytes) + requestedBytes > limits.maxManagedBytes) {
      throw protocolError(413, "Managed content quota is exhausted.");
    }
  };

  const updateImportProgress = (importId: string) => {
    const summary = options.db
      .prepare(
        `
        SELECT COALESCE(SUM(received_bytes), 0) AS received_bytes,
               SUM(CASE WHEN received_bytes = expected_size_bytes THEN 1 ELSE 0 END) AS received_parts,
               COUNT(*) AS part_count
        FROM file_import_parts WHERE file_import_id = ?
      `,
      )
      .get(importId) as { received_bytes: number; received_parts: number; part_count: number };
    options.db
      .prepare(
        `
        UPDATE file_imports
        SET received_bytes = ?,
            state = CASE WHEN ? = ? THEN 'received' ELSE 'receiving' END,
            progress_json = json_set(progress_json, '$.phase',
              CASE WHEN ? = ? THEN 'received' ELSE 'receiving' END),
            updated_at = ?
        WHERE id = ?
      `,
      )
      .run(
        Number(summary.received_bytes),
        Number(summary.received_parts),
        Number(summary.part_count),
        Number(summary.received_parts),
        Number(summary.part_count),
        options.now(),
        importId,
      );
  };

  const failImport = async (
    importId: string,
    code: string,
    detail: string,
    removeStaging: boolean,
  ) => {
    const internal = getInternal(importId);
    if (internal.fileImport.state === "cancelled" || internal.fileImport.state === "completed") {
      return;
    }
    const timestamp = options.now();
    options.db.exec("BEGIN IMMEDIATE");
    try {
      options.db
        .prepare(
          `
          UPDATE file_imports
          SET state = 'failed', reserved_bytes = 0, failure_code = ?,
              failure_detail = ?, finished_at = ?, updated_at = ?
          WHERE id = ?
        `,
        )
        .run(
          boundedFailure(code, 100),
          boundedFailure(detail, 500),
          timestamp,
          timestamp,
          importId,
        );
      options.db
        .prepare(
          `
          UPDATE file_import_parts
          SET state = CASE WHEN state = 'installed' THEN state ELSE 'failed' END,
              upload_capability_digest = NULL, staging_expires_at = NULL,
              failure_code = CASE WHEN state = 'installed' THEN failure_code ELSE ? END,
              failure_detail = CASE WHEN state = 'installed' THEN failure_detail ELSE ? END,
              updated_at = ?
          WHERE file_import_id = ?
        `,
        )
        .run(boundedFailure(code, 100), boundedFailure(detail, 500), timestamp, importId);
      options.db.exec("COMMIT");
    } catch (error) {
      options.db.exec("ROLLBACK");
      throw error;
    }
    if (removeStaging && internal.fileImport.stagingDirectoryId) {
      await cleanupStaging(importId, internal.fileImport.stagingDirectoryId);
    }
  };

  const cleanupStaging = async (importId: string, directoryId: string) => {
    await staging.removeDirectory(directoryId);
    options.db
      .prepare(
        `
        UPDATE file_imports
        SET staging_directory_id = NULL, updated_at = ?
        WHERE id = ? AND staging_directory_id = ?
      `,
      )
      .run(options.now(), importId, directoryId);
    options.db
      .prepare(
        `
        UPDATE file_import_parts
        SET staging_file_id = NULL, staging_expires_at = NULL,
            upload_capability_digest = NULL, updated_at = ?
        WHERE file_import_id = ?
      `,
      )
      .run(options.now(), importId);
  };

  const getInternal = (importId: string) => {
    const row = options.db.prepare("SELECT * FROM file_imports WHERE id = ?").get(importId) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw protocolError(404, "Unknown file import.");
    const fileImport = fileImportFromRow(row);
    const parts = options.db
      .prepare("SELECT * FROM file_import_parts WHERE file_import_id = ? ORDER BY ordinal ASC")
      .all(importId)
      .map((partRow) => fileImportPartFromRow(partRow as Record<string, unknown>));
    return { fileImport, parts };
  };

  const toView = (fileImport: FileImportRecord, parts: FileImportPartRecord[]): FileImportView => {
    const detectedMediaTypes =
      fileImport.progress.detectedMediaTypes &&
      typeof fileImport.progress.detectedMediaTypes === "object"
        ? (fileImport.progress.detectedMediaTypes as Record<string, string>)
        : {};
    const partViews: FileImportPartView[] = parts.map((part) => ({
      id: part.id,
      ordinal: part.ordinal,
      state: part.state,
      fileName: part.fileName,
      relativePath: part.relativePath,
      declaredMediaType: part.declaredMediaType,
      detectedMediaType: detectedMediaTypes[part.id],
      expectedSizeBytes: part.expectedSizeBytes,
      receivedBytes: part.receivedBytes,
      verifiedBytes: part.verifiedBytes,
      receivedRanges: part.receivedRanges,
      blobSha256: part.blobSha256,
      failureCode: part.failureCode,
      failureDetail: part.failureDetail,
      createdAt: part.createdAt,
      updatedAt: part.updatedAt,
    }));
    const outcomes = outcomesFromResult(fileImport);
    return {
      id: fileImport.id,
      correlationId: fileImport.correlationId,
      acquisitionChannel: fileImport.acquisitionChannel,
      mode: fileImport.mode,
      state: fileImport.state,
      trustLevel: fileImport.trustLevel,
      sensitivity: fileImport.sensitivity,
      destinationCanvasId: fileImport.destinationCanvasId,
      destinationX: fileImport.destinationX,
      destinationY: fileImport.destinationY,
      batchLayout: fileImport.batchLayout,
      targetSourceItemId: fileImport.targetSourceItemId,
      partCount: fileImport.partCount,
      totalBytes: fileImport.totalBytes,
      receivedBytes: fileImport.receivedBytes,
      verifiedBytes: fileImport.verifiedBytes,
      reservedBytes: fileImport.reservedBytes,
      sourceReady: fileImport.sourceReady,
      outcomes: outcomes.length ? outcomes : undefined,
      failureCode: fileImport.failureCode,
      failureDetail: fileImport.failureDetail,
      startedAt: fileImport.startedAt,
      finishedAt: fileImport.finishedAt,
      createdAt: fileImport.createdAt,
      updatedAt: fileImport.updatedAt,
      parts: partViews,
    };
  };

  const recordAudit = (
    action: string,
    actor: FileImportActor,
    input: {
      importId: string;
      correlationId: string;
      sourceItemId?: string;
      sourceRevisionId?: string;
      bytes?: number;
      detail?: Record<string, unknown>;
      outcome?: "succeeded" | "failed" | "denied" | "cancelled";
    },
  ) => {
    options.recordAudit?.({
      action,
      actorKind: actor.kind,
      actorId: actor.id,
      connectionId: UPLOADS_CONNECTION_ID,
      sourceItemId: input.sourceItemId,
      sourceRevisionId: input.sourceRevisionId,
      bytes: input.bytes,
      outcome: input.outcome ?? "succeeded",
      detail: {
        importId: input.importId,
        correlationId: input.correlationId,
        ...(input.detail ?? {}),
      },
    });
  };

  const imageEditService = createSavedImageEditService({
    db: options.db,
    now: options.now,
    contentStore: options.contentStore,
    staging,
    recordAudit,
    imports: { createInternal, finalize, getInternal },
  });
  imageEditHooks = imageEditService.hooks;

  return {
    initialize,
    recover,
    create,
    createSavedImageEdit: imageEditService.createSavedImageEdit,
    get,
    list,
    putContent,
    finalize,
    finalizeSavedImageEdit: imageEditService.finalizeSavedImageEdit,
    getSavedImageEdit: imageEditService.getSavedImageEdit,
    getCurrentSavedImageEdit: imageEditService.getCurrentSavedImageEdit,
    getSavedImageEditDocument: imageEditService.getSavedImageEditDocument,
    retry,
    pause,
    cancel,
  };
}

function progressForRequest(request: ValidatedFileImportRequest) {
  return {
    requestDigest: request.requestDigest,
    distinctSource: Boolean(request.distinctSource),
    directoryLimits: request.directoryLimits ?? {},
    phase: request.totalBytes === 0 ? "received" : "created",
    detectedMediaTypes: {},
    imageEdit: request.imageEdit,
  };
}

function outcomesFromResult(fileImport: FileImportRecord): FileImportOutcome[] {
  const outcomes = fileImport.result?.outcomes;
  return Array.isArray(outcomes) ? (outcomes as FileImportOutcome[]) : [];
}

function detectMediaType(prefix: Buffer, fileName: string) {
  if (prefix.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return "image/png";
  }
  if (prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff) return "image/jpeg";
  if (
    prefix.subarray(0, 6).toString("ascii") === "GIF87a" ||
    prefix.subarray(0, 6).toString("ascii") === "GIF89a"
  ) {
    return "image/gif";
  }
  if (
    prefix.subarray(0, 4).toString("ascii") === "RIFF" &&
    prefix.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (
    prefix.subarray(4, 8).toString("ascii") === "ftyp" &&
    /avif|avis/.test(prefix.subarray(8, Math.min(prefix.byteLength, 64)).toString("ascii"))
  ) {
    return "image/avif";
  }
  if (prefix.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  if (prefix[0] === 0x50 && prefix[1] === 0x4b && [0x03, 0x05, 0x07].includes(prefix[2])) {
    return "application/zip";
  }
  if (prefix[0] === 0x1f && prefix[1] === 0x8b) return "application/gzip";
  const text = prefix.toString("utf8").trimStart().toLowerCase();
  if (text.startsWith("<svg") || text.includes("<svg ")) return "image/svg+xml";
  if (text.startsWith("<!doctype html") || text.startsWith("<html")) return "text/html";
  if (!prefix.includes(0)) {
    if (/\.json$/i.test(fileName)) {
      try {
        JSON.parse(prefix.toString("utf8"));
        return "application/json";
      } catch {
        // A partial prefix may not contain the complete JSON document.
      }
    }
    return /\.md$/i.test(fileName) ? "text/markdown" : "text/plain";
  }
  return "application/octet-stream";
}

function digestCapability(capability: string) {
  return createHash("sha256").update(capability).digest("hex");
}

function assertUploadCapability(part: FileImportPartRecord, capability: string, now: string) {
  if (!capability || !part.uploadCapabilityDigest || !part.stagingExpiresAt) {
    throw protocolError(403, "Upload capability is unavailable.");
  }
  if (Date.parse(part.stagingExpiresAt) <= Date.parse(now)) {
    throw protocolError(403, "Upload capability expired.");
  }
  const provided = Buffer.from(digestCapability(capability));
  const valid = part.uploadCapabilityDigest.split(",").some((digest) => {
    const expected = Buffer.from(digest);
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  });
  if (!valid) {
    throw protocolError(403, "Upload capability is invalid.");
  }
}

function addMilliseconds(timestamp: string, milliseconds: number) {
  const base = Date.parse(timestamp);
  return new Date((Number.isFinite(base) ? base : Date.now()) + milliseconds).toISOString();
}

function boundedFailure(value: string, maximum: number) {
  return value.replace(/[\r\n\u0000]/g, " ").slice(0, maximum);
}

function errorCode(error: unknown) {
  return typeof error === "object" && error && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "File import failed.";
}

function importFailure(code: string, message: string) {
  return Object.assign(new Error(message), { status: 422, code });
}

function publicImportError(error: unknown, fallbackCode: string, fallbackMessage: string) {
  const code = errorCode(error);
  const status =
    typeof error === "object" && error && "status" in error
      ? Number((error as { status: unknown }).status)
      : 500;
  const knownCodes = new Set([
    "client_hash_mismatch",
    "size_mismatch",
    "duplicate_range_mismatch",
    "range_size_mismatch",
    "staging_write_failed",
    "upload_cancelled",
  ]);
  const mayExposeMessage =
    (code !== undefined && knownCodes.has(code)) ||
    (Number.isInteger(status) && status >= 400 && status < 500 && code === undefined);
  const message = mayExposeMessage ? sanitizeFailureText(errorMessage(error)) : fallbackMessage;
  return Object.assign(new Error(message), {
    status: Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500,
    code: code && knownCodes.has(code) ? code : fallbackCode,
  });
}

function sanitizeFailureText(value: string) {
  return value
    .replace(/https?:\/\/[^\s]+/gi, "[url]")
    .replace(/(?:\/[^/\s:]+){2,}/g, "[path]")
    .replace(/[a-z]:\\(?:[^\\\s:]+\\)+[^\\\s:]*/gi, "[path]")
    .replace(/[\r\n\u0000]/g, " ")
    .slice(0, 500);
}

async function withLock<T>(
  locks: Map<string, Promise<void>>,
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  locks.set(key, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  }
}

function uniqueIndexTargets(values: Array<{ sourceItemId: string; sourceRevisionId: string }>) {
  return [
    ...new Map(
      values.map((value) => [`${value.sourceItemId}:${value.sourceRevisionId}`, value]),
    ).values(),
  ];
}

function uniqueReadyEvents(values: FileImportSourceReadyEvent[]) {
  return [...new Map(values.map((value) => [value.sourceRevisionId, value])).values()];
}
