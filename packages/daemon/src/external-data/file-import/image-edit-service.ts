import { open, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type {
  CreateFileImportRequest,
  CreateFileImportResponse,
  CreateSavedImageEditRequest,
  CreateSavedImageEditResponse,
  FileImportOutcome,
  FileImportPartRecord,
  FileImportRecord,
  FinalizeFileImportResponse,
  FinalizeSavedImageEditResponse,
  ImageEditDocumentV1,
  SavedImageEditRecord,
} from "@agent-canvas/shared";
import {
  IMAGE_EDIT_DOCUMENT_MEDIA_TYPE,
  IMAGE_EDIT_DOCUMENT_SCHEMA_VERSION,
} from "@agent-canvas/shared";
import { createGraphManager } from "../../canvas/graph-manager";
import { stableId } from "../../system/ids";
import type { ExternalDataDatabase } from "../database";
import { savedImageEditFromRow } from "../records";
import type { RasterDimensions } from "../raster-dimensions";
import { createSourceRevisionContentViews } from "../source-revision-content";
import {
  assertImportActor,
  digestIdempotencyKey,
  hashManifest,
  inspectRasterDimensions,
  protocolError,
  requiredStagingId,
} from "./internal";
import {
  UPLOADS_CONNECTION_ID,
  type FileImportActor,
  type InstalledPart,
  type SourceResourceInput,
} from "./service";
import { normalizeAlias } from "./validation";
import {
  assertImageEditExportDimensions,
  validateCreateSavedImageEditRequest,
  validateImageEditDocument,
} from "./image-edit-validation";

export type SavedImageEditIntent = NonNullable<CreateFileImportRequest["imageEdit"]>;

export type PreparedSavedImageEdit = {
  intent: SavedImageEditIntent;
  rendered: InstalledPart;
  document: InstalledPart;
  parsedDocument: ImageEditDocumentV1;
  exportDimensions: RasterDimensions;
};

/**
 * Everything the generic `finalize` transaction needs from the saved-image-edit
 * domain. `commitUnit` and the DB work `auditAfterFinalize` performs run
 * inside finalize's already-open `BEGIN IMMEDIATE` transaction — neither must
 * open or close a transaction of its own.
 */
export type ImageEditFinalizeHooks = {
  intentFromImport(fileImport: FileImportRecord): SavedImageEditIntent | undefined;
  prepare(
    fileImport: FileImportRecord,
    installed: InstalledPart[],
    intent: SavedImageEditIntent,
  ): Promise<PreparedSavedImageEdit>;
  commitUnit(args: {
    fileImport: FileImportRecord;
    prepared: PreparedSavedImageEdit;
    actor: FileImportActor;
  }): {
    outcome: FileImportOutcome;
    resources: Array<SourceResourceInput & { resourceId: string }>;
  };
  auditAfterFinalize(args: {
    importId: string;
    correlationId: string;
    actor: FileImportActor;
    totalBytes: number;
    outcome: FileImportOutcome;
  }): void;
};

export type CreateSavedImageEditServiceOptions = {
  db: ExternalDataDatabase;
  now: () => string;
  contentStore: { blobPath(sha256: string): string };
  staging: { filePath(directoryId: string, stagingFileId: string): string };
  recordAudit: (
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
  ) => void;
  imports: {
    createInternal: (
      request: CreateFileImportRequest,
      actor: FileImportActor,
      allowSavedImageEditIntent: boolean,
    ) => Promise<CreateFileImportResponse>;
    finalize: (importId: string, actor: FileImportActor) => Promise<FinalizeFileImportResponse>;
    getInternal: (importId: string) => {
      fileImport: FileImportRecord;
      parts: FileImportPartRecord[];
    };
  };
};

export function createSavedImageEditService(deps: CreateSavedImageEditServiceOptions) {
  const imageEditIntentFromImport = (
    fileImport: FileImportRecord,
  ): SavedImageEditIntent | undefined => {
    const value = fileImport.progress.imageEdit;
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const intent = value as Record<string, unknown>;
    if (
      typeof intent.expectedParentRevisionId !== "string" ||
      typeof intent.documentBaseRevisionId !== "string" ||
      typeof intent.basePrimaryResourceId !== "string" ||
      (intent.saveMode !== "update_source" && intent.saveMode !== "create_copy")
    ) {
      throw protocolError(409, "Saved image edit staging metadata is invalid.");
    }
    return intent as SavedImageEditIntent;
  };

  const resolveImageEditLineage = (
    intent: SavedImageEditIntent,
    sourceItemId: string,
    allowAdvancedUpdateParent = false,
  ) => {
    const item = deps.db
      .prepare("SELECT * FROM source_items WHERE id = ? AND deleted_at IS NULL")
      .get(sourceItemId) as Record<string, unknown> | undefined;
    if (
      !item ||
      item.connection_id !== UPLOADS_CONNECTION_ID ||
      item.kind !== "image" ||
      ["blocked", "missing", "deleted"].includes(String(item.state))
    ) {
      throw protocolError(409, "Only active managed upload images can accept saved edits.");
    }
    const parent = deps.db
      .prepare("SELECT * FROM source_revisions WHERE id = ? AND source_item_id = ?")
      .get(intent.expectedParentRevisionId, sourceItemId) as Record<string, unknown> | undefined;
    if (!parent) throw protocolError(409, "Saved image edit parent revision is invalid.");
    if (
      intent.saveMode === "update_source" &&
      !allowAdvancedUpdateParent &&
      item.current_revision_id !== intent.expectedParentRevisionId
    ) {
      throw protocolError(409, "Source changed since the image editor was opened.");
    }
    const parentEditRow = deps.db
      .prepare("SELECT * FROM source_image_edits WHERE source_revision_id = ?")
      .get(intent.expectedParentRevisionId) as Record<string, unknown> | undefined;
    if (parentEditRow) {
      const parentEdit = savedImageEditFromRow(parentEditRow);
      if (
        parentEdit.documentBaseRevisionId !== intent.documentBaseRevisionId ||
        parentEdit.baseResourceId !== intent.basePrimaryResourceId
      ) {
        throw protocolError(409, "Saved image edit does not preserve its editable base lineage.");
      }
    } else if (intent.documentBaseRevisionId !== intent.expectedParentRevisionId) {
      throw protocolError(409, "A first saved edit must use its parent revision as document base.");
    }
    const baseResource = deps.db
      .prepare(
        `SELECT resource.*
         FROM source_revision_resources resource
         JOIN source_revisions revision ON revision.id = resource.source_revision_id
         WHERE resource.id = ? AND resource.source_revision_id = ?
           AND resource.role = 'primary' AND resource.availability = 'managed'
           AND resource.blob_sha256 IS NOT NULL`,
      )
      .get(intent.basePrimaryResourceId, intent.documentBaseRevisionId) as
      | Record<string, unknown>
      | undefined;
    if (!baseResource || !String(baseResource.detected_media_type ?? "").startsWith("image/")) {
      throw protocolError(409, "Saved image edit base resource is not an available image.");
    }
    if (!parentEditRow) {
      const baseOwner = deps.db
        .prepare("SELECT source_item_id FROM source_revisions WHERE id = ?")
        .get(intent.documentBaseRevisionId) as { source_item_id?: unknown } | undefined;
      if (String(baseOwner?.source_item_id ?? "") !== sourceItemId) {
        throw protocolError(409, "Saved image edit base does not belong to the target source.");
      }
    }
    return {
      item,
      parent,
      baseResource,
      trustLevel: String(parent.trust_level) as FileImportRecord["trustLevel"],
      sensitivity: String(parent.sensitivity) as FileImportRecord["sensitivity"],
    };
  };

  const prepareSavedImageEdit = async (
    fileImport: FileImportRecord,
    installed: InstalledPart[],
    intent: SavedImageEditIntent,
  ): Promise<PreparedSavedImageEdit> => {
    if (installed.length !== 2) throw protocolError(409, "Saved image edit staging is incomplete.");
    const rendered = installed.find((entry) => entry.part.ordinal === 0);
    const document = installed.find((entry) => entry.part.ordinal === 1);
    if (!rendered || !document || rendered.detectedMediaType !== "image/png") {
      throw protocolError(422, "Saved image edit rendered content is not a valid PNG.");
    }
    if (document.part.declaredMediaType !== IMAGE_EDIT_DOCUMENT_MEDIA_TYPE) {
      throw protocolError(422, "Saved image edit document media type is invalid.");
    }
    const exportDimensions = rendered.visualDimensions;
    if (!exportDimensions) throw protocolError(422, "Rendered PNG dimensions are unavailable.");
    assertImageEditExportDimensions(exportDimensions.width, exportDimensions.height);
    const lineage = resolveImageEditLineage(intent, String(fileImport.targetSourceItemId));
    const baseDimensions = await inspectManagedImageDimensions(
      String(lineage.baseResource.blob_sha256),
    );
    const directoryId = requiredStagingId(
      fileImport.stagingDirectoryId,
      "import staging directory",
    );
    const stagingFileId = requiredStagingId(
      document.part.stagingFileId,
      "edit document staging file",
    );
    const bytes = await readFile(deps.staging.filePath(directoryId, stagingFileId));
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw protocolError(422, "Saved image edit document is not valid JSON.");
    }
    const parsedDocument = validateImageEditDocument(parsed, {
      baseRevisionId: intent.documentBaseRevisionId,
      baseResourceId: intent.basePrimaryResourceId,
      baseWidth: baseDimensions.width,
      baseHeight: baseDimensions.height,
      exportWidth: exportDimensions.width,
      exportHeight: exportDimensions.height,
    });
    return { intent, rendered, document, parsedDocument, exportDimensions };
  };

  const inspectManagedImageDimensions = async (sha256: string): Promise<RasterDimensions> => {
    const file = await open(deps.contentStore.blobPath(sha256), "r");
    try {
      const buffer = Buffer.alloc(128 * 1024);
      const { bytesRead } = await file.read(buffer, 0, buffer.byteLength, 0);
      const dimensions = inspectRasterDimensions(buffer.subarray(0, bytesRead));
      if (!dimensions)
        throw protocolError(422, "Saved image edit base dimensions are unavailable.");
      return dimensions;
    } finally {
      await file.close();
    }
  };

  const finalizeSavedImageEditUnit = ({
    fileImport,
    prepared,
    actor,
  }: {
    fileImport: FileImportRecord;
    prepared: PreparedSavedImageEdit;
    actor: FileImportActor;
  }) => {
    const lineage = resolveImageEditLineage(
      prepared.intent,
      requiredStagingId(fileImport.targetSourceItemId, "target source item"),
    );
    const timestamp = deps.now();
    const newSource = prepared.intent.saveMode === "create_copy";
    const sourceItemId = newSource ? randomUUID() : String(lineage.item.id);
    const sourceRevisionId = randomUUID();
    const flattenedResourceId = stableId(`source-resource:${sourceRevisionId}:0`);
    const title = String(lineage.item.title);
    const renderedResource: SourceResourceInput & { resourceId: string } = {
      partId: prepared.rendered.part.id,
      blobSha256: prepared.rendered.sha256,
      role: "primary",
      fileName: prepared.rendered.part.fileName,
      declaredMediaType: "image/png",
      detectedMediaType: "image/png",
      sizeBytes: prepared.rendered.part.expectedSizeBytes,
      resourceId: flattenedResourceId,
    };
    const contentHash = hashManifest([renderedResource]);
    const metadata = {
      fileName: renderedResource.fileName,
      uploadAlias: normalizeAlias(renderedResource.fileName),
      mediaType: "image/png",
      semanticFileFamily: "image",
      sizeBytes: renderedResource.sizeBytes,
      captureMode: "managed",
      acquisitionChannel: fileImport.acquisitionChannel,
      correlationId: fileImport.correlationId,
      importId: fileImport.id,
      summary: `Saved image edit of ${title}`,
      parentRevisionId: prepared.intent.expectedParentRevisionId,
      documentBaseRevisionId: prepared.intent.documentBaseRevisionId,
      basePrimaryResourceId: prepared.intent.basePrimaryResourceId,
      editKind: "saved_image_edit",
      editorVersion: prepared.parsedDocument.editorVersion,
      exportWidth: prepared.exportDimensions.width,
      exportHeight: prepared.exportDimensions.height,
      pixelWidth: prepared.exportDimensions.width,
      pixelHeight: prepared.exportDimensions.height,
    };
    if (newSource) {
      deps.db
        .prepare(
          `INSERT INTO source_items (
             id, connection_id, external_id, external_url, kind, title,
             current_revision_id, state, first_seen_at, last_seen_at, deleted_at
           ) VALUES (?, ?, ?, NULL, 'image', ?, NULL, 'capturing', ?, ?, NULL)`,
        )
        .run(
          sourceItemId,
          UPLOADS_CONNECTION_ID,
          `upload:${sourceItemId}`,
          title,
          timestamp,
          timestamp,
        );
    }
    deps.db
      .prepare(
        `INSERT INTO source_revisions (
           id, source_item_id, external_revision, source_updated_at, metadata_json,
           content_manifest_json, content_hash, trust_level, sensitivity, captured_at
         ) VALUES (?, ?, NULL, NULL, ?, '[]', ?, ?, ?, ?)`,
      )
      .run(
        sourceRevisionId,
        sourceItemId,
        JSON.stringify(metadata),
        contentHash,
        lineage.trustLevel,
        lineage.sensitivity,
        timestamp,
      );
    deps.db
      .prepare(
        `INSERT INTO source_revision_resources (
           id, source_revision_id, blob_sha256, role, file_name, relative_path,
           declared_media_type, detected_media_type, size_bytes, ordinal,
           availability, created_at
         ) VALUES (?, ?, ?, 'primary', ?, NULL, 'image/png', 'image/png', ?, 0, 'managed', ?)`,
      )
      .run(
        flattenedResourceId,
        sourceRevisionId,
        renderedResource.blobSha256,
        renderedResource.fileName,
        renderedResource.sizeBytes,
        timestamp,
      );
    deps.db.prepare("UPDATE source_revisions SET content_manifest_json = ? WHERE id = ?").run(
      JSON.stringify([
        {
          blobSha256: renderedResource.blobSha256,
          role: "primary",
          mediaType: "image/png",
          fileName: renderedResource.fileName,
          sizeBytes: renderedResource.sizeBytes,
        },
      ]),
      sourceRevisionId,
    );
    deps.db
      .prepare(
        `INSERT INTO source_image_edits (
           source_revision_id, source_item_id, parent_revision_id, save_mode,
           document_base_revision_id, base_resource_id, flattened_resource_id,
           edit_document_blob_sha256, edit_document_media_type,
           edit_document_schema_version, editor_version, actor_kind, actor_id,
           correlation_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sourceRevisionId,
        sourceItemId,
        prepared.intent.expectedParentRevisionId,
        prepared.intent.saveMode,
        prepared.intent.documentBaseRevisionId,
        prepared.intent.basePrimaryResourceId,
        flattenedResourceId,
        prepared.document.sha256,
        IMAGE_EDIT_DOCUMENT_MEDIA_TYPE,
        IMAGE_EDIT_DOCUMENT_SCHEMA_VERSION,
        prepared.parsedDocument.editorVersion,
        actor.kind,
        actor.id,
        fileImport.correlationId,
        timestamp,
      );
    const advance = newSource
      ? deps.db
          .prepare(
            `UPDATE source_items
             SET current_revision_id = ?, state = 'ready_on_main', last_seen_at = ?
             WHERE id = ? AND current_revision_id IS NULL`,
          )
          .run(sourceRevisionId, timestamp, sourceItemId)
      : deps.db
          .prepare(
            `UPDATE source_items
             SET current_revision_id = ?, state = 'ready_on_main', last_seen_at = ?
             WHERE id = ? AND current_revision_id = ?`,
          )
          .run(sourceRevisionId, timestamp, sourceItemId, prepared.intent.expectedParentRevisionId);
    if (Number((advance as { changes: number }).changes) !== 1) {
      throw protocolError(409, "Source changed before the saved image edit could commit.");
    }
    const graph = createGraphManager(deps.db);
    const existingObject = graph
      .listObjects()
      .find(
        (object) =>
          object.referencedRecordKind === "source_item" &&
          object.referencedRecordId === sourceItemId,
      );
    const objectId = existingObject?.id ?? stableId(`source-object:${sourceItemId}`);
    const objectContent = {
      type: "image",
      kind: "source",
      title,
      sub: "Managed image",
      dataMeta: `${renderedResource.sizeBytes} bytes · ${renderedResource.blobSha256.slice(0, 12)}`,
      glyph: "◫",
      glyphColor: "#7aa7e0",
      tool: "source",
      port: "blue",
    };
    const objectMetadata = {
      sourceItemId,
      sourceRevisionId,
      sourceKind: "image",
      sourceState: "ready_on_main",
      connectionId: UPLOADS_CONNECTION_ID,
      connectionLabel: "Uploads",
      contentHash,
      trustLevel: lineage.trustLevel,
      sensitivity: lineage.sensitivity,
      captureMode: "managed",
      capturedAt: timestamp,
      representationCount: 1,
      totalBytes: renderedResource.sizeBytes,
      fileName: renderedResource.fileName,
      mediaType: "image/png",
      summary: metadata.summary,
      correlationId: fileImport.correlationId,
      pixelWidth: prepared.exportDimensions.width,
      pixelHeight: prepared.exportDimensions.height,
    };
    if (existingObject) {
      graph.updateObject({
        id: objectId,
        title,
        content: objectContent,
        metadata: objectMetadata,
        status: "active",
        updatedBy: actor.id,
        timestamp,
      });
    } else {
      graph.createObject({
        id: objectId,
        kind: "source",
        title,
        referencedRecordKind: "source_item",
        referencedRecordId: sourceItemId,
        content: objectContent,
        metadata: objectMetadata,
        createdBy: actor.id,
        timestamp,
      });
    }
    return {
      outcome: {
        blob: prepared.rendered.blobOutcome,
        source: newSource ? "created" : "revised",
        presentation: "not_requested",
        sourceItemId,
        sourceRevisionId,
        objectId,
        blobSha256: renderedResource.blobSha256,
      } satisfies FileImportOutcome,
      resources: [renderedResource],
    };
  };

  const createSavedImageEdit = async (
    request: CreateSavedImageEditRequest,
    actor: FileImportActor,
  ): Promise<CreateSavedImageEditResponse> => {
    const validated = validateCreateSavedImageEditRequest(request);
    const existingImport = deps.db
      .prepare(
        `SELECT 1 FROM file_imports
         WHERE actor_kind = ? AND actor_id = ? AND idempotency_key_digest = ?`,
      )
      .get(actor.kind, actor.id, digestIdempotencyKey(actor, validated.idempotencyKey));
    const lineage = resolveImageEditLineage(
      {
        expectedParentRevisionId: validated.expectedParentRevisionId,
        documentBaseRevisionId: validated.documentBaseRevisionId,
        basePrimaryResourceId: validated.basePrimaryResourceId,
        saveMode: validated.saveMode,
      },
      validated.sourceItemId,
      Boolean(existingImport),
    );
    const created = await deps.imports.createInternal(
      {
        idempotencyKey: validated.idempotencyKey,
        acquisitionChannel: "agent",
        files: [
          {
            fileName: validated.rendered.fileName,
            sizeBytes: validated.rendered.sizeBytes,
            declaredMediaType: validated.rendered.mediaType,
            clientSha256: validated.rendered.sha256,
          },
          {
            fileName: validated.editDocument.fileName,
            sizeBytes: validated.editDocument.sizeBytes,
            declaredMediaType: validated.editDocument.mediaType,
            clientSha256: validated.editDocument.sha256,
          },
        ],
        trustLevel: lineage.trustLevel,
        sensitivity: lineage.sensitivity,
        targetSourceItemId: validated.sourceItemId,
        imageEdit: {
          expectedParentRevisionId: validated.expectedParentRevisionId,
          documentBaseRevisionId: validated.documentBaseRevisionId,
          basePrimaryResourceId: validated.basePrimaryResourceId,
          saveMode: validated.saveMode,
        },
      },
      actor,
      true,
    );
    const roleByPart = new Map(
      created.fileImport.parts.map((part) => [
        part.id,
        part.ordinal === 0 ? ("rendered" as const) : ("edit_document" as const),
      ]),
    );
    return {
      imageEditId: created.fileImport.id,
      fileImport: created.fileImport,
      uploads: created.uploads.map((upload) => ({
        ...upload,
        role: roleByPart.get(upload.fileId) ?? "edit_document",
      })),
      idempotentReplay: created.idempotentReplay,
    };
  };

  const getSavedImageEdit = (sourceRevisionId: string): SavedImageEditRecord | undefined => {
    const row = deps.db
      .prepare("SELECT * FROM source_image_edits WHERE source_revision_id = ?")
      .get(sourceRevisionId) as Record<string, unknown> | undefined;
    return row ? savedImageEditFromRow(row) : undefined;
  };

  const getCurrentSavedImageEdit = (sourceItemId: string): SavedImageEditRecord | undefined => {
    const row = deps.db
      .prepare(
        `SELECT edit.*
         FROM source_items item
         JOIN source_image_edits edit ON edit.source_revision_id = item.current_revision_id
         WHERE item.id = ? AND item.deleted_at IS NULL`,
      )
      .get(sourceItemId) as Record<string, unknown> | undefined;
    return row ? savedImageEditFromRow(row) : undefined;
  };

  const getSavedImageEditDocument = (sourceRevisionId: string) => {
    const imageEdit = getSavedImageEdit(sourceRevisionId);
    if (!imageEdit) throw protocolError(404, "Unknown saved image edit.");
    return {
      imageEdit,
      path: deps.contentStore.blobPath(imageEdit.editDocumentBlobSha256),
    };
  };

  const finalizeSavedImageEdit = async (
    imageEditId: string,
    actor: FileImportActor,
  ): Promise<FinalizeSavedImageEditResponse> => {
    const staged = deps.imports.getInternal(imageEditId);
    assertImportActor(staged.fileImport, actor);
    if (!imageEditIntentFromImport(staged.fileImport)) {
      throw protocolError(404, "Unknown saved image edit.");
    }
    const finalized = await deps.imports.finalize(imageEditId, actor);
    const outcome = finalized.outcomes[0];
    if (!outcome) throw new Error("Saved image edit finalized without a source revision.");
    const imageEdit = getSavedImageEdit(outcome.sourceRevisionId);
    const content = createSourceRevisionContentViews(deps.db).get(outcome.sourceRevisionId);
    if (!imageEdit || !content) {
      throw new Error("Saved image edit finalization did not publish complete revision metadata.");
    }
    return { imageEdit, content, outcome };
  };

  const auditAfterFinalize: ImageEditFinalizeHooks["auditAfterFinalize"] = ({
    importId,
    correlationId,
    actor,
    totalBytes,
    outcome,
  }) => {
    const savedImageEdit = getSavedImageEdit(outcome.sourceRevisionId);
    if (!savedImageEdit) return;
    deps.recordAudit("image-edit.save", actor, {
      importId,
      correlationId,
      sourceItemId: outcome.sourceItemId,
      sourceRevisionId: outcome.sourceRevisionId,
      bytes: totalBytes,
      detail: {
        parentRevisionId: savedImageEdit.parentRevisionId,
        documentBaseRevisionId: savedImageEdit.documentBaseRevisionId,
        baseResourceId: savedImageEdit.baseResourceId,
        flattenedResourceId: savedImageEdit.flattenedResourceId,
        editDocumentBlobSha256: savedImageEdit.editDocumentBlobSha256,
        editDocumentSchemaVersion: savedImageEdit.editDocumentSchemaVersion,
        editorVersion: savedImageEdit.editorVersion,
        saveMode: savedImageEdit.saveMode,
      },
    });
  };

  const hooks: ImageEditFinalizeHooks = {
    intentFromImport: imageEditIntentFromImport,
    prepare: prepareSavedImageEdit,
    commitUnit: finalizeSavedImageEditUnit,
    auditAfterFinalize,
  };

  return {
    createSavedImageEdit,
    finalizeSavedImageEdit,
    getSavedImageEdit,
    getCurrentSavedImageEdit,
    getSavedImageEditDocument,
    hooks,
  };
}
