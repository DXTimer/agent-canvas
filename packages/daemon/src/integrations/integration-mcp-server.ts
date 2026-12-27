import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type {
  CaptureBetterStackUptimeRequest,
  CapturePostgresQueryRequest,
  CaptureSourceResponse,
  DataConnectionRecord,
  IntegrationInstanceRecord,
} from "@agent-canvas/shared";
import {
  assertReadOnlyQuery,
  runPostgresQuery,
  type PostgresQueryRunner,
} from "../external-data/postgresql";
import type { ManagedCredentialBroker } from "./managed-credential-broker";
import {
  createBetterStackUptimeTransport,
  normalizeBetterStackUptimeInput,
  type BetterStackUptimeTransport,
} from "../external-data/better-stack-uptime";

type Statement = {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

type McpDatabase = {
  prepare(sql: string): Statement;
};

type ActiveRoute = {
  instance: IntegrationInstanceRecord;
  bindingId: string;
  secretRef: string;
  hostId: string;
};

export const INTEGRATION_MCP_TOOL_NAMES = {
  postgresql: ["query_postgresql", "capture_postgresql_query"],
  "better-stack": ["list_better_stack_uptime", "capture_better_stack_uptime"],
} as const;

export function integrationMcpToolNames(definitionId: string): readonly string[] {
  const names = INTEGRATION_MCP_TOOL_NAMES[definitionId as keyof typeof INTEGRATION_MCP_TOOL_NAMES];
  if (!names) throw new Error(`Integration ${definitionId} does not expose an MCP tool contract.`);
  return names;
}

export function createIntegrationMcpServer({
  db,
  instanceId,
  broker,
  runPostgres = runPostgresQuery,
  uptimeTransport = createBetterStackUptimeTransport(),
  capturePostgres,
  captureBetterStackUptime,
  now = () => new Date().toISOString(),
  authorizeTool,
}: {
  db: McpDatabase;
  instanceId: string;
  broker: ManagedCredentialBroker;
  runPostgres?: PostgresQueryRunner;
  uptimeTransport?: BetterStackUptimeTransport;
  capturePostgres: (request: CapturePostgresQueryRequest) => Promise<CaptureSourceResponse>;
  captureBetterStackUptime: (
    request: CaptureBetterStackUptimeRequest,
  ) => Promise<CaptureSourceResponse>;
  now?: () => string;
  authorizeTool: (input: {
    integrationInstanceId: string;
    capabilityProfileId: string;
    operation: "read" | "capture";
  }) => { grantId: string; sessionId: string; setupPlanId: string };
}) {
  const server = new McpServer({ name: `agent-canvas-${instanceId}`, version: "1.0.0" });
  const definitionId = integrationDefinitionId(db, instanceId);
  if (definitionId === "postgresql") {
    const [queryToolName, captureToolName] = integrationMcpToolNames(definitionId);
    server.registerTool(
      queryToolName,
      {
        title: "Query PostgreSQL",
        description: "Run one bounded read-only SELECT or WITH query through this integration.",
        inputSchema: z
          .object({
            query: z.string().min(1).max(100_000),
            rowLimit: z.number().int().min(1).max(1_000).default(100),
          })
          .strict(),
      },
      async ({ query, rowLimit }) => {
        const grant = authorizeTool({
          integrationInstanceId: instanceId,
          capabilityProfileId: "read-query",
          operation: "read",
        });
        const route = requireActiveRoute(
          db,
          instanceId,
          grant.setupPlanId,
          "database-readonly",
          "mcp-postgresql",
          now(),
        );
        if (route.instance.definitionId !== "postgresql") {
          throw new Error("This MCP route does not provide PostgreSQL queries.");
        }
        let boundedQuery: string;
        try {
          boundedQuery = assertReadOnlyQuery(query);
        } catch {
          recordCall(db, route, grant, query, 0, false, "denied", now());
          throw new Error("PostgreSQL MCP accepts only one bounded read-only query.");
        }
        const secret = await broker.read(route.secretRef);
        try {
          try {
            const result = await runPostgres(
              postgresConnection(
                route.instance,
                route.bindingId,
                requiredSecret(secret, "username"),
              ),
              requiredSecret(secret, "password"),
              boundedQuery,
              { rowLimit: rowLimit + 1, timeoutMs: 15_000 },
            );
            const encoded = boundedResult(result.rows, rowLimit, 1024 * 1024);
            recordCall(
              db,
              route,
              grant,
              boundedQuery,
              encoded.rowCount,
              encoded.truncated,
              "succeeded",
              now(),
            );
            return { content: [{ type: "text" as const, text: encoded.text }] };
          } catch {
            recordCall(db, route, grant, boundedQuery, 0, false, "failed", now());
            throw new Error("PostgreSQL MCP read failed.");
          }
        } finally {
          for (const key of Object.keys(secret)) secret[key] = "";
        }
      },
    );
    {
      server.registerTool(
        captureToolName,
        {
          title: "Capture or refresh a PostgreSQL query",
          description:
            "Run one bounded read-only query and retain an immutable source revision. Repeating the same query refreshes the same source item. Optionally provide refreshSourceItemId to require an exact existing target.",
          inputSchema: z
            .object({
              query: z.string().min(1).max(100_000),
              title: z.string().trim().min(1).max(256),
              rowLimit: z.number().int().min(1).max(1_000).default(100),
              byteLimit: z
                .number()
                .int()
                .min(1_024)
                .max(8 * 1024 * 1024)
                .default(1024 * 1024),
              timeoutMs: z.number().int().min(100).max(30_000).default(15_000),
              refreshSourceItemId: boundedOptionalId(),
              sensitivity: z.enum(["internal", "confidential", "restricted"]).default("internal"),
            })
            .strict(),
        },
        async ({ refreshSourceItemId, ...input }) => {
          const grant = authorizeTool({
            integrationInstanceId: instanceId,
            capabilityProfileId: "read-query",
            operation: "capture",
          });
          const route = requireActiveRoute(
            db,
            instanceId,
            grant.setupPlanId,
            "database-readonly",
            "mcp-postgresql",
            now(),
          );
          let query: string;
          try {
            requireCaptureConnection(db, route, "postgresql");
            query = assertReadOnlyQuery(input.query);
            assertRefreshTarget(
              db,
              refreshSourceItemId,
              instanceId,
              `query:${new Bun.CryptoHasher("sha256").update(query).digest("hex")}`,
              "postgresql-query-snapshot",
            );
          } catch (error) {
            recordCaptureCall(db, route, grant, undefined, "postgresql-query", "denied", now());
            throw new Error("PostgreSQL MCP capture request is outside the bounded policy.", {
              cause: error,
            });
          }
          try {
            const captured = await capturePostgres({
              connectionId: instanceId,
              query,
              title: input.title,
              rowLimit: input.rowLimit,
              byteLimit: input.byteLimit,
              timeoutMs: input.timeoutMs,
              sensitivity: input.sensitivity,
            });
            recordCaptureCall(db, route, grant, captured, "postgresql-query", "succeeded", now());
            return captureToolResult(captured);
          } catch (error) {
            recordCaptureCall(db, route, grant, undefined, "postgresql-query", "failed", now());
            throw new Error("PostgreSQL MCP capture failed.", { cause: error });
          }
        },
      );
    }
  } else if (definitionId === "better-stack") {
    const [listToolName, captureToolName] = integrationMcpToolNames(definitionId);
    server.registerTool(
      listToolName,
      {
        title: "List Better Stack Uptime resources",
        description:
          "List one bounded page of sanitized monitors or incidents for the configured team. Monitor request secrets and incident response payloads are never returned.",
        inputSchema: z
          .object({
            resource: z.enum(["monitors", "incidents"]),
            page: z.number().int().min(1).max(10_000).default(1),
            from: z
              .string()
              .regex(/^\d{4}-\d{2}-\d{2}$/)
              .optional(),
            to: z
              .string()
              .regex(/^\d{4}-\d{2}-\d{2}$/)
              .optional(),
            resolved: z.boolean().optional(),
            acknowledged: z.boolean().optional(),
            monitorId: z
              .string()
              .regex(/^[0-9]{1,64}$/)
              .optional(),
          })
          .strict(),
      },
      async (rawInput) => {
        const grant = authorizeTool({
          integrationInstanceId: instanceId,
          capabilityProfileId: "read-uptime",
          operation: "read",
        });
        const route = requireActiveRoute(
          db,
          instanceId,
          grant.setupPlanId,
          "team-uptime-token",
          "mcp-better-stack-uptime",
          now(),
        );
        if (route.instance.definitionId !== "better-stack") {
          throw new Error("This MCP route does not provide Better Stack Uptime access.");
        }
        const requestFingerprintInput = JSON.stringify(rawInput);
        let input: ReturnType<typeof normalizeBetterStackUptimeInput>;
        try {
          input = normalizeBetterStackUptimeInput(rawInput, false);
        } catch (error) {
          recordUptimeCall(db, route, grant, requestFingerprintInput, 0, false, "denied", now());
          throw new Error("Better Stack Uptime MCP request is outside the bounded policy.", {
            cause: error,
          });
        }
        const secret = await broker.read(route.secretRef);
        try {
          try {
            const result = await uptimeTransport.list(
              requiredSecret(secret, "token"),
              requiredConfigText(route.instance.config.teamName, "Better Stack team name"),
              input,
            );
            const encoded = boundedUptimeResult(result, 1024 * 1024);
            recordUptimeCall(
              db,
              route,
              grant,
              requestFingerprintInput,
              result.items.length,
              result.nextPage !== undefined,
              "succeeded",
              now(),
            );
            return { content: [{ type: "text" as const, text: encoded }] };
          } catch (error) {
            recordUptimeCall(db, route, grant, requestFingerprintInput, 0, false, "failed", now());
            throw new Error("Better Stack Uptime MCP read failed.", { cause: error });
          }
        } finally {
          for (const key of Object.keys(secret)) secret[key] = "";
        }
      },
    );
    {
      server.registerTool(
        captureToolName,
        {
          title: "Capture or refresh Better Stack Uptime context",
          description:
            "Capture one sanitized team-scoped page as an immutable source revision. Repeating the same resource, filters, and page refreshes the same source item.",
          inputSchema: z
            .object({
              resource: z.enum(["monitors", "incidents"]),
              title: z.string().trim().min(1).max(256).optional(),
              page: z.number().int().min(1).max(10_000).default(1),
              from: optionalDate(),
              to: optionalDate(),
              resolved: z.boolean().optional(),
              acknowledged: z.boolean().optional(),
              monitorId: z
                .string()
                .regex(/^[0-9]{1,64}$/)
                .optional(),
              sensitivity: z.enum(["confidential", "restricted"]).default("confidential"),
            })
            .strict(),
        },
        async (input) => {
          const grant = authorizeTool({
            integrationInstanceId: instanceId,
            capabilityProfileId: "read-uptime",
            operation: "capture",
          });
          const route = requireActiveRoute(
            db,
            instanceId,
            grant.setupPlanId,
            "team-uptime-token",
            "mcp-better-stack-uptime",
            now(),
          );
          try {
            requireCaptureConnection(db, route, "better-stack-uptime");
            normalizeBetterStackUptimeInput(input, true);
          } catch (error) {
            recordCaptureCall(db, route, grant, undefined, "better-stack-uptime", "denied", now());
            throw new Error("Better Stack Uptime MCP capture is outside the bounded policy.", {
              cause: error,
            });
          }
          try {
            const captured = await captureBetterStackUptime({
              connectionId: instanceId,
              ...input,
            });
            recordCaptureCall(
              db,
              route,
              grant,
              captured,
              "better-stack-uptime",
              "succeeded",
              now(),
            );
            return captureToolResult(captured);
          } catch (error) {
            recordCaptureCall(db, route, grant, undefined, "better-stack-uptime", "failed", now());
            throw new Error("Better Stack Uptime MCP capture failed.", { cause: error });
          }
        },
      );
    }
  } else {
    throw new Error("Integration MCP provider is not implemented.");
  }
  return server;
}

function requireActiveRoute(
  db: McpDatabase,
  instanceId: string,
  setupPlanId: string,
  authorizationProfileId: string,
  routeId: string,
  timestamp: string,
): ActiveRoute {
  const row = db
    .prepare(
      `SELECT i.*, b.id AS binding_id, b.secret_ref, b.host_id AS binding_host_id
       FROM integration_instances i
       JOIN integration_authorization_bindings b ON b.integration_instance_id = i.id
       JOIN integration_setup_plan_binding_uses binding_use ON binding_use.binding_id = b.id
         AND binding_use.authorization_profile_id = b.authorization_profile_id
       JOIN integration_setup_plans p ON p.id = binding_use.setup_plan_id
       WHERE i.id = ? AND i.status = 'configured' AND b.state = 'active'
         AND (b.expires_at IS NULL OR b.expires_at > ?)
         AND p.id = ?
         AND p.route_kind = 'mcp'
         AND b.authorization_profile_id = ?
         AND p.route_id = ?
         AND p.definition_id = i.definition_id
         AND p.definition_version = i.definition_version
         AND p.host_id = i.host_id
         AND p.non_secret_config_json = i.non_secret_config_json
       ORDER BY b.updated_at DESC LIMIT 1`,
    )
    .get(instanceId, timestamp, setupPlanId, authorizationProfileId, routeId) as
    | Record<string, unknown>
    | undefined;
  if (!row) throw new Error("Integration MCP authorization is not active.");
  if (String(row.host_id) !== String(row.binding_host_id)) {
    throw new Error("Integration MCP binding host does not match its instance.");
  }
  return {
    instance: {
      id: String(row.id),
      definitionId: String(row.definition_id),
      definitionVersion: Number(row.definition_version),
      label: String(row.label),
      hostId: String(row.host_id),
      config: JSON.parse(String(row.non_secret_config_json)),
      legacyResourceRefs: JSON.parse(String(row.legacy_resource_refs_json)),
      status: "configured",
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    },
    bindingId: String(row.binding_id),
    secretRef: String(row.secret_ref),
    hostId: String(row.host_id),
  };
}

function integrationDefinitionId(db: McpDatabase, instanceId: string) {
  const row = db
    .prepare("SELECT definition_id FROM integration_instances WHERE id = ?")
    .get(instanceId) as { definition_id?: unknown } | undefined;
  if (!row?.definition_id) throw new Error("Integration MCP instance is unavailable.");
  return String(row.definition_id);
}

function assertRefreshTarget(
  db: McpDatabase,
  sourceItemId: string | undefined,
  connectionId: string,
  externalId: string,
  kind: string,
) {
  if (!sourceItemId) return;
  const row = db
    .prepare(
      "SELECT connection_id, external_id, kind FROM source_items WHERE id = ? AND deleted_at IS NULL",
    )
    .get(sourceItemId) as Record<string, unknown> | undefined;
  if (
    !row ||
    row.connection_id !== connectionId ||
    row.external_id !== externalId ||
    row.kind !== kind
  ) {
    throw new Error("The requested refresh target does not match this integration and query.");
  }
}

function requireCaptureConnection(
  db: McpDatabase,
  route: ActiveRoute,
  kind: "postgresql" | "better-stack-uptime",
) {
  const row = db
    .prepare(
      `SELECT kind, connector_host_id, non_secret_config_json,
              credential_binding_ref, sync_policy_json, status
       FROM data_connections WHERE id = ?`,
    )
    .get(route.instance.id) as Record<string, unknown> | undefined;
  if (
    !row ||
    row.connector_host_id !== route.hostId ||
    row.credential_binding_ref !== `integration-binding:${route.bindingId}` ||
    row.status !== "active"
  ) {
    throw new Error("The route-bound capture connection is unavailable.");
  }
  const syncPolicy = JSON.parse(String(row.sync_policy_json)) as Record<string, unknown>;
  if (syncPolicy._integrationInstanceId !== route.instance.id) {
    throw new Error("The capture connection is not owned by this integration instance.");
  }
  const config = JSON.parse(String(row.non_secret_config_json)) as Record<string, unknown>;
  if (kind === "postgresql") {
    if (
      row.kind !== "postgresql" ||
      config.host !== route.instance.config.host ||
      Number(config.port) !== Number(route.instance.config.port ?? 5432) ||
      config.database !== route.instance.config.database ||
      config.tls !== (String(route.instance.config.sslMode ?? "require") !== "disable")
    ) {
      throw new Error("The PostgreSQL capture connection drifted from its approved setup plan.");
    }
    return;
  }
  if (
    row.kind !== "better-stack" ||
    config.accessMode !== "uptime" ||
    config.apiBaseUrl !== "https://uptime.betterstack.com" ||
    config.teamName !== route.instance.config.teamName
  ) {
    throw new Error("The Better Stack capture connection drifted from its approved setup plan.");
  }
}

function captureToolResult(captured: CaptureSourceResponse) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          sourceItemId: captured.item.id,
          sourceRevisionId: captured.revision.id,
          title: captured.item.title,
          contentHash: captured.revision.contentHash,
          capturedAt: captured.revision.capturedAt,
          objectId: captured.objectId,
        }),
      },
    ],
  };
}

function recordCaptureCall(
  db: McpDatabase,
  route: ActiveRoute,
  grant: { grantId: string; sessionId: string; setupPlanId: string },
  captured: CaptureSourceResponse | undefined,
  captureKind: string,
  outcome: "succeeded" | "failed" | "denied",
  timestamp: string,
) {
  db.prepare(
    `INSERT INTO external_data_audit (
       id, action, actor_kind, actor_id, connection_id, source_item_id,
       source_revision_id, source_host_id, target_host_id, outcome,
       policy_decision, detail_json, created_at
     ) VALUES (?, 'integration.mcp.capture', 'session', ?, ?, ?, ?, ?, ?, ?,
       'active session capture grant, exact setup plan, and host-local binding', ?, ?)`,
  ).run(
    crypto.randomUUID(),
    grant.sessionId,
    route.instance.id,
    captured?.item.id ?? null,
    captured?.revision.id ?? null,
    route.hostId,
    route.hostId,
    outcome,
    JSON.stringify({
      bindingId: route.bindingId,
      grantId: grant.grantId,
      setupPlanId: grant.setupPlanId,
      captureKind,
    }),
    timestamp,
  );
}

function boundedOptionalId() {
  return z.string().trim().min(1).max(256).optional();
}

function optionalDate() {
  return z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional();
}

function postgresConnection(
  instance: IntegrationInstanceRecord,
  bindingId: string,
  username: string,
): DataConnectionRecord {
  return {
    id: instance.id,
    kind: "postgresql",
    label: instance.label,
    connectorHostId: instance.hostId,
    config: {
      host: instance.config.host,
      port: instance.config.port ?? 5432,
      database: instance.config.database,
      username,
      tls: String(instance.config.sslMode ?? "require") !== "disable",
    },
    credentialBindingRef: `integration-binding:${bindingId}`,
    syncPolicy: {},
    status: "active",
    createdAt: instance.createdAt,
    updatedAt: instance.updatedAt,
  };
}

function boundedResult(rows: Record<string, unknown>[], rowLimit: number, byteLimit: number) {
  const selected = rows.slice(0, rowLimit);
  let truncated = rows.length > rowLimit;
  while (true) {
    const text = JSON.stringify({ rows: selected, rowCount: selected.length, truncated });
    if (Buffer.byteLength(text) <= byteLimit) {
      return { text, rowCount: selected.length, truncated };
    }
    if (selected.length === 0) throw new Error("MCP result metadata exceeds its byte limit.");
    selected.pop();
    truncated = true;
  }
}

function boundedUptimeResult(
  result: Awaited<ReturnType<BetterStackUptimeTransport["list"]>>,
  byteLimit: number,
) {
  const text = JSON.stringify({
    items: result.items,
    itemCount: result.items.length,
    page: result.page,
    nextPage: result.nextPage,
    hasMore: result.nextPage !== undefined,
  });
  if (Buffer.byteLength(text) > byteLimit) {
    throw new Error("Better Stack Uptime MCP result exceeds its byte limit.");
  }
  return text;
}

function requiredSecret(secret: Record<string, string>, key: string) {
  const value = secret[key];
  if (typeof value !== "string" || !value) throw new Error("Integration credential is incomplete.");
  return value;
}

function requiredConfigText(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim() || value.length > 200 || /[\0\r\n]/.test(value)) {
    throw new Error(`${label} is required.`);
  }
  return value.trim();
}

function recordCall(
  db: McpDatabase,
  route: ActiveRoute,
  grant: { grantId: string; sessionId: string; setupPlanId: string },
  query: string,
  rowCount: number,
  truncated: boolean,
  outcome: "succeeded" | "failed" | "denied",
  timestamp: string,
) {
  db.prepare(
    `INSERT INTO external_data_audit (
       id, action, actor_kind, actor_id, connection_id, source_item_id,
       source_revision_id, source_host_id, target_host_id, outcome,
       policy_decision, detail_json, created_at
     ) VALUES (?, 'integration.mcp.query', 'session', ?, ?, NULL, NULL, ?, ?,
       ?, 'active session grant and host-local binding', ?, ?)`,
  ).run(
    crypto.randomUUID(),
    grant.sessionId,
    route.instance.id,
    route.hostId,
    route.hostId,
    outcome,
    JSON.stringify({
      bindingId: route.bindingId,
      grantId: grant.grantId,
      queryFingerprint: new Bun.CryptoHasher("sha256").update(query).digest("hex"),
      rowCount,
      truncated,
    }),
    timestamp,
  );
}

function recordUptimeCall(
  db: McpDatabase,
  route: ActiveRoute,
  grant: { grantId: string; sessionId: string; setupPlanId: string },
  request: string,
  itemCount: number,
  hasMore: boolean,
  outcome: "succeeded" | "failed" | "denied",
  timestamp: string,
) {
  db.prepare(
    `INSERT INTO external_data_audit (
       id, action, actor_kind, actor_id, connection_id, source_item_id,
       source_revision_id, source_host_id, target_host_id, outcome,
       policy_decision, detail_json, created_at
     ) VALUES (?, 'integration.mcp.uptime.read', 'session', ?, ?, NULL, NULL, ?, ?,
       ?, 'active session grant, team filter, and host-local binding', ?, ?)`,
  ).run(
    crypto.randomUUID(),
    grant.sessionId,
    route.instance.id,
    route.hostId,
    route.hostId,
    outcome,
    JSON.stringify({
      bindingId: route.bindingId,
      grantId: grant.grantId,
      requestFingerprint: new Bun.CryptoHasher("sha256").update(request).digest("hex"),
      itemCount,
      hasMore,
    }),
    timestamp,
  );
}
