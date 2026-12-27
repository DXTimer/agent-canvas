import {
  CONTENT_HOLD_DURABILITIES,
  CONTENT_HOLD_HOLDER_KINDS,
  FILE_IMPORT_ACQUISITION_CHANNELS,
  FILE_IMPORT_MODES,
  FILE_IMPORT_PART_STATES,
  FILE_IMPORT_STATES,
  SOURCE_DERIVATION_DURABILITIES,
  SOURCE_DERIVATION_STATES,
  SOURCE_ORIGIN_AVAILABILITIES,
  SOURCE_ORIGIN_KINDS,
  SOURCE_REVISION_RESOURCE_AVAILABILITIES,
  SOURCE_ITEM_STATES,
  SOURCE_SENSITIVITIES,
  SOURCE_TRUST_LEVELS,
  type ContentHoldRecord,
  type ContentBlobRecord,
  type ContentReplicaRecord,
  type ContextPackageResourceRecord,
  type DataConnectionRecord,
  type FileImportPartRecord,
  type FileImportRecord,
  type MaterializationRecord,
  type SourceDerivationRecord,
  type SourceDerivedResourceRecord,
  type SourceItemRecord,
  type SourceOriginBindingRecord,
  type SourceRevisionResourceRecord,
  type SourceRevisionRecord,
  type SavedImageEditRecord,
} from "@agent-canvas/shared";
import {
  IMAGE_EDIT_DOCUMENT_MEDIA_TYPE,
  IMAGE_EDIT_DOCUMENT_SCHEMA_VERSION,
} from "@agent-canvas/shared";

function jsonRecord(value: unknown): Record<string, unknown> {
  return typeof value === "string" && value ? (JSON.parse(value) as Record<string, unknown>) : {};
}

function optionalString(value: unknown) {
  return value === null || value === undefined || value === "" ? undefined : String(value);
}

function nonNegativeNumber(value: unknown, field: string) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`Invalid ${field}: expected a non-negative number.`);
  }
  return number;
}

function nonNegativeInteger(value: unknown, field: string) {
  const number = nonNegativeNumber(value, field);
  if (!Number.isInteger(number)) {
    throw new Error(`Invalid ${field}: expected a non-negative integer.`);
  }
  return number;
}

function enumValue<const Values extends readonly string[]>(
  value: unknown,
  values: Values,
  field: string,
): Values[number] {
  const candidate = String(value);
  if (!values.includes(candidate)) {
    throw new Error(`Invalid ${field}: ${candidate}.`);
  }
  return candidate as Values[number];
}

function jsonRanges(value: unknown): Array<{ start: number; end: number }> {
  const parsed = typeof value === "string" && value ? (JSON.parse(value) as unknown) : [];
  if (!Array.isArray(parsed)) {
    throw new Error("Invalid received_ranges_json: expected an array.");
  }
  return parsed.map((range, index) => {
    if (!range || typeof range !== "object") {
      throw new Error(`Invalid received_ranges_json[${index}]: expected an object.`);
    }
    const record = range as Record<string, unknown>;
    const start = nonNegativeInteger(record.start, `received_ranges_json[${index}].start`);
    const end = nonNegativeInteger(record.end, `received_ranges_json[${index}].end`);
    if (end < start) {
      throw new Error(`Invalid received_ranges_json[${index}]: end precedes start.`);
    }
    return { start, end };
  });
}

export function dataConnectionFromRow(row: Record<string, unknown>): DataConnectionRecord {
  return {
    id: String(row.id),
    kind: String(row.kind) as DataConnectionRecord["kind"],
    label: String(row.label),
    connectorHostId: String(row.connector_host_id),
    config: jsonRecord(row.non_secret_config_json),
    credentialBindingRef: row.credential_binding_ref
      ? String(row.credential_binding_ref)
      : undefined,
    syncPolicy: jsonRecord(row.sync_policy_json),
    status: String(row.status) as DataConnectionRecord["status"],
    lastCheckedAt: row.last_checked_at ? String(row.last_checked_at) : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function sourceItemFromRow(row: Record<string, unknown>): SourceItemRecord {
  return {
    id: String(row.id),
    connectionId: String(row.connection_id),
    externalId: String(row.external_id),
    externalUrl: row.external_url ? String(row.external_url) : undefined,
    kind: String(row.kind),
    title: String(row.title),
    currentRevisionId: row.current_revision_id ? String(row.current_revision_id) : undefined,
    state: enumValue(row.state, SOURCE_ITEM_STATES, "source item state"),
    firstSeenAt: String(row.first_seen_at),
    lastSeenAt: String(row.last_seen_at),
    deletedAt: row.deleted_at ? String(row.deleted_at) : undefined,
  };
}

export function sourceRevisionFromRow(row: Record<string, unknown>): SourceRevisionRecord {
  return {
    id: String(row.id),
    sourceItemId: String(row.source_item_id),
    externalRevision: row.external_revision ? String(row.external_revision) : undefined,
    sourceUpdatedAt: row.source_updated_at ? String(row.source_updated_at) : undefined,
    metadata: jsonRecord(row.metadata_json),
    contentManifest: JSON.parse(
      String(row.content_manifest_json),
    ) as SourceRevisionRecord["contentManifest"],
    contentHash: String(row.content_hash),
    trustLevel: enumValue(row.trust_level, SOURCE_TRUST_LEVELS, "source revision trust level"),
    sensitivity: enumValue(row.sensitivity, SOURCE_SENSITIVITIES, "source revision sensitivity"),
    capturedAt: String(row.captured_at),
  };
}

export function sourceOriginBindingFromRow(
  row: Record<string, unknown>,
): SourceOriginBindingRecord {
  return {
    id: String(row.id),
    sourceItemId: String(row.source_item_id),
    kind: enumValue(row.kind, SOURCE_ORIGIN_KINDS, "source origin kind"),
    hostId: String(row.host_id),
    locatorRef: String(row.locator_ref),
    displayHint: optionalString(row.display_hint),
    filesystemIdentity: jsonRecord(row.filesystem_identity_json),
    fingerprint: jsonRecord(row.fingerprint_json),
    availability: enumValue(
      row.availability,
      SOURCE_ORIGIN_AVAILABILITIES,
      "source origin availability",
    ),
    lastCheckedAt: optionalString(row.last_checked_at),
    lastResolvedAt: optionalString(row.last_resolved_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function sourceRevisionResourceFromRow(
  row: Record<string, unknown>,
): SourceRevisionResourceRecord {
  const roles = ["primary", "attachment", "extracted_text", "preview", "data"] as const;
  return {
    id: String(row.id),
    sourceRevisionId: String(row.source_revision_id),
    blobSha256: optionalString(row.blob_sha256),
    role: enumValue(row.role, roles, "source revision resource role"),
    fileName: String(row.file_name),
    relativePath: optionalString(row.relative_path),
    declaredMediaType: optionalString(row.declared_media_type),
    detectedMediaType: optionalString(row.detected_media_type),
    sizeBytes: nonNegativeInteger(row.size_bytes, "source revision resource size_bytes"),
    ordinal: nonNegativeInteger(row.ordinal, "source revision resource ordinal"),
    availability: enumValue(
      row.availability,
      SOURCE_REVISION_RESOURCE_AVAILABILITIES,
      "source revision resource availability",
    ),
    createdAt: String(row.created_at),
  };
}

export function savedImageEditFromRow(row: Record<string, unknown>): SavedImageEditRecord {
  if (row.edit_document_media_type !== IMAGE_EDIT_DOCUMENT_MEDIA_TYPE) {
    throw new Error("Invalid saved image edit document media type.");
  }
  if (Number(row.edit_document_schema_version) !== IMAGE_EDIT_DOCUMENT_SCHEMA_VERSION) {
    throw new Error("Invalid saved image edit document schema version.");
  }
  return {
    sourceRevisionId: String(row.source_revision_id),
    sourceItemId: String(row.source_item_id),
    parentRevisionId: String(row.parent_revision_id),
    saveMode: String(row.save_mode) as SavedImageEditRecord["saveMode"],
    documentBaseRevisionId: String(row.document_base_revision_id),
    baseResourceId: String(row.base_resource_id),
    flattenedResourceId: String(row.flattened_resource_id),
    editDocumentBlobSha256: String(row.edit_document_blob_sha256),
    editDocumentMediaType: IMAGE_EDIT_DOCUMENT_MEDIA_TYPE,
    editDocumentSchemaVersion: IMAGE_EDIT_DOCUMENT_SCHEMA_VERSION,
    editorVersion: String(row.editor_version),
    actorKind: String(row.actor_kind) as SavedImageEditRecord["actorKind"],
    actorId: String(row.actor_id),
    correlationId: String(row.correlation_id),
    createdAt: String(row.created_at),
  };
}

export function sourceDerivationFromRow(row: Record<string, unknown>): SourceDerivationRecord {
  return {
    id: String(row.id),
    sourceRevisionId: String(row.source_revision_id),
    processor: String(row.processor),
    processorVersion: String(row.processor_version),
    configurationHash: String(row.configuration_hash),
    inputManifestHash: String(row.input_manifest_hash),
    state: enumValue(row.state, SOURCE_DERIVATION_STATES, "source derivation state"),
    durability: enumValue(
      row.durability,
      SOURCE_DERIVATION_DURABILITIES,
      "source derivation durability",
    ),
    startedAt: optionalString(row.started_at),
    finishedAt: optionalString(row.finished_at),
    errorCode: optionalString(row.error_code),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function sourceDerivedResourceFromRow(
  row: Record<string, unknown>,
): SourceDerivedResourceRecord {
  return {
    id: String(row.id),
    sourceDerivationId: String(row.source_derivation_id),
    blobSha256: String(row.blob_sha256),
    role: String(row.role),
    mediaType: String(row.media_type),
    fileName: String(row.file_name),
    sizeBytes: nonNegativeInteger(row.size_bytes, "source derived resource size_bytes"),
    ordinal: nonNegativeInteger(row.ordinal, "source derived resource ordinal"),
    createdAt: String(row.created_at),
  };
}

export function contentHoldFromRow(row: Record<string, unknown>): ContentHoldRecord {
  return {
    id: String(row.id),
    blobSha256: String(row.blob_sha256),
    holderKind: enumValue(row.holder_kind, CONTENT_HOLD_HOLDER_KINDS, "content hold holder kind"),
    holderId: String(row.holder_id),
    reason: String(row.reason),
    durability: enumValue(row.durability, CONTENT_HOLD_DURABILITIES, "content hold durability"),
    expiresAt: optionalString(row.expires_at),
    createdAt: String(row.created_at),
  };
}

export function fileImportFromRow(row: Record<string, unknown>): FileImportRecord {
  return {
    id: String(row.id),
    idempotencyKeyDigest: String(row.idempotency_key_digest),
    actorKind: String(row.actor_kind),
    actorId: String(row.actor_id),
    correlationId: String(row.correlation_id),
    connectionId: String(row.connection_id),
    acquisitionChannel: enumValue(
      row.acquisition_channel,
      FILE_IMPORT_ACQUISITION_CHANNELS,
      "file import acquisition channel",
    ),
    mode: enumValue(row.mode, FILE_IMPORT_MODES, "file import mode"),
    state: enumValue(row.state, FILE_IMPORT_STATES, "file import state"),
    trustLevel: enumValue(row.trust_level, SOURCE_TRUST_LEVELS, "file import trust level"),
    sensitivity: enumValue(row.sensitivity, SOURCE_SENSITIVITIES, "file import sensitivity"),
    destinationCanvasId: optionalString(row.destination_canvas_id),
    destinationX:
      row.destination_x === null || row.destination_x === undefined
        ? undefined
        : Number(row.destination_x),
    destinationY:
      row.destination_y === null || row.destination_y === undefined
        ? undefined
        : Number(row.destination_y),
    batchLayout: optionalString(row.batch_layout),
    targetSourceItemId: optionalString(row.target_source_item_id),
    partCount: nonNegativeInteger(row.part_count, "file import part_count"),
    totalBytes: nonNegativeInteger(row.total_bytes, "file import total_bytes"),
    receivedBytes: nonNegativeInteger(row.received_bytes, "file import received_bytes"),
    verifiedBytes: nonNegativeInteger(row.verified_bytes, "file import verified_bytes"),
    reservedBytes: nonNegativeInteger(row.reserved_bytes, "file import reserved_bytes"),
    progress: jsonRecord(row.progress_json),
    stagingDirectoryId: optionalString(row.staging_directory_id),
    sourceReady: Boolean(row.source_ready),
    result:
      row.result_json === null || row.result_json === undefined
        ? undefined
        : jsonRecord(row.result_json),
    failureCode: optionalString(row.failure_code),
    failureDetail: optionalString(row.failure_detail),
    startedAt: optionalString(row.started_at),
    finishedAt: optionalString(row.finished_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function fileImportPartFromRow(row: Record<string, unknown>): FileImportPartRecord {
  return {
    id: String(row.id),
    fileImportId: String(row.file_import_id),
    ordinal: nonNegativeInteger(row.ordinal, "file import part ordinal"),
    state: enumValue(row.state, FILE_IMPORT_PART_STATES, "file import part state"),
    fileName: String(row.file_name),
    relativePath: optionalString(row.relative_path),
    declaredMediaType: optionalString(row.declared_media_type),
    expectedSizeBytes: nonNegativeInteger(
      row.expected_size_bytes,
      "file import part expected_size_bytes",
    ),
    clientSha256: optionalString(row.client_sha256),
    receivedBytes: nonNegativeInteger(row.received_bytes, "file import part received_bytes"),
    verifiedBytes: nonNegativeInteger(row.verified_bytes, "file import part verified_bytes"),
    receivedRanges: jsonRanges(row.received_ranges_json),
    stagingFileId: optionalString(row.staging_file_id),
    stagingExpiresAt: optionalString(row.staging_expires_at),
    uploadCapabilityDigest: optionalString(row.upload_capability_digest),
    blobSha256: optionalString(row.blob_sha256),
    sourceRevisionResourceId: optionalString(row.source_revision_resource_id),
    failureCode: optionalString(row.failure_code),
    failureDetail: optionalString(row.failure_detail),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function contentBlobFromRow(row: Record<string, unknown>): ContentBlobRecord {
  return {
    sha256: String(row.sha256),
    sizeBytes: Number(row.size_bytes),
    mediaType: String(row.media_type),
    storageClass: String(row.storage_class) as ContentBlobRecord["storageClass"],
    createdAt: String(row.created_at),
    verifiedAt: String(row.verified_at),
  };
}

export function contentReplicaFromRow(row: Record<string, unknown>): ContentReplicaRecord {
  return {
    blobSha256: String(row.blob_sha256),
    locationKind: String(row.location_kind) as ContentReplicaRecord["locationKind"],
    locationId: String(row.location_id),
    state: String(row.state) as ContentReplicaRecord["state"],
    lastVerifiedAt: row.last_verified_at ? String(row.last_verified_at) : undefined,
    lastAccessedAt: row.last_accessed_at ? String(row.last_accessed_at) : undefined,
    evictable: Boolean(row.evictable),
    error: row.error ? String(row.error) : undefined,
  };
}

export function contextPackageResourceFromRow(
  row: Record<string, unknown>,
): ContextPackageResourceRecord {
  return {
    id: String(row.id),
    contextPackageId: String(row.context_package_id),
    sourceItemId: row.source_item_id ? String(row.source_item_id) : undefined,
    sourceRevisionId: row.source_revision_id ? String(row.source_revision_id) : undefined,
    blobSha256: row.blob_sha256 ? String(row.blob_sha256) : undefined,
    role: String(row.role) as ContextPackageResourceRecord["role"],
    pathHint: row.path_hint ? String(row.path_hint) : undefined,
    required: Boolean(row.required),
    delivery: String(row.delivery) as ContextPackageResourceRecord["delivery"],
    trustLevel: String(row.trust_level) as ContextPackageResourceRecord["trustLevel"],
    sensitivity: String(row.sensitivity) as ContextPackageResourceRecord["sensitivity"],
    inclusionReason: String(row.inclusion_reason),
  };
}

export function materializationFromRow(row: Record<string, unknown>): MaterializationRecord {
  return {
    id: String(row.id),
    contextPackageId: String(row.context_package_id),
    hostId: String(row.host_id),
    sessionId: row.session_id ? String(row.session_id) : undefined,
    state: String(row.state) as MaterializationRecord["state"],
    rootPath: String(row.root_path),
    manifestHash: String(row.manifest_hash),
    leaseExpiresAt: String(row.lease_expires_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    cleanedAt: row.cleaned_at ? String(row.cleaned_at) : undefined,
    error: row.error ? String(row.error) : undefined,
  };
}
