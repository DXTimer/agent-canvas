import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  CaptureBetterStackQueryRequest,
  CaptureBetterStackUptimeRequest,
  ExternalDataAuditOutcome,
  RefreshSourceRequest,
  TestConnectionResponse,
  SourceSensitivity,
} from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import { EXTERNAL_DATA_ROUTES } from "@agent-canvas/shared/api-routes";
import { httpError, readJson, readRouteJson, readValidatedJson, sendJson } from "../http";
import {
  deprovisionDataConnectionRequestSchema,
  prepareRemoteMaterializationRequestSchema,
  provisionDataConnectionRequestSchema,
} from "@agent-canvas/shared/schemas/external-data";
import type { createExternalDataActions } from "./actions";
import type { createContentStore } from "./content-store";
import type { createContextMaterializations } from "./materializations";
import type { createContextDistribution } from "./distribution";
import { peerReachableDaemonAddress } from "../hosts/address";
import type { createPostgresConnector } from "./postgresql";
import type { createNotionConnector } from "./notion";
import type { createTelemetryConnectors } from "./telemetry";
import type { createSourceSearch } from "./search";
import type { createExternalDataOperations } from "./operations";
import type { createConnectorHostDistribution } from "./connector-hosts";
import type { createLocalFileConnector } from "./files";
import type { createLinearConnector } from "./linear";
import type { createBetterStackUptimeConnector } from "./better-stack-uptime";
import type { createExternalDataAudit } from "./audit";
import type { createExternalDataRetention } from "./retention";
import type { createExternalDataStats } from "./stats";
import type { createDerivativeService } from "./derivatives/service";
import { handleResourceContentRoute } from "./derivatives/resource-content";
import { resourceServingHeaders } from "./derivatives/serving";
import type { ExternalDataDatabase } from "./database";
import type { createFileImportService } from "./file-import/service";
import { handleFileImportHttpRoute } from "./file-import/http-routes";
import type { createBlobGarbageCollector } from "./lifecycle/gc";
import { handleSourceLifecycleHttpRoute } from "./lifecycle/http-routes";
import type { createSourceOrigins } from "./lifecycle/origins";
import type { createSourceLifecycle } from "./lifecycle/sources";
import type { createSourceRevisionContentViews } from "./source-revision-content";
import type {
  createStoragePressureController,
  StoragePressureReliefRequest,
} from "./storage-pressure";
import type { createWorkspaceTransferService } from "../sessions/workspace-transfer";

type ExternalDataRouteActions = ReturnType<typeof createExternalDataActions>;
type ContentStore = ReturnType<typeof createContentStore>;
type Materializations = ReturnType<typeof createContextMaterializations>;
type Distribution = ReturnType<typeof createContextDistribution>;
type PostgresConnector = ReturnType<typeof createPostgresConnector>;
type NotionConnector = ReturnType<typeof createNotionConnector>;
type TelemetryConnectors = ReturnType<typeof createTelemetryConnectors>;
type SourceSearch = ReturnType<typeof createSourceSearch>;
type ExternalDataOperations = ReturnType<typeof createExternalDataOperations>;
type ConnectorHosts = ReturnType<typeof createConnectorHostDistribution>;
type LocalFiles = ReturnType<typeof createLocalFileConnector>;
type LinearConnector = ReturnType<typeof createLinearConnector>;
type BetterStackUptimeConnector = ReturnType<typeof createBetterStackUptimeConnector>;
type ExternalDataAudit = ReturnType<typeof createExternalDataAudit>;
type ExternalDataRetention = ReturnType<typeof createExternalDataRetention>;
type ExternalDataStats = ReturnType<typeof createExternalDataStats>;
type Derivatives = ReturnType<typeof createDerivativeService>;
type FileImports = ReturnType<typeof createFileImportService>;
type SourceLifecycle = ReturnType<typeof createSourceLifecycle>;
type SourceOrigins = ReturnType<typeof createSourceOrigins>;
type BlobGarbageCollector = ReturnType<typeof createBlobGarbageCollector>;
type SourceRevisionContentViews = ReturnType<typeof createSourceRevisionContentViews>;
type StoragePressure = ReturnType<typeof createStoragePressureController>;
type WorkspaceTransfers = ReturnType<typeof createWorkspaceTransferService>;
type TrustLookup = (
  hostId: string,
) => { publicKey: string; allowedSourceSensitivities?: SourceSensitivity[] } | undefined;

export async function handleExternalDataHttpRoute({
  request,
  response,
  url,
  actions,
  contentStore,
  materializations,
  distribution,
  postgres,
  notion,
  telemetry,
  sourceSearch,
  operations,
  connectorHosts,
  files,
  linear,
  betterStackUptime,
  audit,
  retention,
  stats,
  getTrustRecord,
  allowedOrigins,
  db,
  derivatives,
  fileImports,
  sourceLifecycle,
  sourceOrigins,
  blobGarbageCollector,
  sourceRevisionContent,
  storagePressure,
  workspaceTransfers,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: ExternalDataRouteActions;
  contentStore: ContentStore;
  materializations: Materializations;
  distribution: Distribution;
  postgres: PostgresConnector;
  notion: NotionConnector;
  telemetry: TelemetryConnectors;
  sourceSearch: SourceSearch;
  operations: ExternalDataOperations;
  connectorHosts: ConnectorHosts;
  files: LocalFiles;
  linear: LinearConnector;
  betterStackUptime: BetterStackUptimeConnector;
  audit: ExternalDataAudit;
  retention: ExternalDataRetention;
  stats: ExternalDataStats;
  getTrustRecord: TrustLookup;
  allowedOrigins: string[];
  db: ExternalDataDatabase;
  derivatives: Derivatives;
  fileImports: FileImports;
  sourceLifecycle: SourceLifecycle;
  sourceOrigins: SourceOrigins;
  blobGarbageCollector: BlobGarbageCollector;
  sourceRevisionContent: SourceRevisionContentViews;
  storagePressure: StoragePressure;
  workspaceTransfers: WorkspaceTransfers;
}) {
  const trackedCapture = async <T>(
    connectionId: string,
    kind: string,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    async function submit(): Promise<T> {
      return (
        await operations.execute({
          connectionId,
          kind,
          work: (signal) => work(signal),
          retry: () => submit(),
        })
      ).result;
    }
    return submit();
  };
  if (
    await handleFileImportHttpRoute({
      request,
      response,
      url,
      fileImports,
      allowedOrigins,
    })
  ) {
    return true;
  }
  if (
    await handleSourceLifecycleHttpRoute({
      request,
      response,
      url,
      lifecycle: sourceLifecycle,
      origins: sourceOrigins,
      garbageCollector: blobGarbageCollector,
      revisionContent: sourceRevisionContent,
      allowedOrigins,
    })
  ) {
    return true;
  }
  const method = request.method ?? "";

  if (matchApiRoute(EXTERNAL_DATA_ROUTES.listDataConnections, method, url.pathname)) {
    sendJson(response, actions.listConnections());
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.listExternalDataAudit, method, url.pathname)) {
    const outcome = url.searchParams.get("outcome") ?? undefined;
    if (outcome && !["succeeded", "failed", "denied", "cancelled"].includes(outcome)) {
      throw httpError(400, "Invalid external-data audit outcome.");
    }
    sendJson(
      response,
      audit.list({
        connectionId: url.searchParams.get("connectionId") ?? undefined,
        action: url.searchParams.get("action") ?? undefined,
        outcome: outcome as ExternalDataAuditOutcome | undefined,
        correlationId: url.searchParams.get("correlationId") ?? undefined,
        limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
      }),
    );
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.externalDataStats, method, url.pathname)) {
    sendJson(response, stats.snapshot());
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.externalDataStoragePressure, method, url.pathname)) {
    sendJson(response, storagePressure.status());
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.relieveStoragePressure, method, url.pathname)) {
    sendJson(
      response,
      await storagePressure.relieve(await readJson<StoragePressureReliefRequest>(request)),
    );
    return true;
  }
  const derivationRequestMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.requestSourceDerivation,
    method,
    url.pathname,
  );
  if (derivationRequestMatch) {
    const origin = singleHeader(request.headers.origin);
    if (origin && !allowedOrigins.includes(origin)) {
      throw httpError(403, "Source derivation origin is not allowed.");
    }
    const body = await readRouteJson(EXTERNAL_DATA_ROUTES.requestSourceDerivation, request);
    if (
      typeof body.processor !== "string" ||
      typeof body.processorVersion !== "string" ||
      !["durable", "cache"].includes(body.durability) ||
      (body.configuration !== undefined &&
        (!body.configuration ||
          typeof body.configuration !== "object" ||
          Array.isArray(body.configuration))) ||
      (body.correlationId !== undefined &&
        (typeof body.correlationId !== "string" ||
          !body.correlationId.trim() ||
          body.correlationId.length > 300))
    ) {
      throw httpError(400, "Invalid source derivation request.");
    }
    const result = await derivatives.request({
      sourceRevisionId: decodeURIComponent(derivationRequestMatch.sourceRevisionId),
      processor: body.processor,
      processorVersion: body.processorVersion,
      configuration: body.configuration,
      durability: body.durability,
      correlationId: body.correlationId,
    });
    sendJson(response, result, result.outcome === "created" ? 201 : 200);
    return true;
  }
  const derivationMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.getSourceDerivation,
    method,
    url.pathname,
  );
  if (derivationMatch) {
    const derivation = derivatives.get(decodeURIComponent(derivationMatch.sourceDerivationId));
    if (!derivation) throw httpError(404, "Unknown source derivation.");
    sendJson(response, {
      derivation,
      resources: derivatives.listOutputs(derivation.id),
    });
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.runExternalDataRetention, method, url.pathname)) {
    const body = await readRouteJson(EXTERNAL_DATA_ROUTES.runExternalDataRetention, request).catch(
      (): { dryRun?: boolean } => ({}),
    );
    sendJson(response, await retention.run({ dryRun: Boolean(body.dryRun) }));
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.createDataConnection, method, url.pathname)) {
    sendJson(
      response,
      actions.createConnection(
        await readRouteJson(EXTERNAL_DATA_ROUTES.createDataConnection, request),
      ),
      201,
    );
    return true;
  }
  const connectionCredentialMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.bindDataConnectionCredential,
    method,
    url.pathname,
  );
  if (connectionCredentialMatch) {
    throw httpError(
      410,
      "Direct credential binding is retired. Create an integration authorization request and fulfill it in the trusted control surface.",
    );
  }
  const connectionProvisionMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.provisionDataConnection,
    method,
    url.pathname,
  );
  if (connectionProvisionMatch) {
    const body = await readValidatedJson(request, provisionDataConnectionRequestSchema);
    if (body.connection.id !== decodeURIComponent(connectionProvisionMatch.connectionId)) {
      throw httpError(400, "Provisioned connection id does not match the route.");
    }
    const signedHostId = String(request.headers["x-agent-canvas-host-id"] ?? "");
    if (signedHostId && signedHostId !== body.canonicalHostId) {
      throw httpError(403, "Canonical connector host id does not match the signed caller.");
    }
    sendJson(response, actions.provisionConnection(body.connection, body.canonicalHostId));
    return true;
  }
  const connectionDeprovisionMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.deprovisionDataConnection,
    method,
    url.pathname,
  );
  if (connectionDeprovisionMatch) {
    const body = await readValidatedJson(request, deprovisionDataConnectionRequestSchema);
    const signedHostId = String(request.headers["x-agent-canvas-host-id"] ?? "");
    if (signedHostId && signedHostId !== body.canonicalHostId) {
      throw httpError(403, "Canonical connector host id does not match the signed caller.");
    }
    sendJson(
      response,
      actions.deprovisionConnection(
        decodeURIComponent(connectionDeprovisionMatch.connectionId),
        body.canonicalHostId,
      ),
    );
    return true;
  }
  const connectionTestMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.testDataConnection,
    method,
    url.pathname,
  );
  if (connectionTestMatch) {
    const id = decodeURIComponent(connectionTestMatch.connectionId);
    const connection = actions.getConnection(id);
    if (!connection) throw httpError(404, "Unknown data connection.");
    let result: TestConnectionResponse;
    try {
      result = await connectorHosts.testConnection(id, async () => {
        if (connection.kind === "local-files") {
          return actions.validateLocalFileConnection(id);
        }
        if (connection.kind === "postgresql") return postgres.validateConnection(id);
        if (connection.kind === "notion") return notion.validateConnection(id);
        if (connection.kind === "linear") return linear.validateConnection(id);
        if (connection.kind === "better-stack" && connection.config.accessMode === "uptime") {
          return betterStackUptime.validateConnection(id);
        }
        if (connection.kind === "posthog" || connection.kind === "better-stack") {
          return telemetry.validateConnection(id);
        }
        return { ok: false, detail: `${connection.kind} connector is not implemented.` };
      });
    } catch (error) {
      result = { ok: false, detail: safeConnectionTestError(error) };
    }
    actions.recordConnectionHealth(id, result);
    sendJson(response, result);
    return true;
  }
  const connectionMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.getDataConnection,
    method,
    url.pathname,
  );
  if (connectionMatch) {
    const connection = actions.getConnection(decodeURIComponent(connectionMatch.connectionId));
    if (!connection) throw httpError(404, "Unknown data connection.");
    sendJson(response, connection);
    return true;
  }
  const connectionUpdateMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.updateDataConnection,
    method,
    url.pathname,
  );
  if (connectionUpdateMatch) {
    sendJson(
      response,
      await connectorHosts.updateConnection(
        decodeURIComponent(connectionUpdateMatch.connectionId),
        await readRouteJson(EXTERNAL_DATA_ROUTES.updateDataConnection, request),
      ),
    );
    return true;
  }
  const connectionDeleteMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.deleteDataConnection,
    method,
    url.pathname,
  );
  if (connectionDeleteMatch) {
    sendJson(
      response,
      await connectorHosts.deleteConnection(decodeURIComponent(connectionDeleteMatch.connectionId)),
    );
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.listDataSources, method, url.pathname)) {
    const includeDeleted = url.searchParams.get("includeDeleted") === "true";
    const items = actions.listSourceItems(url.searchParams.get("connectionId") ?? undefined);
    sendJson(response, includeDeleted ? items : items.filter((item) => item.state !== "deleted"));
    return true;
  }
  const sourceRevisionsMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.sourceRevisions,
    method,
    url.pathname,
  );
  if (sourceRevisionsMatch) {
    sendJson(
      response,
      actions.listSourceRevisions(decodeURIComponent(sourceRevisionsMatch.sourceItemId)),
    );
    return true;
  }
  const stagingAckMatch = matchApiRoute(EXTERNAL_DATA_ROUTES.ackStagedSource, method, url.pathname);
  if (stagingAckMatch) {
    sendJson(
      response,
      actions.releaseStagedSource(decodeURIComponent(stagingAckMatch.sourceItemId)),
    );
    return true;
  }
  const sourceRefreshMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.refreshSource,
    method,
    url.pathname,
  );
  if (sourceRefreshMatch) {
    const item = actions.getSourceItem(decodeURIComponent(sourceRefreshMatch.sourceItemId));
    if (!item) throw httpError(404, "Unknown source item.");
    if (item.connectionId === "system:uploads") {
      throw httpError(
        409,
        "Managed uploads refresh through an approved origin or a targeted file import.",
      );
    }
    const body = await readRouteJson(EXTERNAL_DATA_ROUTES.refreshSource, request).catch(
      (): RefreshSourceRequest => ({}),
    );
    const result = await trackedCapture(item.connectionId, `refresh-${item.kind}`, (signal) => {
      const currentRevision = item.currentRevisionId
        ? actions.getSourceRevision(item.currentRevisionId)
        : undefined;
      if (item.kind === "notion-page") {
        const refresh = {
          connectionId: item.connectionId,
          pageId: item.externalId,
          title: body.title ?? item.title,
          includeTranscript: body.includeTranscript,
          includeAttachments: body.includeAttachments,
          maxBytes: body.maxBytes,
          canvasId: body.canvasId,
          position: body.position,
          sensitivity: body.sensitivity,
        };
        return connectorHosts.capture(
          "/api/data-sources/capture-notion",
          refresh,
          () => notion.capturePage(refresh, signal),
          signal,
        );
      }
      if (item.kind === "linear-issue") {
        const refresh = {
          connectionId: item.connectionId,
          issueId: item.externalId,
          title: body.title ?? item.title,
          canvasId: body.canvasId,
          position: body.position,
          sensitivity: body.sensitivity,
        };
        return connectorHosts.capture(
          "/api/data-sources/capture-linear",
          refresh,
          () => linear.captureIssue(refresh, signal),
          signal,
        );
      }
      if (item.kind === "file" || item.kind === "image") {
        const currentRevision = item.currentRevisionId
          ? actions.getSourceRevision(item.currentRevisionId)
          : undefined;
        const refresh = {
          connectionId: item.connectionId,
          path: item.externalId,
          mode:
            body.mode ??
            (currentRevision?.metadata.captureMode === "reference_only"
              ? ("reference_only" as const)
              : ("managed_copy" as const)),
          canvasId: body.canvasId,
          position: body.position,
          sensitivity: body.sensitivity,
        };
        return connectorHosts.capture(
          "/api/data-sources/capture-file",
          refresh,
          () => files.captureFile(refresh, signal),
          signal,
        );
      }
      if (item.kind === "directory") {
        const currentRevision = item.currentRevisionId
          ? actions.getSourceRevision(item.currentRevisionId)
          : undefined;
        const refresh = {
          connectionId: item.connectionId,
          path: item.externalId,
          mode:
            body.mode ??
            (currentRevision?.metadata.captureMode === "reference_only"
              ? ("reference_only" as const)
              : ("managed_copy" as const)),
          ignore: body.ignore,
          fileCountLimit: body.fileCountLimit,
          byteLimit: body.byteLimit,
          canvasId: body.canvasId,
          position: body.position,
          sensitivity: body.sensitivity,
        };
        return connectorHosts.capture(
          "/api/data-sources/capture-directory",
          refresh,
          () => files.captureDirectory(refresh, signal),
          signal,
        );
      }
      if (
        item.kind === "better-stack-uptime-monitors-snapshot" ||
        item.kind === "better-stack-uptime-incidents-snapshot"
      ) {
        const resource = item.kind.includes("monitors") ? "monitors" : "incidents";
        const priorFilters =
          currentRevision?.metadata.filters &&
          typeof currentRevision.metadata.filters === "object" &&
          !Array.isArray(currentRevision.metadata.filters)
            ? (currentRevision.metadata.filters as Record<string, unknown>)
            : {};
        const refresh: CaptureBetterStackUptimeRequest = {
          connectionId: item.connectionId,
          resource,
          title: body.title ?? item.title,
          page: body.page ?? Number(currentRevision?.metadata.page ?? 1),
          from: body.from ?? optionalString(priorFilters.from),
          to: body.to ?? optionalString(priorFilters.to),
          resolved: body.resolved ?? optionalBoolean(priorFilters.resolved),
          acknowledged: body.acknowledged ?? optionalBoolean(priorFilters.acknowledged),
          monitorId: body.monitorId ?? optionalString(priorFilters.monitorId),
          canvasId: body.canvasId,
          position: body.position,
          sensitivity: body.sensitivity,
        };
        return connectorHosts.capture(
          "/api/data-sources/capture-better-stack-uptime",
          refresh,
          () => betterStackUptime.capture(refresh, signal),
          signal,
        );
      }
      if (!body.query?.trim()) {
        throw httpError(400, "Refreshing query snapshots requires the original query.");
      }
      const request = {
        connectionId: item.connectionId,
        title: body.title ?? item.title,
        query: body.query,
        rowLimit: body.rowLimit,
        byteLimit: body.byteLimit,
        timeoutMs: body.timeoutMs,
        insightId: body.insightId,
        timeRange: body.timeRange,
        filters: body.filters,
        breakdowns: body.breakdowns,
        timezone: body.timezone,
        sampling: body.sampling,
        canvasId: body.canvasId,
        position: body.position,
        sensitivity: body.sensitivity,
      };
      if (item.kind === "postgresql-query-snapshot") {
        return connectorHosts.capture(
          "/api/data-sources/capture-postgres",
          request,
          () => postgres.captureQuery(request, signal),
          signal,
        );
      }
      if (item.kind === "posthog-query-snapshot") {
        return connectorHosts.capture(
          "/api/data-sources/capture-posthog",
          request,
          () => telemetry.capturePostHog(request, signal),
          signal,
        );
      }
      if (item.kind === "better-stack-query-snapshot") {
        if (!body.timeRange) {
          throw httpError(
            400,
            "Refreshing Better Stack snapshots requires an explicit time range.",
          );
        }
        const betterStackRequest: CaptureBetterStackQueryRequest = {
          ...request,
          timeRange: body.timeRange,
          sourceId: body.sourceId,
          copyMode: body.copyMode,
        };
        return connectorHosts.capture(
          "/api/data-sources/capture-better-stack",
          betterStackRequest,
          () => telemetry.captureBetterStack(betterStackRequest, signal),
          signal,
        );
      }
      throw httpError(400, `Refresh is not supported for source kind ${item.kind}.`);
    });
    sendJson(response, result, 201);
    return true;
  }
  const sourcePlaceMatch = matchApiRoute(EXTERNAL_DATA_ROUTES.placeSource, method, url.pathname);
  if (sourcePlaceMatch) {
    sendJson(
      response,
      actions.placeSourceOnCanvas(
        decodeURIComponent(sourcePlaceMatch.sourceItemId),
        await readRouteJson(EXTERNAL_DATA_ROUTES.placeSource, request),
      ),
      201,
    );
    return true;
  }
  const sourceMatch = matchApiRoute(EXTERNAL_DATA_ROUTES.getSource, method, url.pathname);
  if (sourceMatch) {
    const item = actions.getSourceItem(decodeURIComponent(sourceMatch.sourceItemId));
    if (!item) throw httpError(404, "Unknown source item.");
    sendJson(response, item);
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.searchSources, method, url.pathname)) {
    sendJson(
      response,
      sourceSearch.search(await readRouteJson(EXTERNAL_DATA_ROUTES.searchSources, request)),
    );
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.rebuildSourceSearch, method, url.pathname)) {
    sendJson(response, await sourceSearch.rebuild());
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.listIngestionJobs, method, url.pathname)) {
    sendJson(response, operations.listJobs(url.searchParams.get("connectionId") ?? undefined));
    return true;
  }
  const jobMatch = matchApiRoute(EXTERNAL_DATA_ROUTES.getIngestionJob, method, url.pathname);
  if (jobMatch) {
    const job = operations.getJob(decodeURIComponent(jobMatch.jobId));
    if (!job) throw httpError(404, "Unknown ingestion job.");
    sendJson(response, job);
    return true;
  }
  const cancelJobMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.cancelIngestionJob,
    method,
    url.pathname,
  );
  if (cancelJobMatch) {
    sendJson(response, operations.cancelJob(decodeURIComponent(cancelJobMatch.jobId)));
    return true;
  }
  const retryJobMatch = matchApiRoute(EXTERNAL_DATA_ROUTES.retryIngestionJob, method, url.pathname);
  if (retryJobMatch) {
    sendJson(response, await operations.retryJob(decodeURIComponent(retryJobMatch.jobId)), 201);
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.listProviderWriteGrants, method, url.pathname)) {
    sendJson(response, operations.listWriteGrants());
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.createProviderWriteGrant, method, url.pathname)) {
    throw httpError(
      403,
      "Direct provider write-grant issuance is disabled; create a human-authorization request.",
    );
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.listProviderWriteGrantRequests, method, url.pathname)) {
    sendJson(response, operations.listWriteGrantRequests());
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.createProviderWriteGrantRequest, method, url.pathname)) {
    sendJson(
      response,
      operations.requestWriteGrant(
        await readRouteJson(EXTERNAL_DATA_ROUTES.createProviderWriteGrantRequest, request),
      ),
      201,
    );
    return true;
  }
  const revokeGrantMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.revokeProviderWriteGrant,
    method,
    url.pathname,
  );
  if (revokeGrantMatch) {
    sendJson(response, operations.revokeWriteGrant(decodeURIComponent(revokeGrantMatch.grantId)));
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.captureFile, method, url.pathname)) {
    const body = await readRouteJson(EXTERNAL_DATA_ROUTES.captureFile, request);
    sendJson(
      response,
      await trackedCapture(body.connectionId, "capture-file", (signal) =>
        connectorHosts.capture(
          "/api/data-sources/capture-file",
          body,
          () => files.captureFile(body, signal),
          signal,
        ),
      ),
      201,
    );
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.captureDirectory, method, url.pathname)) {
    const body = await readRouteJson(EXTERNAL_DATA_ROUTES.captureDirectory, request);
    sendJson(
      response,
      await trackedCapture(body.connectionId, "capture-directory", (signal) =>
        connectorHosts.capture(
          "/api/data-sources/capture-directory",
          body,
          () => files.captureDirectory(body, signal),
          signal,
        ),
      ),
      201,
    );
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.capturePostgres, method, url.pathname)) {
    const body = await readRouteJson(EXTERNAL_DATA_ROUTES.capturePostgres, request);
    sendJson(
      response,
      await trackedCapture(body.connectionId, "capture-postgres", (signal) =>
        connectorHosts.capture(
          "/api/data-sources/capture-postgres",
          body,
          () => postgres.captureQuery(body, signal),
          signal,
        ),
      ),
      201,
    );
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.searchNotion, method, url.pathname)) {
    const body = await readRouteJson(EXTERNAL_DATA_ROUTES.searchNotion, request);
    sendJson(
      response,
      await connectorHosts.discover("/api/data-sources/search-notion", body, () =>
        notion.search(body),
      ),
    );
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.searchLinear, method, url.pathname)) {
    const body = await readRouteJson(EXTERNAL_DATA_ROUTES.searchLinear, request);
    sendJson(
      response,
      await connectorHosts.discover("/api/data-sources/search-linear", body, () =>
        linear.search(body),
      ),
    );
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.listBetterStackUptime, method, url.pathname)) {
    const body = await readRouteJson(EXTERNAL_DATA_ROUTES.listBetterStackUptime, request);
    sendJson(
      response,
      await connectorHosts.discover("/api/data-sources/list-better-stack-uptime", body, () =>
        betterStackUptime.list(body),
      ),
    );
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.captureNotion, method, url.pathname)) {
    const body = await readRouteJson(EXTERNAL_DATA_ROUTES.captureNotion, request);
    sendJson(
      response,
      await trackedCapture(body.connectionId, "capture-notion", (signal) =>
        connectorHosts.capture(
          "/api/data-sources/capture-notion",
          body,
          () => notion.capturePage(body, signal),
          signal,
        ),
      ),
      201,
    );
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.captureLinear, method, url.pathname)) {
    const body = await readRouteJson(EXTERNAL_DATA_ROUTES.captureLinear, request);
    sendJson(
      response,
      await trackedCapture(body.connectionId, "capture-linear", (signal) =>
        connectorHosts.capture(
          "/api/data-sources/capture-linear",
          body,
          () => linear.captureIssue(body, signal),
          signal,
        ),
      ),
      201,
    );
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.capturePostHog, method, url.pathname)) {
    const body = await readRouteJson(EXTERNAL_DATA_ROUTES.capturePostHog, request);
    sendJson(
      response,
      await trackedCapture(body.connectionId, "capture-posthog", (signal) =>
        connectorHosts.capture(
          "/api/data-sources/capture-posthog",
          body,
          () => telemetry.capturePostHog(body, signal),
          signal,
        ),
      ),
      201,
    );
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.captureBetterStack, method, url.pathname)) {
    const body = await readRouteJson(EXTERNAL_DATA_ROUTES.captureBetterStack, request);
    sendJson(
      response,
      await trackedCapture(body.connectionId, "capture-better-stack", (signal) =>
        connectorHosts.capture(
          "/api/data-sources/capture-better-stack",
          body,
          () => telemetry.captureBetterStack(body, signal),
          signal,
        ),
      ),
      201,
    );
    return true;
  }
  if (matchApiRoute(EXTERNAL_DATA_ROUTES.captureBetterStackUptime, method, url.pathname)) {
    const body = await readRouteJson(EXTERNAL_DATA_ROUTES.captureBetterStackUptime, request);
    sendJson(
      response,
      await trackedCapture(body.connectionId, "capture-better-stack-uptime", (signal) =>
        connectorHosts.capture(
          "/api/data-sources/capture-better-stack-uptime",
          body,
          () => betterStackUptime.capture(body, signal),
          signal,
        ),
      ),
      201,
    );
    return true;
  }

  const resourcesGetMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.listContextPackageResources,
    method,
    url.pathname,
  );
  if (resourcesGetMatch) {
    sendJson(
      response,
      materializations.listResources(decodeURIComponent(resourcesGetMatch.contextPackageId)),
    );
    return true;
  }
  const resourcesPostMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.addContextPackageResources,
    method,
    url.pathname,
  );
  if (resourcesPostMatch) {
    sendJson(
      response,
      actions.addContextPackageResources(
        decodeURIComponent(resourcesPostMatch.contextPackageId),
        await readRouteJson(EXTERNAL_DATA_ROUTES.addContextPackageResources, request),
      ),
      201,
    );
    return true;
  }

  const preflightMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.contextPackagePreflight,
    method,
    url.pathname,
  );
  if (preflightMatch) {
    sendJson(
      response,
      await materializations.preflight(
        decodeURIComponent(preflightMatch.contextPackageId),
        url.searchParams.get("hostId") ?? undefined,
      ),
    );
    return true;
  }

  const materializeMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.materializeContextPackage,
    method,
    url.pathname,
  );
  if (materializeMatch) {
    const body = await readRouteJson(EXTERNAL_DATA_ROUTES.materializeContextPackage, request).catch(
      () => ({}),
    );
    sendJson(
      response,
      await distribution.materialize(decodeURIComponent(materializeMatch.contextPackageId), body),
      201,
    );
    return true;
  }

  const prepareRemoteMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.prepareRemoteMaterialization,
    method,
    url.pathname,
  );
  if (prepareRemoteMatch) {
    const body = await readValidatedJson(request, prepareRemoteMaterializationRequestSchema);
    const signedHostId = String(request.headers["x-agent-canvas-host-id"] ?? "");
    if (!signedHostId) {
      throw httpError(401, "Remote materialization requires a signed source host.");
    }
    const sourceBaseUrl = peerReachableDaemonAddress(body.sourceBaseUrl, request);
    distribution.assertSourceHost(signedHostId, sourceBaseUrl);
    sendJson(
      response,
      await distribution.prepareRemote(decodeURIComponent(prepareRemoteMatch.contextPackageId), {
        ...body,
        sourceBaseUrl,
      }),
      201,
    );
    return true;
  }

  const materializationGetMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.getMaterialization,
    method,
    url.pathname,
  );
  if (materializationGetMatch) {
    const record = materializations.get(
      decodeURIComponent(materializationGetMatch.materializationId),
    );
    if (!record) throw httpError(404, "Unknown materialization.");
    sendJson(response, record);
    return true;
  }
  const materializationDeleteMatch = matchApiRoute(
    EXTERNAL_DATA_ROUTES.releaseMaterialization,
    method,
    url.pathname,
  );
  if (materializationDeleteMatch) {
    sendJson(
      response,
      await materializations.release(
        decodeURIComponent(materializationDeleteMatch.materializationId),
      ),
    );
    return true;
  }

  // `matchApiRoute`'s `:sha256` segment matches any non-empty, non-slash
  // string; the pre-migration regex additionally required exactly 64 lower-
  // case hex characters. Reproduce that constraint explicitly so a
  // malformed id still falls through to `handleResourceContentRoute` below
  // instead of being treated as a (nonexistent) blob.
  const blobPutParams = matchApiRoute(EXTERNAL_DATA_ROUTES.uploadContentBlob, method, url.pathname);
  // HEAD isn't a member of the shared `HttpMethod` union, so the GET route is
  // matched with the method normalized to "GET" and the real method is
  // gated below — exactly like the old `(GET || HEAD) && blobMatch` check.
  const blobReadParams = matchApiRoute(
    EXTERNAL_DATA_ROUTES.readContentBlob,
    method === "HEAD" ? "GET" : method,
    url.pathname,
  );
  const blobMatchCandidate = blobPutParams?.sha256 ?? blobReadParams?.sha256;
  const blobMatch =
    blobMatchCandidate && /^[a-f0-9]{64}$/.test(blobMatchCandidate)
      ? blobMatchCandidate
      : undefined;
  if (method === "PUT" && blobMatch) {
    const declaredSize = Number(request.headers["content-length"] ?? "");
    if (!Number.isInteger(declaredSize) || declaredSize < 0 || declaredSize > 512 * 1024 * 1024) {
      throw httpError(400, "A valid content length of at most 512 MiB is required.");
    }
    const blob = await contentStore.putStream({
      stream: request,
      mediaType: String(request.headers["content-type"] ?? "application/octet-stream"),
      expectedSha256: blobMatch,
      expectedSizeBytes: declaredSize,
    });
    audit.record({
      action: "blob.upload",
      sourceHostId: String(request.headers["x-agent-canvas-host-id"] ?? "local-user"),
      bytes: declaredSize,
      outcome: "succeeded",
      policyDecision: "SHA-256 and declared size verified before install",
      detail: { blobSha256: blob.sha256 },
    });
    sendJson(response, blob, 201);
    return true;
  }
  if ((method === "GET" || method === "HEAD") && blobMatch) {
    const origin = singleHeader(request.headers.origin);
    const signedHostId = singleHeader(request.headers["x-agent-canvas-host-id"]);
    const workspaceRelocationId = url.searchParams.get("workspaceRelocationId");
    assertContentBlobReadAuthorized({
      origin,
      signedHostId,
      allowedOrigins,
      allowedSourceSensitivities: signedHostId
        ? (getTrustRecord(signedHostId)?.allowedSourceSensitivities ?? ["public", "internal"])
        : [],
      blobSensitivities: signedHostId
        ? workspaceRelocationId
          ? ["internal"]
          : actions.listBlobSensitivities(blobMatch)
        : [],
    });
    if (signedHostId) {
      const contextPackageId = url.searchParams.get("contextPackageId");
      const correlationId = url.searchParams.get("correlationId");
      const connectionId = url.searchParams.get("connectionId");
      const sourceItemId = url.searchParams.get("sourceItemId");
      if (workspaceRelocationId) {
        if (!correlationId || contextPackageId || connectionId || sourceItemId) {
          throw httpError(403, "Workspace blob transfer authorization is incomplete.");
        }
        try {
          workspaceTransfers.assertBlobTransferAuthorized({
            targetHostId: signedHostId,
            operationId: workspaceRelocationId,
            correlationId,
            blobSha256: blobMatch,
          });
        } catch {
          throw httpError(403, "Workspace blob transfer authorization is invalid or expired.");
        }
      } else if (contextPackageId || correlationId) {
        if (!contextPackageId || !correlationId) {
          throw httpError(403, "Blob transfer authorization is incomplete.");
        }
        try {
          distribution.assertBlobTransferAuthorized({
            targetHostId: signedHostId,
            contextPackageId,
            correlationId,
            blobSha256: blobMatch,
          });
        } catch {
          throw httpError(403, "Blob transfer authorization is invalid or expired.");
        }
      } else if (connectionId || sourceItemId) {
        if (
          !connectionId ||
          !sourceItemId ||
          !connectorBlobReadAuthorized({
            db,
            targetHostId: signedHostId,
            connectionId,
            sourceItemId,
            blobSha256: blobMatch,
          })
        ) {
          throw httpError(403, "Connector blob transfer authorization is invalid.");
        }
      } else {
        throw httpError(403, "Signed blob reads require an exact transfer authorization.");
      }
    }
    const blob = contentStore.get(blobMatch);
    if (!blob || !(await contentStore.has(blob.sha256))) throw httpError(404, "Unknown blob.");
    contentStore.touch(blob.sha256);
    const range =
      request.method === "GET" ? parseByteRange(request.headers.range, blob.sizeBytes) : undefined;
    response.writeHead(range ? 206 : 200, {
      ...resourceServingHeaders({
        fileName: `${blob.sha256}.bin`,
        declaredMediaType: "application/octet-stream",
        detectedMediaType: "application/octet-stream",
      }),
      "content-length": String(range ? range.end - range.start + 1 : blob.sizeBytes),
      ...(range ? { "content-range": `bytes ${range.start}-${range.end}/${blob.sizeBytes}` } : {}),
      "accept-ranges": "bytes",
      etag: `"sha256:${blob.sha256}"`,
      "cache-control": "private, immutable",
      ...(origin ? { "access-control-allow-origin": origin, vary: "Origin" } : {}),
    });
    const deliveredBytes =
      request.method === "HEAD" ? 0 : range ? range.end - range.start + 1 : blob.sizeBytes;
    const auditDelivery = (outcome: "succeeded" | "failed", detail = {}) =>
      audit.record({
        action: request.method === "HEAD" ? "blob.stat" : "blob.download",
        targetHostId: String(request.headers["x-agent-canvas-host-id"] ?? "local-user"),
        bytes: deliveredBytes,
        outcome,
        detail: { blobSha256: blob.sha256, ranged: Boolean(range), ...detail },
      });
    if (request.method === "HEAD") {
      response.end();
      auditDelivery("succeeded");
    } else {
      try {
        await pipeline(createReadStream(contentStore.blobPath(blob.sha256), range), response);
        auditDelivery("succeeded");
      } catch (error) {
        auditDelivery("failed", {
          error: error instanceof Error ? error.name : "unknown",
        });
        throw error;
      }
    }
    return true;
  }

  if (
    await handleResourceContentRoute({
      request,
      response,
      url,
      db,
      contentStore,
      authorize: (sha256) => {
        const origin = singleHeader(request.headers.origin);
        const referer = singleHeader(request.headers.referer);
        const fetchSite = singleHeader(request.headers["sec-fetch-site"]);
        const signedHostId = singleHeader(request.headers["x-agent-canvas-host-id"]);
        assertContentBlobReadAuthorized({
          origin,
          referer,
          fetchSite,
          signedHostId,
          allowedOrigins,
          allowedSourceSensitivities: signedHostId
            ? (getTrustRecord(signedHostId)?.allowedSourceSensitivities ?? ["public", "internal"])
            : [],
          blobSensitivities: signedHostId ? actions.listBlobSensitivities(sha256) : [],
        });
      },
      recordAudit: audit.record,
      allowedOrigins,
    })
  ) {
    return true;
  }

  return false;
}

function singleHeader(value: string | string[] | undefined) {
  return typeof value === "string" ? value : "";
}

export function assertContentBlobReadAuthorized({
  origin,
  referer,
  fetchSite,
  signedHostId,
  allowedOrigins,
  allowedSourceSensitivities,
  blobSensitivities,
}: {
  origin: string;
  referer?: string;
  fetchSite?: string;
  signedHostId: string;
  allowedOrigins: string[];
  allowedSourceSensitivities: SourceSensitivity[];
  blobSensitivities: SourceSensitivity[];
}) {
  const approvedOrigin = allowedOrigins.includes(origin);
  const approvedBrowserNavigation =
    !origin &&
    ["same-origin", "same-site"].includes(fetchSite ?? "") &&
    approvedRefererOrigin(referer, allowedOrigins);
  if (
    (!signedHostId && !approvedOrigin && !approvedBrowserNavigation) ||
    (origin && !approvedOrigin)
  ) {
    throw httpError(403, "Content blobs require an approved browser origin.");
  }
  if (!signedHostId) return;
  const allowed = new Set(allowedSourceSensitivities);
  if (!blobSensitivities.length || blobSensitivities.some((value) => !allowed.has(value))) {
    throw httpError(403, "The signed host is not authorized for this content blob.");
  }
}

function approvedRefererOrigin(referer: string | undefined, allowedOrigins: string[]) {
  if (!referer) return false;
  try {
    return allowedOrigins.includes(new URL(referer).origin);
  } catch {
    return false;
  }
}

function connectorBlobReadAuthorized({
  db,
  targetHostId,
  connectionId,
  sourceItemId,
  blobSha256,
}: {
  db: ExternalDataDatabase;
  targetHostId: string;
  connectionId: string;
  sourceItemId: string;
  blobSha256: string;
}) {
  return Boolean(
    db
      .prepare(
        `SELECT 1
         FROM data_connections connection
         JOIN source_items item ON item.connection_id = connection.id
         JOIN source_revisions revision ON revision.source_item_id = item.id
         JOIN source_revision_resources resource ON resource.source_revision_id = revision.id
         WHERE connection.id = ?
           AND item.id = ?
           AND resource.blob_sha256 = ?
           AND json_extract(connection.sync_policy_json, '$._canonicalHostId') = ?
         LIMIT 1`,
      )
      .get(connectionId, sourceItemId, blobSha256, targetHostId),
  );
}

function parseByteRange(value: string | undefined, size: number) {
  if (!value) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) throw httpError(416, "Unsupported byte range.");
  let start: number;
  let end: number;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isInteger(suffix) || suffix <= 0) throw httpError(416, "Invalid byte range.");
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
  }
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start > end ||
    start >= size
  ) {
    throw httpError(416, "Byte range is not satisfiable.");
  }
  return { start, end: Math.min(end, size - 1) };
}

function safeConnectionTestError(error: unknown) {
  const message = error instanceof Error ? error.message : "Connection test failed.";
  return message.replace(/https?:\/\/[^\s]+/g, "[url]").slice(0, 500);
}

function optionalString(value: unknown) {
  return typeof value === "string" ? value : undefined;
}

function optionalBoolean(value: unknown) {
  return typeof value === "boolean" ? value : undefined;
}
