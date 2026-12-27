/**
 * Route table for the `external-data` subsystem (Issue #9 item 5(a) rollout,
 * batch "external-data"). Covers every endpoint
 * `daemon/src/external-data/http-routes.ts` dispatches directly (data
 * connections, data sources, capture/discover, ingestion jobs, provider
 * write grants, audit/stats/storage-pressure/retention, context-package
 * materialization, and content blobs), plus the `/api/source-items/*`
 * lifecycle endpoints `control/src/data/client-external-data.ts` calls —
 * those are matched by `daemon/src/external-data/lifecycle/http-routes.ts`,
 * a file this batch does not own, so this table exists for their client-side
 * path-building only.
 *
 * Several request/response types here are daemon-local or otherwise absent
 * from `@agent-canvas/shared` (e.g. the `/api/source-items/*` preview/
 * mutation responses, `ExternalDataStats` — which is itself a
 * `packages/control`-only type — the storage-pressure/retention payloads,
 * and a handful of internal RPC results). Those carry `unknown` per the
 * rollout's rule against inventing shared type names for types that were
 * never shared in the first place; the daemon handlers keep reading/writing
 * their precise local types directly (bypassing `readRouteJson`), and
 * `client-external-data.ts` keeps its original concrete generics on
 * `jsonRequest`, only routing the URL itself through `apiPath`.
 */

import { defineRoute } from "./api-routes";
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
  ContentBlobRecord,
  ContextPackagePreflightResponse,
  CreateDataConnectionRequest,
  DataConnectionRecord,
  DeleteDataConnectionResponse,
  DeprovisionDataConnectionRequest,
  ExternalDataAuditOutcome,
  ExternalDataAuditRecord,
  IngestionJobRecord,
  ListBetterStackUptimeRequest,
  ListBetterStackUptimeResponse,
  MaterializationRecord,
  MaterializeContextPackageRequest,
  AddContextPackageResourcesRequest,
  PlaceSourceOnCanvasRequest,
  PlaceSourceOnCanvasResponse,
  PrepareRemoteMaterializationRequest,
  ProviderWriteGrantRecord,
  ProviderWriteGrantRequestRecord,
  ProvisionDataConnectionRequest,
  RefreshSourceRequest,
  RequestProviderWriteGrantRequest,
  RequestSourceDerivationRequest,
  SearchCapturedSourcesRequest,
  SearchCapturedSourceResult,
  SearchLinearIssuesRequest,
  SearchLinearIssuesResponse,
  SearchNotionRequest,
  SearchNotionResponse,
  SourceItemRecord,
  SourceOriginBindingRecord,
  SourceRevisionRecord,
  UpdateDataConnectionRequest,
} from "./external-data";
import type { TestConnectionResponse } from "./index";

export const EXTERNAL_DATA_ROUTES = {
  // --- data connections ---------------------------------------------------
  listDataConnections: defineRoute<void, void, void, DataConnectionRecord[]>(
    "GET",
    "/api/data-connections",
  ),
  createDataConnection: defineRoute<void, void, CreateDataConnectionRequest, DataConnectionRecord>(
    "POST",
    "/api/data-connections",
  ),
  /** Retired: always throws 410. Kept in the table for path-matching parity only. */
  bindDataConnectionCredential: defineRoute<{ connectionId: string }, void, unknown, unknown>(
    "PUT",
    "/api/data-connections/:connectionId/credential",
  ),
  provisionDataConnection: defineRoute<
    { connectionId: string },
    void,
    ProvisionDataConnectionRequest,
    DataConnectionRecord
  >("PUT", "/api/data-connections/:connectionId/provision"),
  deprovisionDataConnection: defineRoute<
    { connectionId: string },
    void,
    DeprovisionDataConnectionRequest,
    DeleteDataConnectionResponse
  >("POST", "/api/data-connections/:connectionId/deprovision"),
  testDataConnection: defineRoute<{ connectionId: string }, void, void, TestConnectionResponse>(
    "POST",
    "/api/data-connections/:connectionId/test",
  ),
  getDataConnection: defineRoute<{ connectionId: string }, void, void, DataConnectionRecord>(
    "GET",
    "/api/data-connections/:connectionId",
  ),
  updateDataConnection: defineRoute<
    { connectionId: string },
    void,
    UpdateDataConnectionRequest,
    DataConnectionRecord
  >("PATCH", "/api/data-connections/:connectionId"),
  deleteDataConnection: defineRoute<
    { connectionId: string },
    void,
    void,
    DeleteDataConnectionResponse
  >("DELETE", "/api/data-connections/:connectionId"),

  // --- data sources ---------------------------------------------------------
  listDataSources: defineRoute<
    void,
    { connectionId?: string; includeDeleted?: boolean },
    void,
    SourceItemRecord[]
  >("GET", "/api/data-sources"),
  sourceRevisions: defineRoute<{ sourceItemId: string }, void, void, SourceRevisionRecord[]>(
    "GET",
    "/api/data-sources/:sourceItemId/revisions",
  ),
  ackStagedSource: defineRoute<{ sourceItemId: string }, void, void, unknown>(
    "POST",
    "/api/data-sources/staging/:sourceItemId/ack",
  ),
  refreshSource: defineRoute<
    { sourceItemId: string },
    void,
    RefreshSourceRequest,
    CaptureSourceResponse
  >("POST", "/api/data-sources/:sourceItemId/refresh"),
  placeSource: defineRoute<
    { sourceItemId: string },
    void,
    PlaceSourceOnCanvasRequest,
    PlaceSourceOnCanvasResponse
  >("POST", "/api/data-sources/:sourceItemId/place"),
  getSource: defineRoute<{ sourceItemId: string }, void, void, SourceItemRecord>(
    "GET",
    "/api/data-sources/:sourceItemId",
  ),
  searchSources: defineRoute<
    void,
    void,
    SearchCapturedSourcesRequest,
    SearchCapturedSourceResult[]
  >("POST", "/api/data-sources/search"),
  rebuildSourceSearch: defineRoute<void, void, void, unknown>(
    "POST",
    "/api/data-sources/search/rebuild",
  ),

  // --- capture / discover ----------------------------------------------------
  captureFile: defineRoute<void, void, CaptureManagedFileRequest, CaptureSourceResponse>(
    "POST",
    "/api/data-sources/capture-file",
  ),
  captureDirectory: defineRoute<void, void, CaptureDirectoryRequest, CaptureSourceResponse>(
    "POST",
    "/api/data-sources/capture-directory",
  ),
  capturePostgres: defineRoute<void, void, CapturePostgresQueryRequest, CaptureSourceResponse>(
    "POST",
    "/api/data-sources/capture-postgres",
  ),
  searchNotion: defineRoute<void, void, SearchNotionRequest, SearchNotionResponse>(
    "POST",
    "/api/data-sources/search-notion",
  ),
  searchLinear: defineRoute<void, void, SearchLinearIssuesRequest, SearchLinearIssuesResponse>(
    "POST",
    "/api/data-sources/search-linear",
  ),
  listBetterStackUptime: defineRoute<
    void,
    void,
    ListBetterStackUptimeRequest,
    ListBetterStackUptimeResponse
  >("POST", "/api/data-sources/list-better-stack-uptime"),
  captureNotion: defineRoute<void, void, CaptureNotionPageRequest, CaptureSourceResponse>(
    "POST",
    "/api/data-sources/capture-notion",
  ),
  captureLinear: defineRoute<void, void, CaptureLinearIssueRequest, CaptureSourceResponse>(
    "POST",
    "/api/data-sources/capture-linear",
  ),
  capturePostHog: defineRoute<void, void, CapturePostHogQueryRequest, CaptureSourceResponse>(
    "POST",
    "/api/data-sources/capture-posthog",
  ),
  captureBetterStack: defineRoute<
    void,
    void,
    CaptureBetterStackQueryRequest,
    CaptureSourceResponse
  >("POST", "/api/data-sources/capture-better-stack"),
  captureBetterStackUptime: defineRoute<
    void,
    void,
    CaptureBetterStackUptimeRequest,
    CaptureSourceResponse
  >("POST", "/api/data-sources/capture-better-stack-uptime"),

  // --- source items (lifecycle; handled by lifecycle/http-routes.ts, not this
  // batch's daemon file — table entries exist for client-side apiPath use) ----
  sourceItemDeletePreview: defineRoute<{ sourceItemId: string }, void, void, unknown>(
    "GET",
    "/api/source-items/:sourceItemId/delete-preview",
  ),
  sourceItemSoftDelete: defineRoute<{ sourceItemId: string }, void, void, unknown>(
    "POST",
    "/api/source-items/:sourceItemId/soft-delete",
  ),
  sourceItemRestorePreview: defineRoute<{ sourceItemId: string }, void, void, unknown>(
    "GET",
    "/api/source-items/:sourceItemId/restore-preview",
  ),
  sourceItemRestore: defineRoute<
    { sourceItemId: string },
    void,
    { presentationIds: string[] },
    unknown
  >("POST", "/api/source-items/:sourceItemId/restore"),
  sourceItemPurgePreview: defineRoute<{ sourceItemId: string }, void, void, unknown>(
    "GET",
    "/api/source-items/:sourceItemId/purge-preview",
  ),
  sourceItemPurge: defineRoute<{ sourceItemId: string }, void, void, unknown>(
    "DELETE",
    "/api/source-items/:sourceItemId/purge",
  ),
  sourceItemOrigins: defineRoute<{ sourceItemId: string }, void, void, SourceOriginBindingRecord[]>(
    "GET",
    "/api/source-items/:sourceItemId/origins",
  ),
  createSourceItemOrigin: defineRoute<
    { sourceItemId: string },
    void,
    Pick<
      SourceOriginBindingRecord,
      "kind" | "hostId" | "locatorRef" | "displayHint" | "filesystemIdentity" | "fingerprint"
    >,
    SourceOriginBindingRecord
  >("POST", "/api/source-items/:sourceItemId/origins"),

  // --- source revisions / derivations -----------------------------------------
  requestSourceDerivation: defineRoute<
    { sourceRevisionId: string },
    void,
    RequestSourceDerivationRequest,
    unknown
  >("POST", "/api/source-revisions/:sourceRevisionId/derivations"),
  getSourceDerivation: defineRoute<{ sourceDerivationId: string }, void, void, unknown>(
    "GET",
    "/api/source-derivations/:sourceDerivationId",
  ),

  // --- ingestion jobs ----------------------------------------------------------
  listIngestionJobs: defineRoute<void, { connectionId?: string }, void, IngestionJobRecord[]>(
    "GET",
    "/api/ingestion-jobs",
  ),
  getIngestionJob: defineRoute<{ jobId: string }, void, void, IngestionJobRecord>(
    "GET",
    "/api/ingestion-jobs/:jobId",
  ),
  cancelIngestionJob: defineRoute<{ jobId: string }, void, void, IngestionJobRecord>(
    "POST",
    "/api/ingestion-jobs/:jobId/cancel",
  ),
  retryIngestionJob: defineRoute<{ jobId: string }, void, void, unknown>(
    "POST",
    "/api/ingestion-jobs/:jobId/retry",
  ),

  // --- provider write grants -----------------------------------------------------
  listProviderWriteGrants: defineRoute<void, void, void, ProviderWriteGrantRecord[]>(
    "GET",
    "/api/provider-write-grants",
  ),
  /** Direct issuance is disabled: always throws 403. */
  createProviderWriteGrant: defineRoute<void, void, unknown, unknown>(
    "POST",
    "/api/provider-write-grants",
  ),
  listProviderWriteGrantRequests: defineRoute<void, void, void, ProviderWriteGrantRequestRecord[]>(
    "GET",
    "/api/provider-write-grant-requests",
  ),
  createProviderWriteGrantRequest: defineRoute<
    void,
    void,
    RequestProviderWriteGrantRequest,
    ProviderWriteGrantRequestRecord
  >("POST", "/api/provider-write-grant-requests"),
  revokeProviderWriteGrant: defineRoute<{ grantId: string }, void, void, ProviderWriteGrantRecord>(
    "POST",
    "/api/provider-write-grants/:grantId/revoke",
  ),

  // --- external-data top-level (audit / stats / storage-pressure / retention) ---
  listExternalDataAudit: defineRoute<
    void,
    {
      connectionId?: string;
      action?: string;
      outcome?: ExternalDataAuditOutcome;
      correlationId?: string;
      limit?: number;
    },
    void,
    ExternalDataAuditRecord[]
  >("GET", "/api/external-data/audit"),
  /** Response is `ExternalDataStats` — a `packages/control`-only type, not shared. */
  externalDataStats: defineRoute<void, void, void, unknown>("GET", "/api/external-data/stats"),
  externalDataStoragePressure: defineRoute<void, void, void, unknown>(
    "GET",
    "/api/external-data/storage-pressure",
  ),
  relieveStoragePressure: defineRoute<void, void, unknown, unknown>(
    "POST",
    "/api/external-data/storage-pressure/relieve",
  ),
  runExternalDataRetention: defineRoute<void, void, { dryRun?: boolean }, unknown>(
    "POST",
    "/api/external-data/retention",
  ),

  // --- context packages / materializations ----------------------------------------
  listContextPackageResources: defineRoute<{ contextPackageId: string }, void, void, unknown>(
    "GET",
    "/api/context-packages/:contextPackageId/resources",
  ),
  addContextPackageResources: defineRoute<
    { contextPackageId: string },
    void,
    AddContextPackageResourcesRequest,
    unknown
  >("POST", "/api/context-packages/:contextPackageId/resources"),
  contextPackagePreflight: defineRoute<
    { contextPackageId: string },
    { hostId?: string },
    void,
    ContextPackagePreflightResponse
  >("GET", "/api/context-packages/:contextPackageId/preflight"),
  materializeContextPackage: defineRoute<
    { contextPackageId: string },
    void,
    MaterializeContextPackageRequest,
    MaterializationRecord
  >("POST", "/api/context-packages/:contextPackageId/materialize"),
  prepareRemoteMaterialization: defineRoute<
    { contextPackageId: string },
    void,
    PrepareRemoteMaterializationRequest,
    MaterializationRecord
  >("POST", "/api/context-packages/:contextPackageId/prepare-remote"),
  getMaterialization: defineRoute<{ materializationId: string }, void, void, MaterializationRecord>(
    "GET",
    "/api/materializations/:materializationId",
  ),
  releaseMaterialization: defineRoute<{ materializationId: string }, void, void, unknown>(
    "DELETE",
    "/api/materializations/:materializationId",
  ),

  // --- content blobs ------------------------------------------------------------
  uploadContentBlob: defineRoute<{ sha256: string }, void, unknown, ContentBlobRecord>(
    "PUT",
    "/api/content/blobs/:sha256",
  ),
  /**
   * Also matches HEAD in the daemon handler: `HttpMethod` (in `api-routes.ts`,
   * not owned by this batch) has no "HEAD" member, so the handler matches
   * this route's path shape with the method normalized to "GET" and gates on
   * the real `request.method` being GET-or-HEAD itself, exactly as the old
   * `(request.method === "GET" || request.method === "HEAD") && blobMatch`
   * check did.
   */
  readContentBlob: defineRoute<{ sha256: string }, void, void, unknown>(
    "GET",
    "/api/content/blobs/:sha256",
  ),
} as const;
