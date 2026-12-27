import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import type {
  CreateIntegrationInstanceRequest,
  IntegrationCatalogResponse,
  IntegrationConfigPropertySchema,
  IntegrationConfigSchema,
  IntegrationDefinitionRecord,
  IntegrationInstanceRecord,
  IntegrationLegacyResourceRef,
  IntegrationRouteInventory,
  IntegrationSetupPlanRecord,
  ManagedCliInstallationPlan,
  ProposeIntegrationSetupRequest,
  UpdateIntegrationInstanceRequest,
} from "@agent-canvas/shared";
import { integrationInstanceId } from "./instance-id";
import { BUILT_IN_INTEGRATION_DEFINITIONS } from "./definitions";
import { validateManagedCliInstallationPlan } from "./managed-cli-installation";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

type Database = {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
};

type CatalogOptions = {
  db: Database;
  hostId: string;
  now: () => string;
  assertLocalWritable: (action: string) => void;
  inspectManagedCli?: (command: string) => IntegrationRouteInventory;
  proposeManagedCliInstallation?: (command: string) => ManagedCliInstallationPlan;
  inspectMcpBridge?: (command: string) => IntegrationRouteInventory;
};

const idPattern = /^[a-z][a-z0-9-]{0,63}$/;
const secretKeyPattern =
  /(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|connection[_-]?string|private[_-]?key)/i;
const secretValuePattern =
  /^(?:Bearer\s+|Basic\s+|sk-[A-Za-z0-9]|phx_[A-Za-z0-9]|lin_api_[A-Za-z0-9]|-----BEGIN [A-Z ]+PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.)/;

export function createIntegrationCatalog(options: CatalogOptions) {
  seedBuiltIns(options.db, options.now());

  const listDefinitions = (): IntegrationDefinitionRecord[] =>
    options.db
      .prepare("SELECT * FROM integration_definitions ORDER BY label ASC, id ASC")
      .all()
      .map((row) => definitionFromRow(row as Record<string, unknown>));

  const getDefinition = (id: string): IntegrationDefinitionRecord | undefined => {
    const row = options.db.prepare("SELECT * FROM integration_definitions WHERE id = ?").get(id);
    return row ? definitionFromRow(row as Record<string, unknown>) : undefined;
  };

  const listInstances = (): IntegrationInstanceRecord[] =>
    options.db
      .prepare("SELECT * FROM integration_instances ORDER BY label ASC, id ASC")
      .all()
      .map((row) => instanceFromRow(row as Record<string, unknown>));

  const getInstance = (id: string): IntegrationInstanceRecord | undefined => {
    const row = options.db.prepare("SELECT * FROM integration_instances WHERE id = ?").get(id);
    return row ? instanceFromRow(row as Record<string, unknown>) : undefined;
  };

  const listSetupPlans = (): IntegrationSetupPlanRecord[] =>
    options.db
      .prepare("SELECT * FROM integration_setup_plans ORDER BY created_at DESC, id DESC")
      .all()
      .map((row) => setupPlanFromRow(row as Record<string, unknown>));

  const getSetupPlan = (id: string): IntegrationSetupPlanRecord | undefined => {
    const row = options.db.prepare("SELECT * FROM integration_setup_plans WHERE id = ?").get(id);
    return row ? setupPlanFromRow(row as Record<string, unknown>) : undefined;
  };

  const snapshot = (): IntegrationCatalogResponse => ({
    hostId: options.hostId,
    definitions: listDefinitions(),
    instances: listInstances(),
    setupPlans: listSetupPlans(),
  });

  const createInstance = (request: CreateIntegrationInstanceRequest): IntegrationInstanceRecord => {
    options.assertLocalWritable("Create integration instance");
    const definition = requireDefinition(getDefinition, request.definitionId);
    const label = requiredLabel(request.label, "Integration instance label");
    const hostId = request.hostId?.trim() || options.hostId;
    if (hostId !== options.hostId) {
      throw new Error("Integration instances must be created by their credential-owning host.");
    }
    const config = validateNonSecretConfig(definition.configSchema, request.config);
    const id =
      request.id?.trim() ||
      integrationInstanceId({ definitionId: definition.id, hostId, instanceLabel: label });
    if (!idPattern.test(id)) throw new Error("Integration instance id must be a lowercase slug.");
    if (getInstance(id)) throw new Error(`Integration instance already exists: ${id}`);
    const legacyResourceRefs = validateLegacyRefs(request.legacyResourceRefs ?? []);
    const timestamp = options.now();
    options.db
      .prepare(
        `INSERT INTO integration_instances (
          id, definition_id, definition_version, label, host_id,
          non_secret_config_json, legacy_resource_refs_json, status,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'configured', ?, ?)`,
      )
      .run(
        id,
        definition.id,
        definition.version,
        label,
        hostId,
        JSON.stringify(config),
        JSON.stringify(legacyResourceRefs),
        timestamp,
        timestamp,
      );
    return getInstance(id)!;
  };

  const updateInstance = (
    id: string,
    request: UpdateIntegrationInstanceRequest,
  ): IntegrationInstanceRecord => {
    options.assertLocalWritable("Update integration instance");
    const existing = getInstance(id);
    if (!existing) throw new Error(`Unknown integration instance: ${id}`);
    const definition = requireDefinition(getDefinition, existing.definitionId);
    const label =
      request.label === undefined ? existing.label : requiredLabel(request.label, "Label");
    const definitionChanged = existing.definitionVersion !== definition.version;
    const config = validateNonSecretConfig(
      definition.configSchema,
      request.config === undefined ? existing.config : request.config,
    );
    const status = request.status ?? (definitionChanged ? "configured" : existing.status);
    if (!(["configured", "disabled", "error"] as string[]).includes(status)) {
      throw new Error(`Invalid integration instance status: ${status}`);
    }
    const timestamp = options.now();
    const configChanged = JSON.stringify(config) !== JSON.stringify(existing.config);
    options.db.exec("BEGIN IMMEDIATE");
    try {
      options.db
        .prepare(
          `UPDATE integration_instances
           SET definition_version = ?, label = ?, non_secret_config_json = ?, status = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(definition.version, label, JSON.stringify(config), status, timestamp, id);
      if (configChanged) {
        options.db
          .prepare(
            `UPDATE integration_authorization_bindings
             SET state = 'needs_reauthentication',
                 reauthentication_reason = 'Non-secret integration configuration changed.',
                 updated_at = ?
             WHERE integration_instance_id = ?
               AND state IN ('pending_verification', 'active', 'invalid')`,
          )
          .run(timestamp, id);
        options.db
          .prepare(
            `UPDATE data_connections SET status = 'error', updated_at = ?
             WHERE id = ? AND credential_binding_ref LIKE 'integration-binding:%'`,
          )
          .run(timestamp, id);
      }
      options.db
        .prepare(
          `UPDATE data_connections
           SET label = ?,
               status = CASE
                 WHEN ? = 'disabled' THEN 'disabled'
                 WHEN EXISTS (
                   SELECT 1 FROM integration_authorization_bindings
                   WHERE integration_instance_id = ? AND state = 'active'
                 ) THEN 'active'
                 ELSE 'error'
               END,
               updated_at = ?
           WHERE id = ? AND credential_binding_ref LIKE 'integration-binding:%'`,
        )
        .run(label, status, id, timestamp, id);
      options.db.exec("COMMIT");
    } catch (error) {
      options.db.exec("ROLLBACK");
      throw error;
    }
    return getInstance(id)!;
  };

  const proposeSetup = (request: ProposeIntegrationSetupRequest): IntegrationSetupPlanRecord => {
    options.assertLocalWritable("Propose integration setup");
    const definition = requireDefinition(getDefinition, request.definitionId);
    const objective = requiredLabel(request.objective, "Setup objective", 2_000);
    const instanceLabel = requiredLabel(request.instanceLabel, "Integration instance label");
    const capabilities = [...new Set(request.capabilityProfileIds)];
    if (capabilities.length === 0) throw new Error("At least one capability profile is required.");
    for (const capabilityId of capabilities) {
      if (!definition.capabilityProfiles.some((profile) => profile.id === capabilityId)) {
        throw new Error(`Unknown capability profile ${capabilityId} for ${definition.id}.`);
      }
    }
    if (
      !(["control_form", "agent_mcp_api", "human_cli"] as string[]).includes(request.requestSurface)
    ) {
      throw new Error(`Invalid setup request surface: ${request.requestSurface}`);
    }
    const eligibleRoutes = definition.routes.filter(
      (route) =>
        capabilities.every((capabilityId) => route.capabilityProfileIds.includes(capabilityId)) &&
        (!request.routeKind || route.kind === request.routeKind),
    );
    const route = request.routeId
      ? eligibleRoutes.find((candidate) => candidate.id === request.routeId)
      : [...eligibleRoutes].sort(routePreference)[0];
    if (!route) {
      throw new Error(
        `No route for ${definition.id} supports capabilities ${capabilities.join(", ")}.`,
      );
    }
    const config = validateNonSecretConfig(definition.configSchema, request.config);
    assertRouteConfig(definition.id, route.id, config);
    const runtimeAdapters =
      route.kind === "mcp" ? [...new Set(request.runtimeAdapters ?? route.runtimeAdapters)] : [];
    if (
      runtimeAdapters.some(
        (adapter) =>
          (adapter !== "claude" && adapter !== "codex") || !route.runtimeAdapters.includes(adapter),
      )
    ) {
      throw new Error("Setup plan contains an unsupported runtime adapter.");
    }
    if (route.kind === "mcp" && runtimeAdapters.length === 0) {
      throw new Error("An MCP setup plan requires at least one runtime adapter.");
    }
    const activationScope =
      route.kind === "mcp" ? (request.activationScope ?? "global") : undefined;
    if (activationScope && activationScope !== "global" && activationScope !== "project") {
      throw new Error("Invalid MCP activation scope.");
    }
    const projectPath =
      activationScope === "project" ? requiredProjectPath(request.projectPath) : undefined;
    const authorizationProfileIds = [
      ...new Set(
        capabilities.flatMap(
          (capabilityId) =>
            definition.capabilityProfiles.find((profile) => profile.id === capabilityId)!
              .authorizationProfileIds,
        ),
      ),
    ];
    const blockers: IntegrationSetupPlanRecord["blockers"] = [];
    if (route.implementationStatus !== "available") blockers.push("route_not_implemented");
    let routeInventory: IntegrationRouteInventory | undefined;
    let managedCliInstallation: ManagedCliInstallationPlan | undefined;
    if (route.kind === "managed_cli" && route.implementationStatus === "available") {
      try {
        if (!route.command || !options.inspectManagedCli)
          throw new Error("No managed CLI inspector.");
        routeInventory = validateRouteInventory(
          options.inspectManagedCli(route.command),
          route.command,
        );
      } catch {
        blockers.push("software_missing");
        try {
          if (route.command && options.proposeManagedCliInstallation) {
            managedCliInstallation = validateManagedCliInstallationPlan(
              options.proposeManagedCliInstallation(route.command),
            );
          }
        } catch {
          // A missing reviewed installer leaves the route blocked but does not
          // weaken or replace the immutable setup proposal.
        }
      }
    }
    if (route.kind === "mcp" && route.implementationStatus === "available") {
      try {
        if (!route.command || !options.inspectMcpBridge)
          throw new Error("No integration MCP bridge inspector.");
        routeInventory = validateRouteInventory(
          options.inspectMcpBridge(route.command),
          route.command,
        );
      } catch {
        blockers.push("software_missing");
      }
    }
    if (authorizationProfileIds.length > 0) {
      blockers.push("human_authorization_required");
    }
    const targetHostId = request.hostId?.trim() || options.hostId;
    if (targetHostId !== options.hostId) {
      throw new Error("Integration setup plans must be proposed on their target host.");
    }
    const timestamp = options.now();
    const plan: IntegrationSetupPlanRecord = {
      id: randomUUID(),
      objective,
      definitionId: definition.id,
      definitionVersion: definition.version,
      instanceLabel,
      hostId: targetHostId,
      routeId: route.id,
      routeKind: route.kind,
      runtimeAdapters,
      activationScope,
      projectPath,
      capabilityProfileIds: capabilities,
      authorizationProfileIds,
      config,
      requestSurface: request.requestSurface,
      status: "proposed",
      blockers,
      routeInventory,
      managedCliInstallation,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    options.db
      .prepare(
        `INSERT INTO integration_setup_plans (
          id, objective, definition_id, definition_version, instance_label,
          host_id, route_id, route_kind, runtime_adapters_json, activation_scope,
          project_path, capability_profile_ids_json,
          authorization_profile_ids_json, non_secret_config_json,
          request_surface, status, blockers_json, route_inventory_json,
          managed_cli_installation_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        plan.id,
        plan.objective,
        plan.definitionId,
        plan.definitionVersion,
        plan.instanceLabel,
        plan.hostId,
        plan.routeId,
        plan.routeKind,
        JSON.stringify(plan.runtimeAdapters),
        plan.activationScope ?? null,
        plan.projectPath ?? null,
        JSON.stringify(plan.capabilityProfileIds),
        JSON.stringify(plan.authorizationProfileIds),
        JSON.stringify(plan.config),
        plan.requestSurface,
        plan.status,
        JSON.stringify(plan.blockers),
        plan.routeInventory ? JSON.stringify(plan.routeInventory) : null,
        plan.managedCliInstallation ? JSON.stringify(plan.managedCliInstallation) : null,
        plan.createdAt,
        plan.updatedAt,
      );
    return getSetupPlan(plan.id)!;
  };

  return {
    hostId: options.hostId,
    snapshot,
    listDefinitions,
    getDefinition,
    listInstances,
    getInstance,
    createInstance,
    updateInstance,
    listSetupPlans,
    getSetupPlan,
    proposeSetup,
  };
}

function seedBuiltIns(db: Database, migratedAt: string) {
  const readVersion = db.prepare("SELECT version FROM integration_definitions WHERE id = ?");
  const statement = db.prepare(
    `INSERT INTO integration_definitions (
      id, provider_key, label, description, version, source,
      config_schema_json, ui_hints_json, capability_profiles_json,
      authorization_profiles_json, routes_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      provider_key = excluded.provider_key,
      label = excluded.label,
      description = excluded.description,
      version = excluded.version,
      source = excluded.source,
      config_schema_json = excluded.config_schema_json,
      ui_hints_json = excluded.ui_hints_json,
      capability_profiles_json = excluded.capability_profiles_json,
      authorization_profiles_json = excluded.authorization_profiles_json,
      routes_json = excluded.routes_json,
      updated_at = excluded.updated_at
    WHERE excluded.version > integration_definitions.version`,
  );
  for (const definition of BUILT_IN_INTEGRATION_DEFINITIONS) {
    validateIntegrationDefinition(definition);
    const existing = readVersion.get(definition.id) as { version?: unknown } | undefined;
    statement.run(
      definition.id,
      definition.providerKey,
      definition.label,
      definition.description,
      definition.version,
      definition.source,
      JSON.stringify(definition.configSchema),
      JSON.stringify(definition.uiHints),
      JSON.stringify(definition.capabilityProfiles),
      JSON.stringify(definition.authorizationProfiles),
      JSON.stringify(definition.routes),
      definition.createdAt,
      definition.updatedAt,
    );
    if (existing && Number(existing.version) < definition.version) {
      db.prepare(
        `UPDATE integration_authorization_bindings
         SET state = 'needs_reauthentication',
             reauthentication_reason = 'Integration definition changed; review and reauthorize the route.',
             updated_at = ?
         WHERE integration_instance_id IN (
           SELECT id FROM integration_instances
           WHERE definition_id = ? AND definition_version < ?
         ) AND state IN ('pending_verification', 'active', 'invalid')`,
      ).run(migratedAt, definition.id, definition.version);
      db.prepare(
        `UPDATE integration_instances
         SET status = 'error', updated_at = ?
         WHERE definition_id = ? AND definition_version < ?`,
      ).run(migratedAt, definition.id, definition.version);
      db.prepare(
        `UPDATE data_connections SET status = 'error', updated_at = ?
         WHERE id IN (
           SELECT id FROM integration_instances
           WHERE definition_id = ? AND definition_version < ?
         ) AND credential_binding_ref LIKE 'integration-binding:%'`,
      ).run(migratedAt, definition.id, definition.version);
    }
  }
}

export function validateNonSecretConfig(
  schema: IntegrationConfigSchema,
  config: unknown,
): Record<string, unknown> {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Integration config must be a JSON object.");
  }
  const value = {
    ...Object.fromEntries(
      Object.entries(schema.properties)
        .filter(([, property]) => property.default !== undefined)
        .map(([key, property]) => [key, property.default]),
    ),
    ...(config as Record<string, unknown>),
  };
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > 256 * 1024) {
    throw new Error("Integration config exceeds 262144 bytes.");
  }
  for (const required of schema.required) {
    if (!(required in value)) throw new Error(`Integration config field ${required} is required.`);
  }
  for (const [key, child] of Object.entries(value)) {
    if (secretKeyPattern.test(key)) {
      throw new Error(`Secret-like field ${key} is not allowed in integration config.`);
    }
    const property = schema.properties[key];
    if (!property) throw new Error(`Unknown integration config field: ${key}.`);
    validateProperty(key, child, property);
    if (typeof child === "string") assertNonSecretString(key, child);
  }
  return structuredClone(value);
}

function assertRouteConfig(definitionId: string, routeId: string, config: Record<string, unknown>) {
  if (definitionId !== "better-stack") return;
  if (routeId === "native-better-stack-logs") {
    if (typeof config.logsEndpoint !== "string" || !config.logsEndpoint) {
      throw new Error("Better Stack Logs plans require a SQL endpoint.");
    }
    return;
  }
  if (routeId === "mcp-better-stack-uptime") {
    if (
      typeof config.teamName !== "string" ||
      !config.teamName.trim() ||
      config.teamName.length > 200 ||
      /[\0\r\n]/.test(config.teamName)
    ) {
      throw new Error("Better Stack Uptime plans require an exact team name.");
    }
    if (config.uptimeApiBaseUrl !== "https://uptime.betterstack.com") {
      throw new Error("Better Stack Uptime plans require the official API endpoint.");
    }
  }
}

function validateProperty(key: string, value: unknown, schema: IntegrationConfigPropertySchema) {
  const actualType = typeof value;
  if (schema.type === "integer") {
    if (actualType !== "number" || !Number.isInteger(value)) {
      throw new Error(`Integration config field ${key} must be an integer.`);
    }
  } else if (actualType !== schema.type) {
    throw new Error(`Integration config field ${key} must be a ${schema.type}.`);
  }
  if (schema.enum && !schema.enum.includes(value as never)) {
    throw new Error(`Integration config field ${key} is not an allowed value.`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      throw new Error(`Integration config field ${key} is too short.`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      throw new Error(`Integration config field ${key} is too long.`);
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      throw new Error(`Integration config field ${key} has an invalid format.`);
    }
    if (schema.format === "uri") {
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        throw new Error(`Integration config field ${key} must be an absolute URL.`);
      }
      if (!(url.protocol === "https:" || url.protocol === "http:")) {
        throw new Error(`Integration config field ${key} must use HTTP or HTTPS.`);
      }
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      throw new Error(`Integration config field ${key} is below its minimum.`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      throw new Error(`Integration config field ${key} exceeds its maximum.`);
    }
  }
}

function assertNonSecretString(key: string, value: string) {
  if (secretValuePattern.test(value)) {
    throw new Error(`Secret-like value is not allowed in integration config field ${key}.`);
  }
  try {
    const url = new URL(value);
    if (url.username || url.password) {
      throw new Error(`Credentials are not allowed in integration config URL field ${key}.`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Credentials are not allowed")) {
      throw error;
    }
  }
}

export function validateIntegrationDefinition(definition: IntegrationDefinitionRecord) {
  if (!idPattern.test(definition.id)) throw new Error(`Invalid integration definition id.`);
  const capabilityIds = new Set(definition.capabilityProfiles.map((profile) => profile.id));
  const authorizationIds = new Set(definition.authorizationProfiles.map((profile) => profile.id));
  const routeIds = new Set(definition.routes.map((route) => route.id));
  if (capabilityIds.size !== definition.capabilityProfiles.length) {
    throw new Error(`Duplicate capability profile in ${definition.id}.`);
  }
  if (authorizationIds.size !== definition.authorizationProfiles.length) {
    throw new Error(`Duplicate authorization profile in ${definition.id}.`);
  }
  if (routeIds.size !== definition.routes.length) {
    throw new Error(`Duplicate route in ${definition.id}.`);
  }
  for (const profile of definition.authorizationProfiles) {
    if (profile.method === "oauth_expiring") {
      if (
        !profile.oauth ||
        profile.fields.length > 0 ||
        profile.scopes.length === 0 ||
        !definition.configSchema.properties[profile.oauth.clientIdConfigField]
      ) {
        throw new Error(
          `OAuth authorization profile ${profile.id} is invalid in ${definition.id}.`,
        );
      }
      for (const endpoint of [profile.oauth.authorizationUrl, profile.oauth.tokenUrl]) {
        const url = new URL(endpoint);
        if (url.protocol !== "https:" || url.username || url.password) {
          throw new Error(`OAuth endpoint for ${profile.id} must be credential-free HTTPS.`);
        }
      }
    } else if (profile.oauth) {
      throw new Error(`Non-OAuth authorization profile ${profile.id} declares OAuth metadata.`);
    }
  }
  for (const capability of definition.capabilityProfiles) {
    for (const authorizationId of capability.authorizationProfileIds) {
      if (!authorizationIds.has(authorizationId)) {
        throw new Error(`Unknown authorization profile ${authorizationId} in ${definition.id}.`);
      }
    }
  }
  for (const route of definition.routes) {
    for (const capabilityId of route.capabilityProfileIds) {
      if (!capabilityIds.has(capabilityId)) {
        throw new Error(`Unknown capability profile ${capabilityId} in route ${route.id}.`);
      }
    }
    for (const authorizationId of route.authorizationProfileIds) {
      if (!authorizationIds.has(authorizationId)) {
        throw new Error(`Unknown authorization profile ${authorizationId} in route ${route.id}.`);
      }
    }
    for (const capabilityId of route.capabilityProfileIds) {
      const capability = definition.capabilityProfiles.find(
        (profile) => profile.id === capabilityId,
      )!;
      for (const authorizationId of capability.authorizationProfileIds) {
        if (!route.authorizationProfileIds.includes(authorizationId)) {
          throw new Error(
            `Route ${route.id} omits authorization profile ${authorizationId} required by ${capabilityId}.`,
          );
        }
      }
    }
  }
  for (const required of definition.configSchema.required) {
    if (!definition.configSchema.properties[required]) {
      throw new Error(`Unknown required config field ${required} in ${definition.id}.`);
    }
  }
  for (const key of Object.keys(definition.configSchema.properties)) {
    if (secretKeyPattern.test(key)) {
      throw new Error(`Secret-like config schema field ${key} is not allowed in ${definition.id}.`);
    }
  }
  for (const key of Object.keys(definition.uiHints)) {
    if (!definition.configSchema.properties[key]) {
      throw new Error(`UI hint ${key} has no config schema field in ${definition.id}.`);
    }
  }
}

function validateLegacyRefs(refs: IntegrationLegacyResourceRef[]) {
  const seen = new Set<string>();
  return refs.map((ref) => {
    if (!(["data_connection", "library_mcp_definition"] as string[]).includes(ref.kind)) {
      throw new Error(`Invalid legacy integration resource kind: ${ref.kind}`);
    }
    if (!ref.id.trim()) throw new Error("Legacy integration resource id is required.");
    const key = `${ref.kind}:${ref.id}`;
    if (seen.has(key)) throw new Error(`Duplicate legacy integration resource: ${key}`);
    seen.add(key);
    return { kind: ref.kind, id: ref.id.trim() };
  });
}

function requiredLabel(value: string, label: string, maximum = 200) {
  const result = value?.trim();
  if (!result) throw new Error(`${label} is required.`);
  if (result.length > maximum) throw new Error(`${label} exceeds ${maximum} characters.`);
  return result;
}

function requiredProjectPath(value: string | undefined) {
  if (!value?.trim() || !isAbsolute(value) || value.length > 4096 || /[\0\r\n]/.test(value)) {
    throw new Error("MCP project path must be an absolute local path.");
  }
  return resolve(value);
}

function validateRouteInventory(value: IntegrationRouteInventory, command: string) {
  if (
    !value ||
    value.command !== command ||
    !value.executablePath?.startsWith("/") ||
    !/^[a-f0-9]{64}$/.test(value.sha256) ||
    !value.version ||
    value.version.length > 200 ||
    /[\r\n]/.test(value.version)
  ) {
    throw new Error("Managed CLI inventory is invalid.");
  }
  return structuredClone(value);
}

function requireDefinition(
  getDefinition: (id: string) => IntegrationDefinitionRecord | undefined,
  id: string,
) {
  const definition = getDefinition(id);
  if (!definition) throw new Error(`Unknown integration definition: ${id}`);
  return definition;
}

function routePreference(
  left: IntegrationDefinitionRecord["routes"][number],
  right: IntegrationDefinitionRecord["routes"][number],
) {
  const status = { available: 0, planned: 1 };
  const kind = { native: 0, mcp: 1, managed_cli: 2 };
  return (
    status[left.implementationStatus] - status[right.implementationStatus] ||
    kind[left.kind] - kind[right.kind]
  );
}

function definitionFromRow(row: Record<string, unknown>): IntegrationDefinitionRecord {
  return {
    id: String(row.id),
    providerKey: String(row.provider_key),
    label: String(row.label),
    description: String(row.description),
    version: Number(row.version),
    source: String(row.source) as IntegrationDefinitionRecord["source"],
    configSchema: JSON.parse(String(row.config_schema_json)),
    uiHints: JSON.parse(String(row.ui_hints_json)),
    capabilityProfiles: JSON.parse(String(row.capability_profiles_json)),
    authorizationProfiles: JSON.parse(String(row.authorization_profiles_json)),
    routes: JSON.parse(String(row.routes_json)),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function instanceFromRow(row: Record<string, unknown>): IntegrationInstanceRecord {
  return {
    id: String(row.id),
    definitionId: String(row.definition_id),
    definitionVersion: Number(row.definition_version),
    label: String(row.label),
    hostId: String(row.host_id),
    config: JSON.parse(String(row.non_secret_config_json)),
    legacyResourceRefs: JSON.parse(String(row.legacy_resource_refs_json)),
    status: String(row.status) as IntegrationInstanceRecord["status"],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function setupPlanFromRow(row: Record<string, unknown>): IntegrationSetupPlanRecord {
  return {
    id: String(row.id),
    objective: String(row.objective),
    definitionId: String(row.definition_id),
    definitionVersion: Number(row.definition_version),
    instanceLabel: String(row.instance_label),
    hostId: String(row.host_id),
    routeId: String(row.route_id),
    routeKind: String(row.route_kind) as IntegrationSetupPlanRecord["routeKind"],
    runtimeAdapters: JSON.parse(String(row.runtime_adapters_json ?? "[]")),
    activationScope: row.activation_scope
      ? (String(row.activation_scope) as IntegrationSetupPlanRecord["activationScope"])
      : undefined,
    projectPath: row.project_path ? String(row.project_path) : undefined,
    capabilityProfileIds: JSON.parse(String(row.capability_profile_ids_json)),
    authorizationProfileIds: JSON.parse(String(row.authorization_profile_ids_json)),
    config: JSON.parse(String(row.non_secret_config_json)),
    requestSurface: String(row.request_surface) as IntegrationSetupPlanRecord["requestSurface"],
    status: "proposed",
    blockers: JSON.parse(String(row.blockers_json)),
    routeInventory: row.route_inventory_json
      ? JSON.parse(String(row.route_inventory_json))
      : undefined,
    managedCliInstallation: row.managed_cli_installation_json
      ? validateManagedCliInstallationPlan(JSON.parse(String(row.managed_cli_installation_json)))
      : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
