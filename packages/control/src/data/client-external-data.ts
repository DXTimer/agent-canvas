import type {
  CaptureBetterStackQueryRequest,
  CaptureBetterStackUptimeRequest,
  CaptureDirectoryRequest,
  CaptureLinearIssueRequest,
  CaptureManagedFileRequest,
  CaptureNotionPageRequest,
  CapturePostHogQueryRequest,
  CapturePostgresQueryRequest,
  CaptureSourceResponse,
  CreateDataConnectionRequest,
  DiscoveredSourceItem,
  ListBetterStackUptimeRequest,
  RequestProviderWriteGrantRequest,
  SourceItemRecord,
  SourceOriginBindingRecord,
  UpdateDataConnectionRequest,
  RefreshSourceRequest,
} from "@agent-canvas/shared";
import type { ApiRoute, RequestOf } from "@agent-canvas/shared/api-routes";
import { apiPath } from "@agent-canvas/shared/api-routes";
import { EXTERNAL_DATA_ROUTES } from "@agent-canvas/shared/api-routes";
import { jsonRequest, routeRequest } from "./client-request";

export type ExternalDataStats = {
  connections: Record<string, number>;
  connectionKinds: Record<string, number>;
  sourceStates: Record<string, number>;
  jobs: Record<string, number>;
  materializations: Record<string, number>;
  auditOutcomes: Record<string, number>;
  revisions: number;
  truncatedRevisions: number;
  imports: {
    byState: Record<string, number>;
    active: number;
    totalBytes: number;
    receivedBytes: number;
    verifiedBytes: number;
    reservedBytes: number;
    oldestAgeMs: number;
    averageReceiveBytesPerSecond: number;
    failures: number;
    cancellations: number;
  };
  deduplication: {
    logicalManagedBytes: number;
    physicalManagedBytes: number;
    savingsBytes: number;
  };
  storage: {
    logical: {
      originalBytes: number;
      durableDerivedBytes: number;
      cacheDerivedBytes: number;
    };
    physical: {
      originalBytes: number;
      durableDerivedBytes: number;
      cacheBytes: number;
      totalBytes: number;
    };
    durableHealth: { missing: number; corrupt: number };
    disk: {
      availableBytes: number;
      totalBytes: number;
      minimumFreeBytes: number;
      pressure: boolean;
    };
  };
  staging: {
    activeReservations: number;
    reservedBytes: number;
    receivedBytes: number;
    diskHeadroomBytes: number;
    pressure: boolean;
  };
  lifecycle: { softDeletedSources: number; pendingPurgeBytes: number };
  gc: {
    heldBlobCount: number;
    heldBytes: number;
    candidateBlobCount: number;
    candidateBytes: number;
    quarantinedBlobCount: number;
    reclaimedBytes: number;
  };
  blobs: { count: number; bytes: number; managedBytes: number; cacheBytes: number };
  transferBytes: number;
  connectorErrors: number;
};

export type SourceLifecyclePreview = {
  sourceItemId: string;
  objectIds: string[];
  presentationIds: string[];
  canvasIds: string[];
  relationIds: string[];
};

export type SourcePurgePreview = {
  sourceItemId: string;
  deletedAt: string;
  deletedBy?: string;
  eligibleAt: string;
  revisionIds: string[];
  eligibleRevisionIds: string[];
  retainedRevisionIds: string[];
  blobHashes: string[];
  originalBlobsBecomingUnreferenced: Array<{ sha256: string; sizeBytes: number }>;
  derivedBlobsBecomingUnreferenced: Array<{ sha256: string; sizeBytes: number }>;
  activeHolds: Array<{
    id: string;
    blobSha256: string;
    holderKind: string;
    holderId: string;
    reason: string;
    durability: string;
    expiresAt?: string;
  }>;
  immediatelyReclaimableBytes: number;
  eventuallyReclaimableBytes: number;
  blockers: Array<{ kind: string; id: string }>;
  canPurge: boolean;
};

export const externalDataApi = {
  connections: () => routeRequest(EXTERNAL_DATA_ROUTES.listDataConnections, {}),
  createConnection: (request: CreateDataConnectionRequest) =>
    routeRequest(EXTERNAL_DATA_ROUTES.createDataConnection, { body: request }),
  testConnection: (id: string) =>
    routeRequest(EXTERNAL_DATA_ROUTES.testDataConnection, { params: { connectionId: id } }),
  updateConnection: (id: string, request: UpdateDataConnectionRequest) =>
    routeRequest(EXTERNAL_DATA_ROUTES.updateDataConnection, {
      params: { connectionId: id },
      body: request,
    }),
  sources: (connectionId?: string) =>
    routeRequest(EXTERNAL_DATA_ROUTES.listDataSources, {
      query: { includeDeleted: true, connectionId },
    }),
  revisions: (sourceItemId: string) =>
    routeRequest(EXTERNAL_DATA_ROUTES.sourceRevisions, { params: { sourceItemId } }),
  refreshSource: (sourceItemId: string, request: RefreshSourceRequest) =>
    routeRequest(EXTERNAL_DATA_ROUTES.refreshSource, { params: { sourceItemId }, body: request }),
  /** Response is `SourceLifecyclePreview` — a `packages/control`-only type, not shared. */
  deletePreview: (sourceItemId: string) =>
    jsonRequest<SourceLifecyclePreview>(
      apiPath(EXTERNAL_DATA_ROUTES.sourceItemDeletePreview, { sourceItemId }),
    ),
  /** Response is a daemon-local anonymous shape, not a shared type. */
  softDelete: (sourceItemId: string) =>
    jsonRequest<{ item: SourceItemRecord; eligibleAt: string }>(
      apiPath(EXTERNAL_DATA_ROUTES.sourceItemSoftDelete, { sourceItemId }),
      { method: "POST" },
    ),
  restorePreview: (sourceItemId: string) =>
    jsonRequest<SourceLifecyclePreview>(
      apiPath(EXTERNAL_DATA_ROUTES.sourceItemRestorePreview, { sourceItemId }),
    ),
  /** Response is a daemon-local anonymous shape, not a shared type. */
  restore: (sourceItemId: string, presentationIds: string[] = []) =>
    jsonRequest<{ item: SourceItemRecord; restored: boolean }>(
      apiPath(EXTERNAL_DATA_ROUTES.sourceItemRestore, { sourceItemId }),
      { method: "POST", body: JSON.stringify({ presentationIds }) },
    ),
  purgePreview: (sourceItemId: string) =>
    jsonRequest<SourcePurgePreview>(
      apiPath(EXTERNAL_DATA_ROUTES.sourceItemPurgePreview, { sourceItemId }),
    ),
  purge: (sourceItemId: string) =>
    jsonRequest<SourcePurgePreview>(apiPath(EXTERNAL_DATA_ROUTES.sourceItemPurge, { sourceItemId }), {
      method: "DELETE",
    }),
  origins: (sourceItemId: string) =>
    routeRequest(EXTERNAL_DATA_ROUTES.sourceItemOrigins, { params: { sourceItemId } }),
  relinkOrigin: (
    sourceItemId: string,
    request: Pick<
      SourceOriginBindingRecord,
      "kind" | "hostId" | "locatorRef" | "displayHint" | "filesystemIdentity" | "fingerprint"
    >,
  ) =>
    routeRequest(EXTERNAL_DATA_ROUTES.createSourceItemOrigin, {
      params: { sourceItemId },
      body: request,
    }),
  search: (query: string, connectionId?: string) =>
    routeRequest(EXTERNAL_DATA_ROUTES.searchSources, {
      body: { query, connectionId, limit: 100 },
    }),
  /**
   * Response kept as the original inline shape (not `SearchNotionResponse`):
   * the shared type also carries an optional `nextCursor` this call site
   * never read.
   */
  discoverNotion: (connectionId: string, query: string) =>
    jsonRequest<{ items: DiscoveredSourceItem[]; hasMore: boolean }>(
      apiPath(EXTERNAL_DATA_ROUTES.searchNotion, undefined),
      { method: "POST", body: JSON.stringify({ connectionId, query, pageSize: 100 }) },
    ),
  discoverLinear: (connectionId: string, query: string) =>
    jsonRequest<{ items: DiscoveredSourceItem[]; hasMore: boolean }>(
      apiPath(EXTERNAL_DATA_ROUTES.searchLinear, undefined),
      { method: "POST", body: JSON.stringify({ connectionId, query, pageSize: 100 }) },
    ),
  listBetterStackUptime: (request: ListBetterStackUptimeRequest) =>
    routeRequest(EXTERNAL_DATA_ROUTES.listBetterStackUptime, { body: request }),
  captureFile: (request: CaptureManagedFileRequest) =>
    capture(EXTERNAL_DATA_ROUTES.captureFile, request),
  captureDirectory: (request: CaptureDirectoryRequest) =>
    capture(EXTERNAL_DATA_ROUTES.captureDirectory, request),
  captureNotion: (request: CaptureNotionPageRequest) =>
    capture(EXTERNAL_DATA_ROUTES.captureNotion, request),
  captureLinear: (request: CaptureLinearIssueRequest) =>
    capture(EXTERNAL_DATA_ROUTES.captureLinear, request),
  capturePostgres: (request: CapturePostgresQueryRequest) =>
    capture(EXTERNAL_DATA_ROUTES.capturePostgres, request),
  capturePostHog: (request: CapturePostHogQueryRequest) =>
    capture(EXTERNAL_DATA_ROUTES.capturePostHog, request),
  captureBetterStack: (request: CaptureBetterStackQueryRequest) =>
    capture(EXTERNAL_DATA_ROUTES.captureBetterStack, request),
  captureBetterStackUptime: (request: CaptureBetterStackUptimeRequest) =>
    capture(EXTERNAL_DATA_ROUTES.captureBetterStackUptime, request),
  place: (sourceItemId: string, canvasId: string, position?: { x: number; y: number }) =>
    routeRequest(EXTERNAL_DATA_ROUTES.placeSource, {
      params: { sourceItemId },
      body: { canvasId, position },
    }),
  audit: () => routeRequest(EXTERNAL_DATA_ROUTES.listExternalDataAudit, { query: { limit: 50 } }),
  /** Response is `ExternalDataStats` above — a `packages/control`-only type, not shared. */
  stats: () => jsonRequest<ExternalDataStats>(apiPath(EXTERNAL_DATA_ROUTES.externalDataStats, undefined)),
  writeGrantRequests: () =>
    routeRequest(EXTERNAL_DATA_ROUTES.listProviderWriteGrantRequests, {}),
  requestWriteGrant: (request: RequestProviderWriteGrantRequest) =>
    routeRequest(EXTERNAL_DATA_ROUTES.createProviderWriteGrantRequest, { body: request }),
  writeGrants: () => routeRequest(EXTERNAL_DATA_ROUTES.listProviderWriteGrants, {}),
  revokeWriteGrant: (id: string) =>
    routeRequest(EXTERNAL_DATA_ROUTES.revokeProviderWriteGrant, { params: { grantId: id } }),
  // GET /api/canvases belongs to another batch's route table — left as a
  // plain literal per this batch's scope.
  canvases: () =>
    jsonRequest<Array<{ id: string; title: string; createdAt: string; updatedAt: string }>>(
      "/api/canvases",
    ),
};

function capture<R extends ApiRoute<void, void, unknown, CaptureSourceResponse>>(
  route: R,
  request: RequestOf<R>,
) {
  return routeRequest(route, { body: request });
}
