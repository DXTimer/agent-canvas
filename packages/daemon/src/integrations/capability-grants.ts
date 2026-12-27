import { createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  ContextCapabilityGrantRecord,
  ContextWorkContextMode,
  IntegrationDefinitionRecord,
  LiveContextCapabilityOption,
  LiveContextCapabilityRequest,
  RuntimeAdapter,
  SessionRecord,
} from "@agent-canvas/shared";
import type { createIntegrationCatalog } from "./catalog";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

type GrantDatabase = { prepare(sql: string): Statement };

export type IssuedContextCapability = {
  grant: ContextCapabilityGrantRecord;
  token: string;
  libraryMcpDefinitionId?: string;
};

const allowedSessionStates = new Set([
  "created",
  "queued",
  "starting",
  "running",
  "needs_attention",
]);

export function createContextCapabilityGrants({
  db,
  hostId,
  catalog,
  now,
}: {
  db: GrantDatabase;
  hostId: string;
  catalog: ReturnType<typeof createIntegrationCatalog>;
  now: () => string;
}) {
  function issueForSession(
    session: SessionRecord,
    contextMode: ContextWorkContextMode,
    request: LiveContextCapabilityRequest,
  ): IssuedContextCapability {
    if (session.hostId !== hostId)
      throw new Error("Capability grants must be issued on the runtime host.");
    if (contextMode !== "live" && contextMode !== "hybrid") {
      throw new Error("Live capabilities require live or hybrid context mode.");
    }
    const instance = catalog.getInstance(request.integrationInstanceId);
    if (!instance || instance.hostId !== hostId || instance.status !== "configured") {
      throw new Error("Live integration instance is unavailable on this host.");
    }
    const definition = catalog.getDefinition(instance.definitionId);
    if (!definition || definition.version !== instance.definitionVersion) {
      throw new Error("Live integration definition is unavailable or stale.");
    }
    const profileIds = unique(request.capabilityProfileIds);
    if (!profileIds.length)
      throw new Error("A live capability grant requires a capability profile.");
    const profiles = profileIds.map((id) => requireReadOnlyProfile(definition, id));
    const supportedOperations = unique(profiles.flatMap((profile) => profile.operations)).filter(
      isReadOperation,
    );
    const operations = request.operations?.length
      ? unique(request.operations)
      : supportedOperations;
    if (
      !operations.length ||
      operations.some((operation) => !supportedOperations.includes(operation))
    ) {
      throw new Error("Requested live operations exceed the selected read-only profiles.");
    }
    const runtimeAdapter = session.runtimeAdapter === "claude-code" ? "claude" : "codex";
    const plan = activeAuthorizedPlan(
      db,
      instance.id,
      profileIds,
      instance.definitionVersion,
      runtimeAdapter,
      now(),
      Object.fromEntries(
        definition.routes.map((route) => [
          route.id,
          route.kind === "mcp" ? 0 : route.kind === "native" ? 1 : 2,
        ]),
      ),
      request.setupPlanId,
    );
    if (!plan)
      throw new Error("No active integration authorization covers the requested live capability.");
    const setupPlan = catalog.getSetupPlan(plan.id);
    if (
      !setupPlan ||
      setupPlan.hostId !== instance.hostId ||
      setupPlan.definitionId !== instance.definitionId ||
      setupPlan.definitionVersion !== instance.definitionVersion ||
      JSON.stringify(setupPlan.config) !== JSON.stringify(instance.config) ||
      !setupPlan.authorizationProfileIds.every((id) => plan.activeAuthorizationProfiles.has(id))
    ) {
      throw new Error(
        "The active integration authorization does not match the current integration setup.",
      );
    }
    const route = definition.routes.find((candidate) => candidate.id === plan.routeId);
    if (
      !route ||
      route.kind !== plan.routeKind ||
      route.implementationStatus !== "available" ||
      !route.runtimeAdapters.includes(runtimeAdapter) ||
      (route.kind === "mcp" && !setupPlan.runtimeAdapters.includes(runtimeAdapter))
    ) {
      throw new Error("The active integration route does not support this session runtime.");
    }

    const ttlSeconds = Math.max(60, Math.min(3_600, Math.floor(request.ttlSeconds ?? 900)));
    const createdAt = now();
    const expiresAt = new Date(Date.parse(createdAt) + ttlSeconds * 1_000).toISOString();
    const token = randomBytes(32).toString("base64url");
    const resourceScope = normalizeScope(request.resourceScope);
    assertEnforceableScope(instance.definitionId, instance.config, resourceScope);
    const record: ContextCapabilityGrantRecord = {
      id: randomUUID(),
      sessionId: session.id,
      hostId,
      integrationInstanceId: instance.id,
      setupPlanId: setupPlan.id,
      routeKind: route.kind,
      capabilityProfileIds: profileIds,
      operations,
      resourceScope,
      contextMode,
      state: "active",
      expiresAt,
      createdAt,
    };
    db.prepare(
      `INSERT INTO context_capability_grants (
         id, token_digest, session_id, host_id, integration_instance_id, setup_plan_id, route_kind,
         capability_profile_ids_json, operations_json, resource_scope_json,
         context_mode, state, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    ).run(
      record.id,
      tokenDigest(token),
      record.sessionId,
      record.hostId,
      record.integrationInstanceId,
      record.setupPlanId,
      record.routeKind,
      JSON.stringify(record.capabilityProfileIds),
      JSON.stringify(record.operations),
      JSON.stringify(record.resourceScope),
      record.contextMode,
      record.expiresAt,
      record.createdAt,
    );
    return {
      grant: record,
      token,
      libraryMcpDefinitionId: route.kind === "mcp" ? `agent-canvas-${instance.id}` : undefined,
    };
  }

  function listEligibleForRuntime(runtimeAdapter: RuntimeAdapter): LiveContextCapabilityOption[] {
    const adapter =
      runtimeAdapter === "claude-code"
        ? "claude"
        : runtimeAdapter === "codex-cli"
          ? "codex"
          : undefined;
    if (!adapter) return [];
    const timestamp = now();
    return catalog.listInstances().flatMap((instance) => {
      if (instance.hostId !== hostId || instance.status !== "configured") return [];
      const definition = catalog.getDefinition(instance.definitionId);
      if (!definition || definition.version !== instance.definitionVersion) return [];
      const routePriority = Object.fromEntries(
        definition.routes.map((route) => [
          route.id,
          route.kind === "mcp" ? 0 : route.kind === "native" ? 1 : 2,
        ]),
      );
      const plans = activeAuthorizedPlans(
        db,
        instance.id,
        [],
        instance.definitionVersion,
        adapter,
        timestamp,
        routePriority,
      );
      for (const plan of plans) {
        const setupPlan = catalog.getSetupPlan(plan.id);
        const route = definition.routes.find((candidate) => candidate.id === plan.routeId);
        if (
          !setupPlan ||
          setupPlan.hostId !== instance.hostId ||
          setupPlan.definitionId !== instance.definitionId ||
          setupPlan.definitionVersion !== instance.definitionVersion ||
          JSON.stringify(setupPlan.config) !== JSON.stringify(instance.config) ||
          !setupPlan.authorizationProfileIds.every((id) =>
            plan.activeAuthorizationProfiles.has(id),
          ) ||
          !route ||
          route.kind !== plan.routeKind ||
          route.implementationStatus !== "available" ||
          !route.runtimeAdapters.includes(adapter) ||
          (route.kind === "mcp" && !setupPlan.runtimeAdapters.includes(adapter))
        ) {
          continue;
        }
        const capabilityProfileIds = plan.capabilities.filter((id) => {
          const profile = definition.capabilityProfiles.find((candidate) => candidate.id === id);
          return (
            Boolean(profile) &&
            !profile!.operations.some(
              (operation) => operation === "write" || operation === "admin",
            ) &&
            profile!.operations.some(isReadOperation)
          );
        });
        if (!capabilityProfileIds.length) continue;
        return [
          {
            hostId,
            request: {
              integrationInstanceId: instance.id,
              capabilityProfileIds,
              setupPlanId: setupPlan.id,
            },
          },
        ];
      }
      return [];
    });
  }

  function authorize(
    token: string | undefined,
    input: {
      integrationInstanceId: string;
      capabilityProfileId: string;
      operation: "discover" | "read" | "capture";
    },
  ) {
    if (!token || token.length > 256) throw new Error("A valid session capability is required.");
    const row = db
      .prepare(
        `SELECT g.*, s.status AS session_status
         FROM context_capability_grants g
         JOIN sessions s ON s.id = g.session_id AND s.host_id = g.host_id
         WHERE g.token_digest = ? AND g.integration_instance_id = ?`,
      )
      .get(tokenDigest(token), input.integrationInstanceId) as Record<string, unknown> | undefined;
    if (!row || row.state !== "active" || !allowedSessionStates.has(String(row.session_status))) {
      throw new Error("Session capability is unavailable or revoked.");
    }
    const timestamp = now();
    if (Date.parse(String(row.expires_at)) <= Date.parse(timestamp)) {
      db.prepare("UPDATE context_capability_grants SET state = 'expired' WHERE id = ?").run(row.id);
      throw new Error("Session capability has expired.");
    }
    const profileIds = JSON.parse(String(row.capability_profile_ids_json)) as string[];
    const operations = JSON.parse(String(row.operations_json)) as string[];
    if (!profileIds.includes(input.capabilityProfileId) || !operations.includes(input.operation)) {
      throw new Error("Session capability does not authorize this tool operation.");
    }
    db.prepare("UPDATE context_capability_grants SET last_used_at = ? WHERE id = ?").run(
      timestamp,
      row.id,
    );
    return {
      grantId: String(row.id),
      sessionId: String(row.session_id),
      setupPlanId: String(row.setup_plan_id),
    };
  }

  function authorizeSession(
    sessionId: string,
    input: {
      integrationInstanceId: string;
      capabilityProfileId: string;
      operation: "discover" | "read" | "capture";
    },
  ) {
    if (!sessionId) throw new Error("An authenticated agent session is required.");
    const rows = db
      .prepare(
        `SELECT g.*, s.status AS session_status
         FROM context_capability_grants g
         JOIN sessions s ON s.id = g.session_id AND s.host_id = g.host_id
         WHERE g.session_id = ? AND g.integration_instance_id = ?
           AND g.host_id = ? AND g.state = 'active'
         ORDER BY g.created_at DESC`,
      )
      .all(sessionId, input.integrationInstanceId, hostId) as Record<string, unknown>[];
    const timestamp = now();
    for (const row of rows) {
      if (!allowedSessionStates.has(String(row.session_status))) continue;
      if (Date.parse(String(row.expires_at)) <= Date.parse(timestamp)) {
        db.prepare("UPDATE context_capability_grants SET state = 'expired' WHERE id = ?").run(
          row.id,
        );
        continue;
      }
      const profileIds = JSON.parse(String(row.capability_profile_ids_json)) as string[];
      const operations = JSON.parse(String(row.operations_json)) as string[];
      if (
        !profileIds.includes(input.capabilityProfileId) ||
        !operations.includes(input.operation)
      ) {
        continue;
      }
      db.prepare("UPDATE context_capability_grants SET last_used_at = ? WHERE id = ?").run(
        timestamp,
        row.id,
      );
      return {
        grantId: String(row.id),
        sessionId: String(row.session_id),
        setupPlanId: String(row.setup_plan_id),
      };
    }
    throw new Error("Agent session has no active live-context grant for this operation.");
  }

  function authorizeSessionProfile(
    sessionId: string,
    input: { integrationInstanceId: string; capabilityProfileId: string },
  ) {
    if (!sessionId) throw new Error("An authenticated agent session is required.");
    const rows = db
      .prepare(
        `SELECT g.*, s.status AS session_status
         FROM context_capability_grants g
         JOIN sessions s ON s.id = g.session_id AND s.host_id = g.host_id
         WHERE g.session_id = ? AND g.integration_instance_id = ?
           AND g.host_id = ? AND g.state = 'active'
         ORDER BY g.created_at DESC`,
      )
      .all(sessionId, input.integrationInstanceId, hostId) as Record<string, unknown>[];
    const timestamp = now();
    for (const row of rows) {
      if (!allowedSessionStates.has(String(row.session_status))) continue;
      if (Date.parse(String(row.expires_at)) <= Date.parse(timestamp)) {
        db.prepare("UPDATE context_capability_grants SET state = 'expired' WHERE id = ?").run(
          row.id,
        );
        continue;
      }
      const profileIds = JSON.parse(String(row.capability_profile_ids_json)) as string[];
      if (!profileIds.includes(input.capabilityProfileId)) continue;
      db.prepare("UPDATE context_capability_grants SET last_used_at = ? WHERE id = ?").run(
        timestamp,
        row.id,
      );
      return {
        grantId: String(row.id),
        sessionId: String(row.session_id),
        setupPlanId: String(row.setup_plan_id),
      };
    }
    throw new Error("Agent session has no active live-context grant for this profile.");
  }

  function revokeSession(sessionId: string) {
    const timestamp = now();
    db.prepare(
      `UPDATE context_capability_grants
       SET state = 'revoked', revoked_at = ?
       WHERE session_id = ? AND state = 'active'`,
    ).run(timestamp, sessionId);
  }

  function list(sessionId?: string) {
    const rows = db
      .prepare(
        sessionId
          ? "SELECT * FROM context_capability_grants WHERE session_id = ? ORDER BY created_at"
          : "SELECT * FROM context_capability_grants ORDER BY created_at DESC",
      )
      .all(...(sessionId ? [sessionId] : [])) as Record<string, unknown>[];
    return rows.map(grantFromRow);
  }

  return {
    issueForSession,
    listEligibleForRuntime,
    authorize,
    authorizeSession,
    authorizeSessionProfile,
    revokeSession,
    list,
  };
}

function activeAuthorizedPlan(
  db: GrantDatabase,
  instanceId: string,
  profileIds: string[],
  definitionVersion: number,
  runtimeAdapter: "claude" | "codex",
  timestamp: string,
  routePriority: Record<string, number>,
  setupPlanId?: string,
) {
  return activeAuthorizedPlans(
    db,
    instanceId,
    profileIds,
    definitionVersion,
    runtimeAdapter,
    timestamp,
    routePriority,
    setupPlanId,
  )[0];
}

function activeAuthorizedPlans(
  db: GrantDatabase,
  instanceId: string,
  profileIds: string[],
  definitionVersion: number,
  runtimeAdapter: "claude" | "codex",
  timestamp: string,
  routePriority: Record<string, number>,
  setupPlanId?: string,
) {
  const rows = db
    .prepare(
      `SELECT DISTINCT p.id, p.route_id, p.route_kind, p.capability_profile_ids_json,
         p.runtime_adapters_json, binding_use.authorization_profile_id
       FROM integration_authorization_bindings b
       JOIN integration_setup_plan_binding_uses binding_use ON binding_use.binding_id = b.id
         AND binding_use.authorization_profile_id = b.authorization_profile_id
       JOIN integration_setup_plans p ON p.id = binding_use.setup_plan_id
       WHERE b.integration_instance_id = ? AND b.state = 'active'
         AND (b.expires_at IS NULL OR b.expires_at > ?)
         AND p.definition_version = ?`,
    )
    .all(instanceId, timestamp, definitionVersion) as Record<string, unknown>[];
  const plans = new Map<
    string,
    {
      id: string;
      routeId: string;
      routeKind: ContextCapabilityGrantRecord["routeKind"];
      capabilities: string[];
      runtimeAdapters: string[];
      activeAuthorizationProfiles: Set<string>;
    }
  >();
  for (const row of rows) {
    const id = String(row.id);
    const plan = plans.get(id) ?? {
      id,
      routeId: String(row.route_id),
      routeKind: String(row.route_kind) as ContextCapabilityGrantRecord["routeKind"],
      capabilities: JSON.parse(String(row.capability_profile_ids_json)) as string[],
      runtimeAdapters: JSON.parse(String(row.runtime_adapters_json)) as string[],
      activeAuthorizationProfiles: new Set<string>(),
    };
    plan.activeAuthorizationProfiles.add(String(row.authorization_profile_id));
    plans.set(id, plan);
  }
  const matches = [...plans.values()].filter(
    (plan) =>
      (!setupPlanId || plan.id === setupPlanId) &&
      (plan.routeKind !== "mcp" || plan.runtimeAdapters.includes(runtimeAdapter)) &&
      profileIds.every((id) => plan.capabilities.includes(id)),
  );
  if (setupPlanId) return matches;
  return matches.sort(
    (left, right) =>
      (routePriority[left.routeId] ?? Number.MAX_SAFE_INTEGER) -
        (routePriority[right.routeId] ?? Number.MAX_SAFE_INTEGER) ||
      left.id.localeCompare(right.id),
  );
}

function requireReadOnlyProfile(definition: IntegrationDefinitionRecord, id: string) {
  const profile = definition.capabilityProfiles.find((candidate) => candidate.id === id);
  if (!profile) throw new Error(`Unknown live capability profile: ${id}`);
  if (profile.operations.some((operation) => operation === "write" || operation === "admin")) {
    throw new Error(`Live capability profile requires separate human write approval: ${id}`);
  }
  return profile;
}

function isReadOperation(operation: string): operation is "discover" | "read" | "capture" {
  return operation === "discover" || operation === "read" || operation === "capture";
}

function normalizeScope(scope: Record<string, string> | undefined) {
  const entries = Object.entries(scope ?? {});
  if (entries.length > 32) throw new Error("Live capability resource scope is too large.");
  return Object.fromEntries(
    entries.map(([key, value]) => {
      if (
        !/^[a-z][a-z0-9_.-]{0,63}$/.test(key) ||
        typeof value !== "string" ||
        value.length > 512
      ) {
        throw new Error("Live capability resource scope is invalid.");
      }
      return [key, value];
    }),
  );
}

function assertEnforceableScope(
  definitionId: string,
  config: Record<string, unknown>,
  scope: Record<string, string>,
) {
  if (definitionId === "postgresql") {
    const unsupported = Object.keys(scope).filter((key) => key !== "database");
    if (unsupported.length) {
      throw new Error(`PostgreSQL live scope is not enforceable: ${unsupported.join(", ")}`);
    }
    if (scope.database && scope.database !== String(config.database)) {
      throw new Error("PostgreSQL live scope does not match the configured database.");
    }
    return;
  }
  if (definitionId === "better-stack" && typeof config.teamName === "string") {
    const unsupported = Object.keys(scope).filter((key) => key !== "team");
    if (unsupported.length) {
      throw new Error(`Better Stack live scope is not enforceable: ${unsupported.join(", ")}`);
    }
    if (scope.team && scope.team !== config.teamName.trim()) {
      throw new Error("Better Stack live scope does not match the configured team.");
    }
    return;
  }
  if (Object.keys(scope).length) {
    throw new Error("Resource scopes are not enforced for this live integration yet.");
  }
}

function unique<T>(values: T[]) {
  return [...new Set(values)];
}

function tokenDigest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function grantFromRow(row: Record<string, unknown>): ContextCapabilityGrantRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    hostId: String(row.host_id),
    integrationInstanceId: String(row.integration_instance_id),
    setupPlanId: String(row.setup_plan_id),
    routeKind: String(row.route_kind) as ContextCapabilityGrantRecord["routeKind"],
    capabilityProfileIds: JSON.parse(String(row.capability_profile_ids_json)),
    operations: JSON.parse(String(row.operations_json)),
    resourceScope: JSON.parse(String(row.resource_scope_json)),
    contextMode: String(row.context_mode) as ContextCapabilityGrantRecord["contextMode"],
    state: String(row.state) as ContextCapabilityGrantRecord["state"],
    expiresAt: String(row.expires_at),
    createdAt: String(row.created_at),
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : undefined,
    revokedAt: row.revoked_at ? String(row.revoked_at) : undefined,
  };
}
