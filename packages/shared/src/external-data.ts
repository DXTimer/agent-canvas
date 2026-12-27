export const DATA_CONNECTION_KINDS = [
  "uploads",
  "local-files",
  "postgresql",
  "linear",
  "notion",
  "posthog",
  "better-stack",
  "agent-canvas-work",
] as const;

export type DataConnectionKind = (typeof DATA_CONNECTION_KINDS)[number];
export type DataConnectionStatus = "active" | "disabled" | "error";
export const SOURCE_ITEM_STATES = [
  "metadata_only",
  "source_available",
  "capturing",
  "ready_on_main",
  "ready_on_host",
  "host_bound",
  "stale",
  "blocked",
  "missing",
  "deleted",
] as const;
export type SourceItemState = (typeof SOURCE_ITEM_STATES)[number];
export const SOURCE_TRUST_LEVELS = ["user", "trusted_source", "untrusted_external"] as const;
export type SourceTrustLevel = (typeof SOURCE_TRUST_LEVELS)[number];
export const SOURCE_SENSITIVITIES = ["public", "internal", "confidential", "restricted"] as const;
export type SourceSensitivity = (typeof SOURCE_SENSITIVITIES)[number];
export const SOURCE_ORIGIN_KINDS = [
  "filesystem_path",
  "platform_bookmark",
  "connector_identity",
] as const;
export type SourceOriginKind = (typeof SOURCE_ORIGIN_KINDS)[number];
export const SOURCE_ORIGIN_AVAILABILITIES = [
  "unverified",
  "ready",
  "unavailable",
  "changed",
  "error",
] as const;
export type SourceOriginAvailability = (typeof SOURCE_ORIGIN_AVAILABILITIES)[number];
export const SOURCE_REVISION_RESOURCE_AVAILABILITIES = [
  "managed",
  "connector_host_only",
  "missing",
  "corrupt",
] as const;
export type SourceRevisionResourceAvailability =
  (typeof SOURCE_REVISION_RESOURCE_AVAILABILITIES)[number];
export const SOURCE_DERIVATION_STATES = [
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
  "quarantined",
] as const;
export type SourceDerivationState = (typeof SOURCE_DERIVATION_STATES)[number];
export const SOURCE_DERIVATION_DURABILITIES = ["durable", "cache"] as const;
export type SourceDerivationDurability = (typeof SOURCE_DERIVATION_DURABILITIES)[number];
export const CONTENT_HOLD_HOLDER_KINDS = [
  "context_package",
  "agent_run",
  "materialization",
  "transfer",
  "export",
  "backup",
  "restore",
  "derivation",
  "user",
  "gc_quarantine",
] as const;
export type ContentHoldHolderKind = (typeof CONTENT_HOLD_HOLDER_KINDS)[number];
export const CONTENT_HOLD_DURABILITIES = ["durable", "lease"] as const;
export type ContentHoldDurability = (typeof CONTENT_HOLD_DURABILITIES)[number];
export const FILE_IMPORT_ACQUISITION_CHANNELS = [
  "picker",
  "drop",
  "paste",
  "directory",
  "approved_path",
  "cli",
  "agent",
] as const;
export type FileImportAcquisitionChannel = (typeof FILE_IMPORT_ACQUISITION_CHANNELS)[number];
export const FILE_IMPORT_MODES = ["managed_copy", "managed_and_tracked", "reference_only"] as const;
export type FileImportMode = (typeof FILE_IMPORT_MODES)[number];
export const FILE_IMPORT_STATES = [
  "created",
  "receiving",
  "paused",
  "received",
  "finalizing",
  "processing",
  "completed",
  "failed",
  "cancelled",
] as const;
export type FileImportState = (typeof FILE_IMPORT_STATES)[number];
export const FILE_IMPORT_PART_STATES = [
  "pending",
  "receiving",
  "received",
  "verified",
  "installed",
  "failed",
  "cancelled",
] as const;
export type FileImportPartState = (typeof FILE_IMPORT_PART_STATES)[number];
export type ContentReplicaLocationKind = "main" | "host" | "object_store";
export type ContentReplicaState = "pending" | "ready" | "missing" | "corrupt" | "error";
export type ContextResourceRole = "primary" | "attachment" | "extracted_text" | "preview" | "data";
export type ContextResourceDelivery = "inline" | "materialized_file" | "retrieval" | "source_only";
export type MaterializationState = "creating" | "ready" | "failed" | "released";

export type DataConnectionRecord = {
  id: string;
  kind: DataConnectionKind;
  label: string;
  connectorHostId: string;
  config: Record<string, unknown>;
  credentialBindingRef?: string;
  syncPolicy: Record<string, unknown>;
  status: DataConnectionStatus;
  lastCheckedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type SourceItemRecord = {
  id: string;
  connectionId: string;
  externalId: string;
  externalUrl?: string;
  kind: string;
  title: string;
  currentRevisionId?: string;
  state: SourceItemState;
  firstSeenAt: string;
  lastSeenAt: string;
  deletedAt?: string;
};

export type ContentManifestEntry = {
  blobSha256: string;
  role: ContextResourceRole;
  mediaType: string;
  fileName: string;
  sizeBytes: number;
};

export type SourceRevisionRecord = {
  id: string;
  sourceItemId: string;
  externalRevision?: string;
  sourceUpdatedAt?: string;
  metadata: Record<string, unknown>;
  contentManifest: ContentManifestEntry[];
  contentHash: string;
  trustLevel: SourceTrustLevel;
  sensitivity: SourceSensitivity;
  capturedAt: string;
};

export type SourceOriginBindingRecord = {
  id: string;
  sourceItemId: string;
  kind: SourceOriginKind;
  hostId: string;
  locatorRef: string;
  displayHint?: string;
  filesystemIdentity: Record<string, unknown>;
  fingerprint: Record<string, unknown>;
  availability: SourceOriginAvailability;
  lastCheckedAt?: string;
  lastResolvedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type SourceRevisionResourceRecord = {
  id: string;
  sourceRevisionId: string;
  blobSha256?: string;
  role: ContextResourceRole;
  fileName: string;
  relativePath?: string;
  declaredMediaType?: string;
  detectedMediaType?: string;
  sizeBytes: number;
  ordinal: number;
  availability: SourceRevisionResourceAvailability;
  createdAt: string;
};

export type SourceDerivationRecord = {
  id: string;
  sourceRevisionId: string;
  processor: string;
  processorVersion: string;
  configurationHash: string;
  inputManifestHash: string;
  state: SourceDerivationState;
  durability: SourceDerivationDurability;
  startedAt?: string;
  finishedAt?: string;
  errorCode?: string;
  createdAt: string;
  updatedAt: string;
};

export type SourceDerivedResourceRecord = {
  id: string;
  sourceDerivationId: string;
  blobSha256: string;
  role: string;
  mediaType: string;
  fileName: string;
  sizeBytes: number;
  ordinal: number;
  createdAt: string;
};

export type RequestSourceDerivationRequest = {
  processor: string;
  processorVersion: string;
  configuration?: Record<string, unknown>;
  durability: SourceDerivationDurability;
  correlationId?: string;
};

export type SourceDerivationView = {
  derivation: SourceDerivationRecord;
  resources: SourceDerivedResourceRecord[];
  outcome?: "created" | "reused" | "regenerated";
};

export type SourceRevisionContentView = {
  item: SourceItemRecord;
  revision: SourceRevisionRecord;
  resources: SourceRevisionResourceRecord[];
  derivations: SourceDerivationView[];
};

export type ContentHoldRecord = {
  id: string;
  blobSha256: string;
  holderKind: ContentHoldHolderKind;
  holderId: string;
  reason: string;
  durability: ContentHoldDurability;
  expiresAt?: string;
  createdAt: string;
};

export type FileImportRecord = {
  id: string;
  idempotencyKeyDigest: string;
  actorKind: string;
  actorId: string;
  correlationId: string;
  connectionId: string;
  acquisitionChannel: FileImportAcquisitionChannel;
  mode: FileImportMode;
  state: FileImportState;
  trustLevel: SourceTrustLevel;
  sensitivity: SourceSensitivity;
  destinationCanvasId?: string;
  destinationX?: number;
  destinationY?: number;
  batchLayout?: string;
  targetSourceItemId?: string;
  partCount: number;
  totalBytes: number;
  receivedBytes: number;
  verifiedBytes: number;
  reservedBytes: number;
  progress: Record<string, unknown>;
  stagingDirectoryId?: string;
  sourceReady: boolean;
  result?: Record<string, unknown>;
  failureCode?: string;
  failureDetail?: string;
  startedAt?: string;
  finishedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type FileImportPartRecord = {
  id: string;
  fileImportId: string;
  ordinal: number;
  state: FileImportPartState;
  fileName: string;
  relativePath?: string;
  declaredMediaType?: string;
  expectedSizeBytes: number;
  clientSha256?: string;
  receivedBytes: number;
  verifiedBytes: number;
  receivedRanges: Array<{ start: number; end: number }>;
  stagingFileId?: string;
  stagingExpiresAt?: string;
  uploadCapabilityDigest?: string;
  blobSha256?: string;
  sourceRevisionResourceId?: string;
  failureCode?: string;
  failureDetail?: string;
  createdAt: string;
  updatedAt: string;
};

export type ContentBlobRecord = {
  sha256: string;
  sizeBytes: number;
  mediaType: string;
  storageClass: "managed" | "cache";
  createdAt: string;
  verifiedAt: string;
};

export type ContentReplicaRecord = {
  blobSha256: string;
  locationKind: ContentReplicaLocationKind;
  locationId: string;
  state: ContentReplicaState;
  lastVerifiedAt?: string;
  lastAccessedAt?: string;
  evictable: boolean;
  error?: string;
};

export type ContextPackageResourceRecord = {
  id: string;
  contextPackageId: string;
  sourceItemId?: string;
  sourceRevisionId?: string;
  blobSha256?: string;
  role: ContextResourceRole;
  pathHint?: string;
  required: boolean;
  delivery: ContextResourceDelivery;
  trustLevel: SourceTrustLevel;
  sensitivity: SourceSensitivity;
  inclusionReason: string;
};

export type MaterializationRecord = {
  id: string;
  contextPackageId: string;
  hostId: string;
  sessionId?: string;
  state: MaterializationState;
  rootPath: string;
  manifestHash: string;
  leaseExpiresAt: string;
  createdAt: string;
  updatedAt: string;
  cleanedAt?: string;
  error?: string;
};

export type CreateDataConnectionRequest = {
  id?: string;
  kind: DataConnectionKind;
  label: string;
  connectorHostId?: string;
  config?: Record<string, unknown>;
  syncPolicy?: Record<string, unknown>;
};

export type UpdateDataConnectionRequest = {
  label?: string;
  connectorHostId?: string;
  config?: Record<string, unknown>;
  syncPolicy?: Record<string, unknown>;
  status?: DataConnectionStatus;
};

export type DeleteDataConnectionResponse = { id: string; deleted: true };

export type ProvisionDataConnectionRequest = {
  connection: DataConnectionRecord;
  canonicalHostId: string;
};

export type DeprovisionDataConnectionRequest = {
  canonicalHostId: string;
};

export type CaptureManagedFileRequest = {
  connectionId: string;
  path: string;
  title?: string;
  mode?: "managed_copy" | "reference_only";
  canvasId?: string;
  position?: { x: number; y: number };
  trustLevel?: SourceTrustLevel;
  sensitivity?: SourceSensitivity;
};

export type CaptureDirectoryRequest = CaptureManagedFileRequest & {
  ignore?: string[];
  fileCountLimit?: number;
  byteLimit?: number;
};

export type BindDataConnectionCredentialRequest = {
  value: string;
};

export type CapturePostgresQueryRequest = {
  connectionId: string;
  title: string;
  query: string;
  rowLimit?: number;
  byteLimit?: number;
  timeoutMs?: number;
  canvasId?: string;
  position?: { x: number; y: number };
  sensitivity?: SourceSensitivity;
};

export type CaptureNotionPageRequest = {
  connectionId: string;
  pageId: string;
  title?: string;
  includeTranscript?: boolean;
  includeAttachments?: boolean;
  maxBytes?: number;
  canvasId?: string;
  position?: { x: number; y: number };
  sensitivity?: SourceSensitivity;
};

export type SearchNotionRequest = {
  connectionId: string;
  query?: string;
  cursor?: string;
  pageSize?: number;
};

export type DiscoveredSourceItem = {
  externalId: string;
  externalUrl?: string;
  kind: string;
  title: string;
  sourceUpdatedAt?: string;
};

export type SearchNotionResponse = {
  items: DiscoveredSourceItem[];
  nextCursor?: string;
  hasMore: boolean;
};

export type SearchLinearIssuesRequest = {
  connectionId: string;
  query?: string;
  teamId?: string;
  updatedAfter?: string;
  cursor?: string;
  pageSize?: number;
};

export type SearchLinearIssuesResponse = SearchNotionResponse;

export type CaptureLinearIssueRequest = {
  connectionId: string;
  issueId: string;
  title?: string;
  canvasId?: string;
  position?: { x: number; y: number };
  sensitivity?: SourceSensitivity;
};

export type CapturePostHogQueryRequest = {
  connectionId: string;
  title: string;
  query: string;
  rowLimit?: number;
  byteLimit?: number;
  timeoutMs?: number;
  insightId?: string;
  timeRange?: { from: string; to: string };
  filters?: Record<string, unknown>;
  breakdowns?: string[];
  timezone?: string;
  sampling?: number;
  canvasId?: string;
  position?: { x: number; y: number };
  sensitivity?: SourceSensitivity;
};

export type CaptureBetterStackQueryRequest = Omit<
  CapturePostHogQueryRequest,
  "insightId" | "filters" | "breakdowns" | "sampling"
> & {
  timeRange: { from: string; to: string };
  sourceId?: string;
  copyMode?: "managed_copy" | "source_only";
};

export type BetterStackUptimeResource = "monitors" | "incidents";

export type ListBetterStackUptimeRequest = {
  connectionId: string;
  resource: BetterStackUptimeResource;
  page?: number;
  from?: string;
  to?: string;
  resolved?: boolean;
  acknowledged?: boolean;
  monitorId?: string;
};

export type ListBetterStackUptimeResponse = {
  items: DiscoveredSourceItem[];
  page: number;
  nextPage?: number;
  hasMore: boolean;
};

export type CaptureBetterStackUptimeRequest = ListBetterStackUptimeRequest & {
  title?: string;
  canvasId?: string;
  position?: { x: number; y: number };
  sensitivity?: SourceSensitivity;
};

export type SearchCapturedSourcesRequest = {
  query: string;
  connectionId?: string;
  limit?: number;
};

export type SearchCapturedSourceResult = {
  item: SourceItemRecord;
  revision: SourceRevisionRecord;
  snippet: string;
  rank: number;
};

export type RefreshSourceRequest = {
  title?: string;
  query?: string;
  mode?: "managed_copy" | "reference_only";
  ignore?: string[];
  fileCountLimit?: number;
  rowLimit?: number;
  byteLimit?: number;
  timeoutMs?: number;
  insightId?: string;
  timeRange?: { from: string; to: string };
  filters?: Record<string, unknown>;
  breakdowns?: string[];
  timezone?: string;
  sampling?: number;
  sourceId?: string;
  copyMode?: "managed_copy" | "source_only";
  includeTranscript?: boolean;
  includeAttachments?: boolean;
  teamId?: string;
  updatedAfter?: string;
  maxBytes?: number;
  page?: number;
  from?: string;
  to?: string;
  resolved?: boolean;
  acknowledged?: boolean;
  monitorId?: string;
  canvasId?: string;
  position?: { x: number; y: number };
  sensitivity?: SourceSensitivity;
};

export type IngestionJobState = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type IngestionJobRecord = {
  id: string;
  connectionId: string;
  kind: string;
  state: IngestionJobState;
  progress: Record<string, unknown>;
  attempt: number;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type ExternalDataAuditOutcome = "succeeded" | "failed" | "denied" | "cancelled";
export type ExternalDataAuditRecord = {
  id: string;
  action: string;
  actorKind: "user" | "daemon" | "session" | "system";
  actorId?: string;
  connectionId?: string;
  sourceItemId?: string;
  sourceRevisionId?: string;
  contextPackageId?: string;
  materializationId?: string;
  sourceHostId?: string;
  targetHostId?: string;
  bytes?: number;
  outcome: ExternalDataAuditOutcome;
  policyDecision?: string;
  detail: Record<string, unknown>;
  createdAt: string;
};

export type ProviderWriteGrantRecord = {
  id: string;
  connectionId: string;
  capability: string;
  resourceScope: string;
  approvedBy: string;
  state: "active" | "revoked";
  expiresAt: string;
  createdAt: string;
  revokedAt?: string;
};

export type RequestProviderWriteGrantRequest = {
  connectionId: string;
  capability: string;
  resourceScope: string;
  expiresAt: string;
};

export type ProviderWriteGrantRequestRecord = RequestProviderWriteGrantRequest & {
  id: string;
  state: "awaiting_user" | "fulfilled" | "expired" | "cancelled";
  requestedBySessionId?: string;
  contextCapabilityGrantId?: string;
  setupPlanId?: string;
  createdAt: string;
  updatedAt: string;
  approvedBy?: string;
  fulfilledGrantId?: string;
};

export type ApproveProviderWriteGrantRequest = {
  challengeId: string;
  presenceResponse: unknown;
  actionDigest: string;
  payloadDigest: string;
  payloadSalt: string;
};

export type ApproveProviderWriteGrantResponse = {
  request: ProviderWriteGrantRequestRecord;
  grant: ProviderWriteGrantRecord;
};

export type CaptureSourceResponse = {
  item: SourceItemRecord;
  revision: SourceRevisionRecord;
  blobs: ContentBlobRecord[];
  objectId?: string;
  presentationId?: string;
};

export type PlaceSourceOnCanvasRequest = {
  canvasId: string;
  position?: { x: number; y: number };
};

export type PlaceSourceOnCanvasResponse = {
  sourceItemId: string;
  sourceRevisionId: string;
  objectId: string;
  presentationId: string;
};

export type AddContextPackageResourcesRequest = {
  sourceItemIds: string[];
  required?: boolean;
  delivery?: ContextResourceDelivery;
};

export type MaterializeContextPackageRequest = {
  hostId?: string;
  sessionId?: string;
  leaseSeconds?: number;
};

export type PrepareRemoteMaterializationRequest = MaterializeContextPackageRequest & {
  sourceBaseUrl: string;
  resources: ContextPackageResourceRecord[];
  /**
   * Signed batch negotiation plan. The worker still computes every SHA-256
   * from received bytes; this plan supplies bounded expected sizes only.
   */
  blobPlan: Array<{ sha256: string; sizeBytes: number }>;
  correlationId: string;
};

export type ContextPackagePreflightResponse = {
  contextPackageId: string;
  hostId: string;
  ready: boolean;
  resources: Array<
    ContextPackageResourceRecord & {
      available: boolean;
      reason?: string;
    }
  >;
};
