import { createHash, randomUUID } from "node:crypto";
import type {
  CaptureBetterStackQueryRequest,
  CaptureDirectoryRequest,
  CaptureLinearIssueRequest,
  CaptureManagedFileRequest,
  CaptureNotionPageRequest,
  CapturePostgresQueryRequest,
  CapturePostHogQueryRequest,
  CaptureSourceResponse,
  IntegrationRouteInventory,
  ProviderWriteGrantRequestRecord,
  RefreshSourceRequest,
  SearchLinearIssuesRequest,
  SearchLinearIssuesResponse,
  SearchNotionRequest,
  SearchNotionResponse,
  SourceItemRecord,
  SourceRevisionRecord,
} from "@agent-canvas/shared";
import type { createContextCapabilityGrants } from "./capability-grants";
import type { createIntegrationCatalog } from "./catalog";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};
type Database = { prepare(sql: string): Statement };

type AgentSourceBase = {
  integrationInstanceId: string;
  capabilityProfileId: string;
};

export type AgentNotionDiscoveryRequest = AgentSourceBase &
  Omit<SearchNotionRequest, "connectionId">;
export type AgentLinearDiscoveryRequest = AgentSourceBase &
  Omit<SearchLinearIssuesRequest, "connectionId">;
export type AgentPostgresCaptureRequest = AgentSourceBase &
  Omit<CapturePostgresQueryRequest, "connectionId" | "canvasId" | "position">;
export type AgentNotionCaptureRequest = AgentSourceBase &
  Omit<CaptureNotionPageRequest, "connectionId" | "canvasId" | "position">;
export type AgentLinearCaptureRequest = AgentSourceBase &
  Omit<CaptureLinearIssueRequest, "connectionId" | "canvasId" | "position">;
export type AgentPostHogCaptureRequest = AgentSourceBase &
  Omit<CapturePostHogQueryRequest, "connectionId" | "canvasId" | "position">;
export type AgentBetterStackLogsCaptureRequest = AgentSourceBase &
  Omit<CaptureBetterStackQueryRequest, "connectionId" | "canvasId" | "position">;
export type AgentLocalFileCaptureRequest = AgentSourceBase &
  Omit<CaptureManagedFileRequest, "connectionId" | "canvasId" | "position">;
export type AgentLocalDirectoryCaptureRequest = AgentSourceBase &
  Omit<CaptureDirectoryRequest, "connectionId" | "canvasId" | "position">;
export type AgentSourceRefreshRequest = Omit<RefreshSourceRequest, "canvasId" | "position"> & {
  sourceItemId: string;
  capabilityProfileId: string;
};
export type AgentProviderWriteGrantRequest = AgentSourceBase & {
  capability: string;
  resourceScope: string;
  idempotencyKey: string;
  ttlSeconds?: number;
};

export type AgentSourceAuthorizedRoute = {
  instanceId: string;
  definitionId: string;
  hostId: string;
  setupPlanId: string;
  routeId: string;
  routeKind: "native" | "managed_cli";
  routeInventory?: IntegrationRouteInventory;
  bindingId: string;
};

export type AgentSourceOrchestration = ReturnType<typeof createAgentSourceOrchestration>;

export function createAgentSourceOrchestration({
  db,
  catalog,
  grants,
  now,
  searchNotion,
  searchLinear,
  capturePostgres,
  captureNotion,
  captureLinear,
  capturePostHog,
  captureBetterStackLogs,
  captureLocalFile,
  captureLocalDirectory,
  getSourceItem,
  getSourceRevision,
  createProviderWriteGrantRequest,
}: {
  db: Database;
  catalog: ReturnType<typeof createIntegrationCatalog>;
  grants: ReturnType<typeof createContextCapabilityGrants>;
  now: () => string;
  searchNotion(
    request: SearchNotionRequest,
    route: AgentSourceAuthorizedRoute,
  ): Promise<SearchNotionResponse>;
  searchLinear(
    request: SearchLinearIssuesRequest,
    route: AgentSourceAuthorizedRoute,
  ): Promise<SearchLinearIssuesResponse>;
  capturePostgres(
    request: CapturePostgresQueryRequest,
    route: AgentSourceAuthorizedRoute,
  ): Promise<CaptureSourceResponse>;
  captureNotion(
    request: CaptureNotionPageRequest,
    route: AgentSourceAuthorizedRoute,
  ): Promise<CaptureSourceResponse>;
  captureLinear(
    request: CaptureLinearIssueRequest,
    route: AgentSourceAuthorizedRoute,
  ): Promise<CaptureSourceResponse>;
  capturePostHog(
    request: CapturePostHogQueryRequest,
    route: AgentSourceAuthorizedRoute,
  ): Promise<CaptureSourceResponse>;
  captureBetterStackLogs(
    request: CaptureBetterStackQueryRequest,
    route: AgentSourceAuthorizedRoute,
  ): Promise<CaptureSourceResponse>;
  captureLocalFile(
    request: CaptureManagedFileRequest,
    route: AgentSourceAuthorizedRoute,
  ): Promise<CaptureSourceResponse>;
  captureLocalDirectory(
    request: CaptureDirectoryRequest,
    route: AgentSourceAuthorizedRoute,
  ): Promise<CaptureSourceResponse>;
  getSourceItem(id: string): SourceItemRecord | undefined;
  getSourceRevision(id: string): SourceRevisionRecord | undefined;
  createProviderWriteGrantRequest(
    request: {
      connectionId: string;
      capability: string;
      resourceScope: string;
      expiresAt: string;
    },
    provenance: {
      sessionId: string;
      contextCapabilityGrantId: string;
      setupPlanId: string;
      requestKeyDigest?: string;
    },
  ): ProviderWriteGrantRequestRecord;
}) {
  function requestProviderWriteGrant(sessionId: string, request: AgentProviderWriteGrantRequest) {
    const idempotencyKey = request.idempotencyKey.trim();
    if (!idempotencyKey || idempotencyKey.length > 128) {
      throw new Error(
        "Provider write request idempotency key must be between 1 and 128 characters.",
      );
    }
    const ttlSeconds = request.ttlSeconds ?? 900;
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 86_400) {
      throw new Error("Provider write request TTL must be between 60 and 86400 seconds.");
    }
    const instance = catalog.getInstance(request.integrationInstanceId);
    if (!instance) throw new Error("Provider write request is unavailable.");
    let authorized:
      | {
          grant: { grantId: string; sessionId: string; setupPlanId: string };
          route: AgentSourceAuthorizedRoute;
        }
      | undefined;
    try {
      const grant = grants.authorizeSessionProfile(sessionId, request);
      const route = requireRoute(
        db,
        request.integrationInstanceId,
        request.capabilityProfileId,
        grant.setupPlanId,
        instance.definitionId,
        authorizationProfileFor(catalog, instance.definitionId, request.capabilityProfileId),
        now(),
      );
      authorized = { grant, route };
    } catch {
      recordDenied(
        db,
        sessionId,
        request.integrationInstanceId,
        "integration.agent.request-write",
        now(),
      );
      throw new Error("Provider write request is unavailable.");
    }
    const timestamp = now();
    return createProviderWriteGrantRequest(
      {
        connectionId: request.integrationInstanceId,
        capability: request.capability,
        resourceScope: request.resourceScope,
        expiresAt: new Date(Date.parse(timestamp) + ttlSeconds * 1_000).toISOString(),
      },
      {
        sessionId: authorized.grant.sessionId,
        contextCapabilityGrantId: authorized.grant.grantId,
        setupPlanId: authorized.route.setupPlanId,
        requestKeyDigest: createHash("sha256")
          .update(`${authorized.grant.sessionId}\0${idempotencyKey}`)
          .digest("hex"),
      },
    );
  }

  async function discoverNotion(
    sessionId: string,
    request: AgentNotionDiscoveryRequest,
  ): Promise<SearchNotionResponse> {
    return discover(sessionId, request, "notion", "integration.agent.discover.notion", (route) =>
      searchNotion(
        { ...withoutAuthority(request), connectionId: request.integrationInstanceId },
        route,
      ),
    );
  }

  async function discoverLinear(
    sessionId: string,
    request: AgentLinearDiscoveryRequest,
  ): Promise<SearchLinearIssuesResponse> {
    return discover(sessionId, request, "linear", "integration.agent.discover.linear", (route) =>
      searchLinear(
        { ...withoutAuthority(request), connectionId: request.integrationInstanceId },
        route,
      ),
    );
  }

  async function capturePostgresSource(sessionId: string, request: AgentPostgresCaptureRequest) {
    return capture(
      sessionId,
      request,
      "postgresql",
      "integration.agent.capture.postgresql",
      (route) =>
        capturePostgres(
          {
            ...withoutAuthority(request),
            connectionId: request.integrationInstanceId,
            sensitivity: confidentialFloor(request.sensitivity),
          },
          route,
        ),
    );
  }

  async function captureNotionSource(sessionId: string, request: AgentNotionCaptureRequest) {
    return capture(sessionId, request, "notion", "integration.agent.capture.notion", (route) =>
      captureNotion(
        {
          ...withoutAuthority(request),
          connectionId: request.integrationInstanceId,
          sensitivity: confidentialFloor(request.sensitivity),
        },
        route,
      ),
    );
  }

  async function captureLinearSource(sessionId: string, request: AgentLinearCaptureRequest) {
    return capture(sessionId, request, "linear", "integration.agent.capture.linear", (route) =>
      captureLinear(
        {
          ...withoutAuthority(request),
          connectionId: request.integrationInstanceId,
          sensitivity: confidentialFloor(request.sensitivity),
        },
        route,
      ),
    );
  }

  async function capturePostHogSource(sessionId: string, request: AgentPostHogCaptureRequest) {
    return capture(sessionId, request, "posthog", "integration.agent.capture.posthog", (route) =>
      capturePostHog(
        {
          ...withoutAuthority(request),
          connectionId: request.integrationInstanceId,
          sensitivity: confidentialFloor(request.sensitivity),
        },
        route,
      ),
    );
  }

  async function captureBetterStackLogsSource(
    sessionId: string,
    request: AgentBetterStackLogsCaptureRequest,
  ) {
    return capture(
      sessionId,
      request,
      "better-stack",
      "integration.agent.capture.better-stack-logs",
      (route) =>
        captureBetterStackLogs(
          {
            ...withoutAuthority(request),
            connectionId: request.integrationInstanceId,
            sensitivity: confidentialFloor(request.sensitivity),
          },
          route,
        ),
    );
  }

  async function captureLocalFileSource(sessionId: string, request: AgentLocalFileCaptureRequest) {
    return capture(
      sessionId,
      request,
      "local-files",
      "integration.agent.capture.local-file",
      (route) =>
        captureLocalFile(
          {
            ...withoutAuthority(request),
            connectionId: request.integrationInstanceId,
            sensitivity: confidentialFloor(request.sensitivity),
          },
          route,
        ),
    );
  }

  async function captureLocalDirectorySource(
    sessionId: string,
    request: AgentLocalDirectoryCaptureRequest,
  ) {
    return capture(
      sessionId,
      request,
      "local-files",
      "integration.agent.capture.local-directory",
      (route) =>
        captureLocalDirectory(
          {
            ...withoutAuthority(request),
            connectionId: request.integrationInstanceId,
            sensitivity: confidentialFloor(request.sensitivity),
          },
          route,
        ),
    );
  }

  async function refreshSource(sessionId: string, request: AgentSourceRefreshRequest) {
    const item = getSourceItem(request.sourceItemId);
    if (!item) throw new Error("Source refresh is unavailable.");
    const authority = {
      integrationInstanceId: item.connectionId,
      capabilityProfileId: request.capabilityProfileId,
    };
    const instance = catalog.getInstance(item.connectionId);
    if (!instance) throw new Error("Source refresh is unavailable.");
    try {
      authorizeRoute(
        sessionId,
        authority,
        instance.definitionId,
        "integration.agent.refresh",
        "capture",
      );
    } catch {
      throw new Error("Source refresh is unavailable.");
    }
    const revision = item.currentRevisionId ? getSourceRevision(item.currentRevisionId) : undefined;
    if (item.kind === "notion-page") {
      return captureNotionSource(sessionId, {
        ...authority,
        pageId: item.externalId,
        title: request.title ?? item.title,
        includeTranscript: request.includeTranscript,
        includeAttachments: request.includeAttachments,
        maxBytes: request.maxBytes,
        sensitivity: request.sensitivity,
      });
    }
    if (item.kind === "linear-issue") {
      return captureLinearSource(sessionId, {
        ...authority,
        issueId: item.externalId,
        title: request.title ?? item.title,
        sensitivity: request.sensitivity,
      });
    }
    if (item.kind === "file" || item.kind === "image") {
      return captureLocalFileSource(sessionId, {
        ...authority,
        path: item.externalId,
        mode: request.mode ?? captureMode(revision),
        sensitivity: request.sensitivity,
      });
    }
    if (item.kind === "directory") {
      return captureLocalDirectorySource(sessionId, {
        ...authority,
        path: item.externalId,
        mode: request.mode ?? captureMode(revision),
        ignore: request.ignore,
        fileCountLimit: request.fileCountLimit,
        byteLimit: request.byteLimit,
        sensitivity: request.sensitivity,
      });
    }
    if (!request.query?.trim()) {
      throw new Error("Refreshing query snapshots requires the original query.");
    }
    const query = {
      ...authority,
      title: request.title ?? item.title,
      query: request.query,
      rowLimit: request.rowLimit,
      byteLimit: request.byteLimit,
      timeoutMs: request.timeoutMs,
      sensitivity: request.sensitivity,
    };
    if (item.kind === "postgresql-query-snapshot") {
      return capturePostgresSource(sessionId, query);
    }
    if (item.kind === "posthog-query-snapshot") {
      return capturePostHogSource(sessionId, {
        ...query,
        insightId: request.insightId,
        timeRange: request.timeRange,
        filters: request.filters,
        breakdowns: request.breakdowns,
        timezone: request.timezone,
        sampling: request.sampling,
      });
    }
    if (item.kind === "better-stack-query-snapshot") {
      if (!request.timeRange) {
        throw new Error("Refreshing Better Stack snapshots requires an explicit time range.");
      }
      return captureBetterStackLogsSource(sessionId, {
        ...query,
        timeRange: request.timeRange,
        sourceId: request.sourceId,
        copyMode: request.copyMode,
        timezone: request.timezone,
      });
    }
    throw new Error(`Refresh is not supported for source kind ${item.kind}.`);
  }

  async function discover<T>(
    sessionId: string,
    request: AgentSourceBase,
    definitionId: string,
    action: string,
    work: (route: AgentSourceAuthorizedRoute) => Promise<T>,
  ) {
    const { grant, route } = authorizeRoute(sessionId, request, definitionId, action, "discover");
    try {
      const result = await work(route);
      record(db, route, grant, action, "succeeded", now());
      return result;
    } catch (error) {
      record(db, route, grant, action, "failed", now());
      throw error;
    }
  }

  async function capture<T extends CaptureSourceResponse>(
    sessionId: string,
    request: AgentSourceBase,
    definitionId: string,
    action: string,
    work: (route: AgentSourceAuthorizedRoute) => Promise<T>,
  ) {
    const { grant, route } = authorizeRoute(sessionId, request, definitionId, action, "capture");
    try {
      const result = await work(route);
      record(db, route, grant, action, "succeeded", now(), result);
      return result;
    } catch (error) {
      record(db, route, grant, action, "failed", now());
      throw error;
    }
  }

  function authorizeRoute(
    sessionId: string,
    request: AgentSourceBase,
    definitionId: string,
    action: string,
    operation: "discover" | "capture",
  ) {
    try {
      const grant = grants.authorizeSession(sessionId, {
        integrationInstanceId: request.integrationInstanceId,
        capabilityProfileId: request.capabilityProfileId,
        operation,
      });
      const route = requireRoute(
        db,
        request.integrationInstanceId,
        request.capabilityProfileId,
        grant.setupPlanId,
        definitionId,
        authorizationProfileFor(catalog, definitionId, request.capabilityProfileId),
        now(),
      );
      return { grant, route };
    } catch (error) {
      recordDenied(db, sessionId, request.integrationInstanceId, action, now());
      throw error;
    }
  }

  return {
    discoverNotion,
    discoverLinear,
    capturePostgres: capturePostgresSource,
    captureNotion: captureNotionSource,
    captureLinear: captureLinearSource,
    capturePostHog: capturePostHogSource,
    captureBetterStackLogs: captureBetterStackLogsSource,
    captureLocalFile: captureLocalFileSource,
    captureLocalDirectory: captureLocalDirectorySource,
    refreshSource,
    requestProviderWriteGrant,
  };
}

function captureMode(revision: SourceRevisionRecord | undefined) {
  return revision?.metadata.captureMode === "reference_only"
    ? ("reference_only" as const)
    : ("managed_copy" as const);
}

function requireRoute(
  db: Database,
  instanceId: string,
  capabilityProfileId: string,
  setupPlanId: string,
  definitionId: string,
  authorizationProfileId: string,
  timestamp: string,
): AgentSourceAuthorizedRoute {
  const row = db
    .prepare(
      `SELECT i.id AS instance_id, i.definition_id, i.host_id, i.non_secret_config_json,
              p.id AS setup_plan_id, p.route_id, p.route_kind, p.route_inventory_json,
              p.capability_profile_ids_json, p.non_secret_config_json AS plan_config_json,
              b.id AS binding_id, b.authorization_profile_id, b.expires_at,
              b.subject_json AS binding_subject_json,
              c.kind AS connection_kind, c.connector_host_id,
              c.non_secret_config_json AS connection_config_json,
              c.credential_binding_ref, c.sync_policy_json, c.status AS connection_status
       FROM integration_instances i
       JOIN integration_setup_plans p ON p.id = ?
       JOIN data_connections c ON c.id = i.id
       JOIN integration_setup_plan_binding_uses binding_use
         ON binding_use.setup_plan_id = p.id
           AND binding_use.authorization_profile_id = ?
       JOIN integration_authorization_bindings b
         ON b.id = binding_use.binding_id
           AND b.authorization_profile_id = binding_use.authorization_profile_id
       WHERE i.id = ? AND i.status = 'configured'
         AND p.definition_id = i.definition_id
         AND p.definition_version = i.definition_version
         AND p.host_id = i.host_id
         AND p.non_secret_config_json = i.non_secret_config_json
         AND p.route_kind IN ('native', 'managed_cli')
         AND b.integration_instance_id = i.id AND b.host_id = i.host_id
         AND b.state = 'active'
         AND (b.expires_at IS NULL OR b.expires_at > ?)
       LIMIT 1`,
    )
    .get(setupPlanId, authorizationProfileId, instanceId, timestamp) as
    | Record<string, unknown>
    | undefined;
  if (!row || row.definition_id !== definitionId) {
    throw new Error("The native or managed-CLI integration authorization is unavailable.");
  }
  const capabilityProfileIds = JSON.parse(String(row.capability_profile_ids_json)) as string[];
  if (!capabilityProfileIds.includes(capabilityProfileId)) {
    throw new Error("The setup plan does not authorize this capability profile.");
  }
  if (authorizationProfileId !== row.authorization_profile_id) {
    throw new Error("The capability profile does not authorize this route-bound credential.");
  }
  if (row.connector_host_id !== row.host_id || row.connection_status !== "active") {
    throw new Error("The route-bound capture connection is unavailable.");
  }
  const syncPolicy = JSON.parse(String(row.sync_policy_json)) as Record<string, unknown>;
  if (syncPolicy._integrationInstanceId !== instanceId) {
    throw new Error("The capture connection is not owned by this integration instance.");
  }
  assertConnectionMatchesPlan(row);
  const routeInventory = optionalRouteInventory(row.route_inventory_json);
  if (row.route_kind === "managed_cli" && !routeInventory) {
    throw new Error("The managed-CLI setup inventory is unavailable.");
  }
  return {
    instanceId,
    definitionId,
    hostId: String(row.host_id),
    setupPlanId,
    routeId: String(row.route_id),
    routeKind: String(row.route_kind) as AgentSourceAuthorizedRoute["routeKind"],
    routeInventory,
    bindingId: String(row.binding_id),
  };
}

function assertConnectionMatchesPlan(row: Record<string, unknown>) {
  const instance = JSON.parse(String(row.non_secret_config_json)) as Record<string, unknown>;
  const connection = JSON.parse(String(row.connection_config_json)) as Record<string, unknown>;
  const definitionId = String(row.definition_id);
  const routeKind = String(row.route_kind);
  if (definitionId === "postgresql") {
    if (
      row.connection_kind !== "postgresql" ||
      connection.host !== instance.host ||
      Number(connection.port) !== Number(instance.port ?? 5432) ||
      connection.database !== instance.database ||
      connection.tls !== (String(instance.sslMode ?? "require") !== "disable")
    ) {
      throw new Error("The PostgreSQL connection drifted from its approved setup plan.");
    }
    return;
  }
  if (definitionId === "local-files") {
    const subject = JSON.parse(String(row.binding_subject_json)) as Record<string, unknown>;
    if (
      routeKind !== "native" ||
      row.connection_kind !== "local-files" ||
      connection.approvedRootInput !== instance.rootPath ||
      typeof subject.rootPath !== "string" ||
      connection.root !== subject.rootPath
    ) {
      throw new Error("The local-files connection drifted from its approved setup plan.");
    }
    return;
  }
  if (routeKind !== "native") {
    throw new Error("This provider does not implement a managed-CLI capture route.");
  }
  if (
    (definitionId === "notion" &&
      (row.connection_kind !== "notion" || connection.apiBaseUrl !== instance.apiBaseUrl)) ||
    (definitionId === "linear" &&
      (row.connection_kind !== "linear" ||
        connection.endpoint !== "https://api.linear.app/graphql")) ||
    (definitionId === "posthog" &&
      (row.connection_kind !== "posthog" ||
        connection.baseUrl !== instance.baseUrl ||
        connection.projectId !== instance.projectId)) ||
    (definitionId === "better-stack" &&
      (row.connection_kind !== "better-stack" ||
        connection.endpoint !== instance.logsEndpoint ||
        connection.accessMode === "uptime"))
  ) {
    throw new Error("The provider connection drifted from its approved setup plan.");
  }
}

function authorizationProfileFor(
  catalog: ReturnType<typeof createIntegrationCatalog>,
  definitionId: string,
  capabilityProfileId: string,
) {
  const definition = catalog.getDefinition(definitionId);
  const capability = definition?.capabilityProfiles.find(
    (candidate) => candidate.id === capabilityProfileId,
  );
  if (!capability || capability.authorizationProfileIds.length !== 1) {
    throw new Error("The integration capability is not supported by agent sources.");
  }
  return capability.authorizationProfileIds[0];
}

function optionalRouteInventory(encoded: unknown): IntegrationRouteInventory | undefined {
  if (encoded === undefined || encoded === null) return undefined;
  try {
    const value = JSON.parse(String(encoded)) as Record<string, unknown>;
    if (
      typeof value.command !== "string" ||
      typeof value.executablePath !== "string" ||
      !value.executablePath.startsWith("/") ||
      !/^[a-f0-9]{64}$/.test(String(value.sha256)) ||
      typeof value.version !== "string"
    ) {
      return undefined;
    }
    return value as IntegrationRouteInventory;
  } catch {
    return undefined;
  }
}

function withoutAuthority<T extends AgentSourceBase>(request: T): Omit<T, keyof AgentSourceBase> {
  const {
    integrationInstanceId: _instance,
    capabilityProfileId: _profile,
    ...providerRequest
  } = request;
  return providerRequest;
}

function confidentialFloor(
  value: "public" | "internal" | "confidential" | "restricted" | undefined,
) {
  if (value === "public" || value === "internal" || value === undefined) return "confidential";
  return value;
}

function record(
  db: Database,
  route: AgentSourceAuthorizedRoute,
  grant: { grantId: string; sessionId: string; setupPlanId: string },
  action: string,
  outcome: "succeeded" | "failed",
  timestamp: string,
  captured?: CaptureSourceResponse,
) {
  db.prepare(
    `INSERT INTO external_data_audit (
       id, action, actor_kind, actor_id, connection_id, source_item_id,
       source_revision_id, source_host_id, target_host_id, outcome,
       policy_decision, detail_json, created_at
     ) VALUES (?, ?, 'session', ?, ?, ?, ?, ?, ?, ?,
       'active session source grant, exact setup plan, and route-bound credential', ?, ?)`,
  ).run(
    randomUUID(),
    action,
    grant.sessionId,
    route.instanceId,
    captured?.item.id ?? null,
    captured?.revision.id ?? null,
    route.hostId,
    route.hostId,
    outcome,
    JSON.stringify({
      bindingId: route.bindingId,
      grantId: grant.grantId,
      setupPlanId: grant.setupPlanId,
      routeId: route.routeId,
      routeKind: route.routeKind,
      routeInventorySha256: route.routeInventory?.sha256,
    }),
    timestamp,
  );
}

function recordDenied(
  db: Database,
  sessionId: string,
  instanceId: string,
  action: string,
  timestamp: string,
) {
  db.prepare(
    `INSERT INTO external_data_audit (
       id, action, actor_kind, actor_id, connection_id, outcome,
       policy_decision, detail_json, created_at
     ) VALUES (?, ?, 'session', ?, ?, 'denied',
       'provider execution denied before credential resolution', '{}', ?)`,
  ).run(randomUUID(), action, sessionId, instanceId, timestamp);
}
