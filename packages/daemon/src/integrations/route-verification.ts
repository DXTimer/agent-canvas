import type {
  DataConnectionRecord,
  IntegrationAuthorizationBindingRecord,
  IntegrationRouteInventory,
  IntegrationRouteVerificationResponse,
  IntegrationSetupPlanRecord,
  IntegrationInstanceRecord,
} from "@agent-canvas/shared";
import type { createIntegrationAuthorizations } from "./authorizations";
import type { createIntegrationCatalog } from "./catalog";
import type { createIntegrationFulfillment } from "./fulfillment";
import { verifyGitHubRepositoryCredential } from "./github-verification";
import { createLinearTransport, type LinearTransport } from "../external-data/linear";
import { createNotionTransport, type NotionTransport } from "../external-data/notion";
import {
  createBetterStackUptimeTransport,
  type BetterStackUptimeTransport,
} from "../external-data/better-stack-uptime";
import { runPostgresQuery, type PostgresQueryRunner } from "../external-data/postgresql";
import {
  runBetterStackQuery,
  runPostHogQuery,
  type BetterStackQueryRunner,
  type PostHogQueryRunner,
} from "../external-data/telemetry";
import {
  ManagedCliInventoryDriftError,
  runManagedPsqlHealth,
  type ManagedPsqlRunner,
} from "./managed-cli";

type BindingAccess = Pick<
  ReturnType<typeof createIntegrationFulfillment>,
  "listBindings" | "readBindingSecret" | "recordVerification"
>;

export const ROUTE_PUBLICATION_RETRY_REASON = "Verified route could not be published for use.";

export function createIntegrationRouteVerification({
  hostId,
  catalog,
  authorizations,
  fulfillment,
  now,
  runPostgres = runPostgresQuery,
  notionTransport = createNotionTransport(),
  linearTransport = createLinearTransport(),
  runPostHog = runPostHogQuery,
  runBetterStack = runBetterStackQuery,
  uptimeTransport = createBetterStackUptimeTransport(),
  publishDataConnection,
  runManagedPsql = runManagedPsqlHealth,
  publishMcpDefinition,
  recordManagedCliVersionDrift,
  verifyLocalFiles = async () => {
    throw new Error("Local-files route verification is unavailable.");
  },
  verifyGitHub = verifyGitHubRepositoryCredential,
}: {
  hostId: string;
  catalog: ReturnType<typeof createIntegrationCatalog>;
  authorizations: ReturnType<typeof createIntegrationAuthorizations>;
  fulfillment: BindingAccess;
  now: () => string;
  runPostgres?: PostgresQueryRunner;
  notionTransport?: Pick<NotionTransport, "search">;
  linearTransport?: Pick<LinearTransport, "viewer">;
  runPostHog?: PostHogQueryRunner;
  runBetterStack?: BetterStackQueryRunner;
  uptimeTransport?: BetterStackUptimeTransport;
  publishDataConnection?: (
    connection: DataConnectionRecord,
    integrationInstanceId: string,
    bindingId: string,
  ) => DataConnectionRecord;
  runManagedPsql?: ManagedPsqlRunner;
  publishMcpDefinition?: (
    instance: IntegrationInstanceRecord,
    plan: IntegrationSetupPlanRecord,
    inventory: IntegrationRouteInventory,
  ) => Promise<{ detail: string }>;
  recordManagedCliVersionDrift?: (setupPlanId: string) => void;
  verifyLocalFiles?: (rootPath: string) => Promise<string>;
  verifyGitHub?: typeof verifyGitHubRepositoryCredential;
}) {
  const verify = async (instanceId: string): Promise<IntegrationRouteVerificationResponse> => {
    const instance = catalog.getInstance(instanceId);
    if (!instance || instance.hostId !== hostId)
      throw new Error("Unknown local integration instance.");
    if (instance.status !== "configured") throw new Error("Integration instance is not enabled.");
    let bindings = fulfillment
      .listBindings(instance.id)
      .filter(
        (binding) =>
          binding.state === "pending_verification" ||
          binding.state === "active" ||
          (binding.state === "invalid" &&
            binding.reauthenticationReason === ROUTE_PUBLICATION_RETRY_REASON),
      );
    if (bindings.length === 0)
      throw new Error("Integration has no verifiable authorization binding.");
    bindings = bindings.map((binding) =>
      binding.state === "invalid"
        ? fulfillment.recordVerification(binding.id, {
            state: "pending_verification",
            reason: ROUTE_PUBLICATION_RETRY_REASON,
          })
        : binding,
    );
    const requirements = authorizations.listRequirements();
    const setupPlanIds = [
      ...new Set(
        bindings.map((binding) => {
          const requirement = requirements.find(
            (candidate) => candidate.id === binding.requirementId,
          );
          if (!requirement) throw new Error("Authorization binding requirement is unavailable.");
          return requirement.setupPlanId;
        }),
      ),
    ];
    if (setupPlanIds.length !== 1)
      throw new Error("Integration bindings span incompatible setup plans.");
    const plan = catalog.getSetupPlan(setupPlanIds[0]);
    if (
      !plan ||
      plan.definitionId !== instance.definitionId ||
      plan.definitionVersion !== instance.definitionVersion ||
      plan.hostId !== instance.hostId ||
      JSON.stringify(plan.config) !== JSON.stringify(instance.config)
    ) {
      throw new Error("Integration setup plan is unavailable or incompatible.");
    }
    const definition = catalog.getDefinition(plan.definitionId);
    const route = definition?.routes.find((candidate) => candidate.id === plan.routeId);
    if (
      !definition ||
      definition.version !== plan.definitionVersion ||
      !route ||
      route.kind !== plan.routeKind ||
      route.implementationStatus !== "available" ||
      !plan.capabilityProfileIds.every((profileId) =>
        route.capabilityProfileIds.includes(profileId),
      )
    ) {
      throw new Error("Integration route definition is unavailable or incompatible.");
    }
    const requiredAuthorizationProfileIds = route.authorizationProfileIds;
    const bindingByProfile = requireExactBindings(bindings, requiredAuthorizationProfileIds);
    const secrets = new Map<string, Record<string, string>>();
    for (const [profileId, binding] of bindingByProfile) {
      const profile = definition.authorizationProfiles.find(
        (candidate) => candidate.id === profileId,
      )!;
      if (profile.method === "none_ambient") continue;
      const secret = await fulfillment.readBindingSecret(binding.id, true);
      for (const field of profile.fields) requiredSecretField(secret, field.id);
      secrets.set(profileId, secret);
    }
    let verified: RouteCheckResult;
    try {
      if (plan.routeKind === "native") {
        verified = await verifyNativeProvider({
          instance,
          bindings: bindingByProfile,
          secrets,
          runPostgres,
          notionTransport,
          linearTransport,
          runPostHog,
          runBetterStack,
          uptimeTransport,
          verifyLocalFiles,
          verifyGitHub,
        });
      } else if (plan.routeKind === "managed_cli") {
        if (!plan.routeInventory) throw new Error("Managed CLI inventory is unavailable.");
        verified = await verifyManagedCliProvider(
          instance,
          bindingByProfile,
          secrets,
          plan.routeInventory,
          plan.id,
          runManagedPsql,
        );
      } else if (plan.routeKind === "mcp") {
        if (!plan.routeInventory)
          throw new Error("Integration MCP bridge inventory is unavailable.");
        const provider = await verifyNativeProvider({
          instance,
          bindings: bindingByProfile,
          secrets,
          runPostgres,
          notionTransport,
          linearTransport,
          runPostHog,
          runBetterStack,
          uptimeTransport,
          verifyLocalFiles,
          verifyGitHub,
        });
        verified = {
          ...provider,
          detail: `MCP provider check succeeded: ${provider.detail}`,
          subject: { ...provider.subject, bridgeSha256: plan.routeInventory.sha256 },
        };
      } else {
        throw new Error(`Route ${plan.routeKind} verification is not implemented yet.`);
      }
    } catch (error) {
      if (error instanceof ManagedCliInventoryDriftError) {
        recordManagedCliVersionDrift?.(plan.id);
      }
      for (const candidate of bindings) {
        fulfillment.recordVerification(candidate.id, {
          state: "invalid",
          reason: "Provider authentication or read-only health check failed.",
        });
      }
      throw new Error(`${definition.label} route verification failed.`, { cause: error });
    } finally {
      for (const secret of secrets.values()) {
        for (const key of Object.keys(secret)) secret[key] = "";
      }
    }
    const verifiedAt = now();
    try {
      for (const candidate of bindings) {
        fulfillment.recordVerification(candidate.id, {
          state: "active",
          subject: verified.subject,
        });
      }
      if (verified.connection && verified.bindingId) {
        publishDataConnection?.(verified.connection, instance.id, verified.bindingId);
      }
      if (plan.routeKind === "mcp") {
        if (!publishMcpDefinition || !plan.routeInventory) {
          throw new Error("Integration MCP activation is unavailable.");
        }
        const published = await publishMcpDefinition(instance, plan, plan.routeInventory);
        verified.detail = published.detail;
      }
    } catch {
      for (const candidate of bindings) {
        fulfillment.recordVerification(candidate.id, {
          state: "pending_verification",
          reason: ROUTE_PUBLICATION_RETRY_REASON,
        });
      }
      throw new Error(`${definition.label} route publication failed.`);
    }
    return {
      instanceId: instance.id,
      routeId: plan.routeId,
      routeKind: plan.routeKind,
      status: "active",
      bindingIds: bindings.map((candidate) => candidate.id),
      detail: verified.detail,
      verifiedAt,
    };
  };

  return { verify };
}

type RouteCheckResult = {
  detail: string;
  subject?: Record<string, string>;
  connection?: DataConnectionRecord;
  bindingId?: string;
};

async function verifyManagedCliProvider(
  instance: NonNullable<ReturnType<ReturnType<typeof createIntegrationCatalog>["getInstance"]>>,
  bindings: Map<string, IntegrationAuthorizationBindingRecord>,
  secrets: Map<string, Record<string, string>>,
  inventory: IntegrationRouteInventory,
  setupPlanId: string,
  runManagedPsql: ManagedPsqlRunner,
): Promise<RouteCheckResult> {
  if (instance.definitionId !== "postgresql") {
    throw new Error(`Managed CLI verification is not implemented for ${instance.definitionId}.`);
  }
  const binding = requiredBinding(bindings, "database-readonly");
  const secret = requiredSecret(secrets, "database-readonly");
  const result = await runManagedPsql(
    instance,
    { username: secret.username, password: secret.password },
    inventory,
  );
  return {
    detail: `Managed ${result.version} authentication succeeded.`,
    subject: { cli: "psql", cliVersion: result.version },
    connection: managedPostgresConnection(
      instance,
      binding,
      secret.username,
      inventory,
      setupPlanId,
    ),
    bindingId: binding.id,
  };
}

async function verifyNativeProvider({
  instance,
  bindings,
  secrets,
  runPostgres,
  notionTransport,
  linearTransport,
  runPostHog,
  runBetterStack,
  uptimeTransport,
  verifyLocalFiles,
  verifyGitHub,
}: {
  instance: NonNullable<ReturnType<ReturnType<typeof createIntegrationCatalog>["getInstance"]>>;
  bindings: Map<string, IntegrationAuthorizationBindingRecord>;
  secrets: Map<string, Record<string, string>>;
  runPostgres: PostgresQueryRunner;
  notionTransport: Pick<NotionTransport, "search">;
  linearTransport: Pick<LinearTransport, "viewer">;
  runPostHog: PostHogQueryRunner;
  runBetterStack: BetterStackQueryRunner;
  uptimeTransport: BetterStackUptimeTransport;
  verifyLocalFiles: (rootPath: string) => Promise<string>;
  verifyGitHub: typeof verifyGitHubRepositoryCredential;
}): Promise<RouteCheckResult> {
  if (instance.definitionId === "github") {
    const releaseAutomation = bindings.has("repository-release-automation");
    const profile = releaseAutomation
      ? "repository-release-automation"
      : "webhook-and-pull-request-read";
    const secret = requiredSecret(secrets, profile);
    if (!releaseAutomation && secret.webhookSecret.length < 16)
      throw new Error("GitHub webhook signing secret must contain at least 16 characters.");
    return verifyGitHub(instance, secret.token, releaseAutomation);
  }
  if (instance.definitionId === "local-files") {
    const binding = requiredBinding(bindings, "ambient-filesystem");
    const rootPath = await verifyLocalFiles(String(instance.config.rootPath));
    return {
      detail: "Approved local-files root is reachable.",
      subject: { rootPath },
      connection: {
        id: instance.id,
        kind: "local-files",
        label: instance.label,
        connectorHostId: instance.hostId,
        config: {
          root: rootPath,
          approvedRootInput: String(instance.config.rootPath),
        },
        syncPolicy: {},
        status: "active",
        createdAt: instance.createdAt,
        updatedAt: instance.updatedAt,
      },
      bindingId: binding.id,
    };
  }
  if (instance.definitionId === "postgresql") {
    const binding = requiredBinding(bindings, "database-readonly");
    const secret = requiredSecret(secrets, "database-readonly");
    await runPostgres(
      postgresConnection(instance, binding, secret.username),
      secret.password,
      "SELECT 1 AS agent_canvas_health",
      { rowLimit: 1, timeoutMs: 5_000 },
    );
    return {
      detail: "Read-only PostgreSQL authentication succeeded.",
      connection: postgresConnection(instance, binding, secret.username),
      bindingId: binding.id,
    };
  }
  if (instance.definitionId === "notion") {
    assertExactUrl(instance.config.apiBaseUrl, "https://api.notion.com", "Notion API URL");
    await notionTransport.search(requiredSecret(secrets, "integration-token").token, {
      pageSize: 1,
    });
    const binding = requiredBinding(bindings, "integration-token");
    return {
      detail: "Notion search access succeeded.",
      connection: providerConnection(instance, "notion", {
        apiBaseUrl: instance.config.apiBaseUrl,
      }),
      bindingId: binding.id,
    };
  }
  if (instance.definitionId === "linear") {
    assertExactUrl(instance.config.apiBaseUrl, "https://api.linear.app", "Linear API URL");
    await linearTransport.viewer(
      requiredSecret(secrets, "integration-token").token,
      providerConnection(instance, "linear", {
        endpoint: "https://api.linear.app/graphql",
        authMode: "token",
      }),
    );
    const binding = requiredBinding(bindings, "integration-token");
    return {
      detail: "Linear viewer access succeeded.",
      connection: providerConnection(instance, "linear", {
        endpoint: "https://api.linear.app/graphql",
        authMode: "token",
      }),
      bindingId: binding.id,
    };
  }
  if (instance.definitionId === "posthog") {
    await runPostHog(
      providerConnection(instance, "posthog", {
        baseUrl: instance.config.baseUrl,
        projectId: instance.config.projectId,
      }),
      requiredSecret(secrets, "project-api-key").api_key,
      "SELECT 1 AS agent_canvas_health",
      { rowLimit: 1, byteLimit: 1024 * 1024, timeoutMs: 5_000 },
    );
    const binding = requiredBinding(bindings, "project-api-key");
    return {
      detail: "PostHog read query succeeded.",
      connection: providerConnection(instance, "posthog", {
        baseUrl: instance.config.baseUrl,
        projectId: instance.config.projectId,
      }),
      bindingId: binding.id,
    };
  }
  if (instance.definitionId === "better-stack") {
    if (secrets.has("team-uptime-token")) {
      const teamName = requiredConfigText(instance.config.teamName, "Better Stack team name");
      assertExactUrl(
        instance.config.uptimeApiBaseUrl,
        "https://uptime.betterstack.com",
        "Better Stack Uptime API URL",
      );
      await uptimeTransport.list(requiredSecret(secrets, "team-uptime-token").token, teamName, {
        resource: "monitors",
        page: 1,
      });
      const binding = requiredBinding(bindings, "team-uptime-token");
      return {
        detail: `Better Stack Uptime read access succeeded for team ${teamName}.`,
        connection: providerConnection(instance, "better-stack", {
          accessMode: "uptime",
          apiBaseUrl: "https://uptime.betterstack.com",
          teamName,
        }),
        bindingId: binding.id,
      };
    }
    const secret = requiredSecret(secrets, "logs-sql-readonly");
    await runBetterStack(
      providerConnection(instance, "better-stack", {
        endpoint: instance.config.logsEndpoint,
        username: secret.username,
      }),
      secret.password,
      "SELECT 1 AS agent_canvas_health",
      { rowLimit: 1, byteLimit: 1024 * 1024, timeoutMs: 5_000 },
    );
    const binding = requiredBinding(bindings, "logs-sql-readonly");
    return {
      detail: "Better Stack Logs read query succeeded.",
      connection: providerConnection(instance, "better-stack", {
        endpoint: instance.config.logsEndpoint,
        username: secret.username,
      }),
      bindingId: binding.id,
    };
  }
  throw new Error(`Native verification is not implemented for ${instance.definitionId}.`);
}

function requiredBinding(
  bindings: Map<string, IntegrationAuthorizationBindingRecord>,
  profileId: string,
) {
  const binding = bindings.get(profileId);
  if (!binding) throw new Error(`Integration requires authorization profile ${profileId}.`);
  return binding;
}

function requiredSecret(secrets: Map<string, Record<string, string>>, profileId: string) {
  const secret = secrets.get(profileId);
  if (!secret) throw new Error(`Integration requires authorization profile ${profileId}.`);
  return secret;
}

function assertExactUrl(value: unknown, expected: string, label: string) {
  const normalized = new URL(String(value)).toString().replace(/\/$/, "");
  if (normalized !== expected) throw new Error(`${label} is not supported.`);
}

function requiredConfigText(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim() || value.length > 200 || /[\0\r\n]/.test(value)) {
    throw new Error(`${label} is required.`);
  }
  return value.trim();
}

function providerConnection(
  instance: NonNullable<ReturnType<ReturnType<typeof createIntegrationCatalog>["getInstance"]>>,
  kind: "notion" | "linear" | "posthog" | "better-stack",
  config: Record<string, unknown>,
): DataConnectionRecord {
  return {
    id: instance.id,
    kind,
    label: instance.label,
    connectorHostId: instance.hostId,
    config,
    credentialBindingRef: "integration-binding:internal",
    syncPolicy: {},
    status: "active",
    createdAt: instance.createdAt,
    updatedAt: instance.updatedAt,
  };
}

function requireExactBindings(
  bindings: IntegrationAuthorizationBindingRecord[],
  requiredProfileIds: string[],
) {
  const required = new Set(requiredProfileIds);
  if (
    bindings.length !== required.size ||
    bindings.some((binding) => !required.has(binding.authorizationProfileId))
  ) {
    throw new Error("Integration bindings do not exactly match the selected route.");
  }
  const byProfile = new Map(
    bindings.map((binding) => [binding.authorizationProfileId, binding] as const),
  );
  if (
    byProfile.size !== bindings.length ||
    requiredProfileIds.some((profileId) => !byProfile.has(profileId))
  ) {
    throw new Error("Integration bindings do not exactly match the selected route.");
  }
  return byProfile;
}

function requiredSecretField(secret: Record<string, string>, field: string) {
  const value = secret[field];
  if (typeof value !== "string" || value.length === 0) {
    for (const key of Object.keys(secret)) secret[key] = "";
    throw new Error("Integration credential is missing a required field.");
  }
  return value;
}

function postgresConnection(
  instance: NonNullable<ReturnType<ReturnType<typeof createIntegrationCatalog>["getInstance"]>>,
  binding: IntegrationAuthorizationBindingRecord,
  username: string,
): DataConnectionRecord {
  const sslMode = String(instance.config.sslMode ?? "require");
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
      tls: sslMode !== "disable",
    },
    credentialBindingRef: `integration-binding:${binding.id}`,
    syncPolicy: {},
    status: "active",
    createdAt: instance.createdAt,
    updatedAt: instance.updatedAt,
  };
}

function managedPostgresConnection(
  instance: NonNullable<ReturnType<ReturnType<typeof createIntegrationCatalog>["getInstance"]>>,
  binding: IntegrationAuthorizationBindingRecord,
  username: string,
  inventory: IntegrationRouteInventory,
  setupPlanId: string,
): DataConnectionRecord {
  const connection = postgresConnection(instance, binding, username);
  return {
    ...connection,
    config: {
      ...connection.config,
      integrationAccessRoute: "managed_cli",
      integrationRouteInventory: inventory,
      integrationSetupPlanId: setupPlanId,
    },
  };
}
