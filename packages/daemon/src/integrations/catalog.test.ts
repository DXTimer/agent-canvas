import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { initializeDaemonDatabase } from "../db/schema";
import { runMigrations } from "../db/migrations";
import {
  createIntegrationCatalog,
  validateIntegrationDefinition,
  validateNonSecretConfig,
} from "./catalog";
import { BUILT_IN_INTEGRATION_DEFINITIONS } from "./definitions";
import { handleIntegrationHttpRoute } from "./http-routes";
import { createIntegrationAuthorizations } from "./authorizations";
import { installationPlanDigest } from "./managed-cli-installation";

const AT = "2026-07-17T10:00:00.000Z";
const fulfillmentStub = { listBindings: () => [] } as never;
const routeVerificationStub = { verify: async () => ({}) } as never;

function harness() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const writes: string[] = [];
  const catalog = createIntegrationCatalog({
    db,
    hostId: "host-1",
    now: () => AT,
    assertLocalWritable: (action) => writes.push(action),
    inspectManagedCli: (command) => ({
      command,
      executablePath: "/usr/local/bin/psql",
      sha256: "a".repeat(64),
      version: "psql (PostgreSQL) 18.0",
    }),
  });
  const authorizations = createIntegrationAuthorizations({
    db,
    catalog,
    now: () => AT,
    assertLocalWritable: (action) => writes.push(action),
  });
  return { db, catalog, authorizations, writes };
}

function fakeRequest(method: string, body?: unknown, remoteAddress = "127.0.0.1"): IncomingMessage {
  const encoded = body === undefined ? undefined : JSON.stringify(body);
  return {
    method,
    headers: {},
    socket: { remoteAddress },
    async *[Symbol.asyncIterator]() {
      if (encoded !== undefined) yield Buffer.from(encoded);
    },
  } as unknown as IncomingMessage;
}

function fakeResponse() {
  const captured = { status: 0, body: "", response: undefined as unknown as ServerResponse };
  const response = {
    writeHead(status: number) {
      captured.status = status;
      return response;
    },
    end(body: string) {
      captured.body = body;
    },
  } as unknown as ServerResponse;
  captured.response = response;
  return captured;
}

describe("integration catalog", () => {
  test("seeds credential-free built-ins with structured schemas and route profiles", () => {
    const { catalog } = harness();
    const definitions = catalog.listDefinitions();

    expect(definitions.map((definition) => definition.id)).toEqual([
      "better-stack",
      "github",
      "linear",
      "local-files",
      "notion",
      "posthog",
      "postgresql",
    ]);
    expect(
      definitions.every((definition) => definition.configSchema.additionalProperties === false),
    ).toBe(true);
    expect(JSON.stringify(definitions)).not.toMatch(/"(?:password|token|api_key)"\s*:\s*"[^"}]+"/i);
    expect(catalog.getDefinition("postgresql")?.routes.map((route) => route.kind)).toEqual([
      "native",
      "mcp",
      "managed_cli",
    ]);
  });

  test("migrates a pre-catalog database without losing existing state", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    db.exec(`
      INSERT INTO canvases (id, title, created_at, updated_at) VALUES
        ('canvas-before-catalog', 'Existing', '${AT}', '${AT}');
      DROP TABLE integration_setup_plans;
      DROP TABLE integration_instances;
      DROP TABLE integration_definitions;
    `);

    db.exec("DELETE FROM schema_migrations WHERE id = '0021-integration-and-human-control-tables'");
    runMigrations(db);
    const catalog = createIntegrationCatalog({
      db,
      hostId: "host-1",
      now: () => AT,
      assertLocalWritable: () => undefined,
    });

    expect(catalog.listDefinitions()).toHaveLength(7);
    expect(
      db.prepare("SELECT title FROM canvases WHERE id = ?").get("canvas-before-catalog"),
    ).toEqual({
      title: "Existing",
    });
  });

  test("round-trips an instance and preserves explicit legacy overlays", () => {
    const { catalog, writes } = harness();
    const created = catalog.createInstance({
      id: "analytics-db",
      definitionId: "postgresql",
      label: "Analytics DB",
      config: {
        host: "db.internal",
        database: "analytics",
        port: 5432,
        sslMode: "require",
      },
      legacyResourceRefs: [{ kind: "data_connection", id: "old-connection" }],
    });

    expect(created).toEqual({
      id: "analytics-db",
      definitionId: "postgresql",
      definitionVersion: 3,
      label: "Analytics DB",
      hostId: "host-1",
      config: {
        host: "db.internal",
        database: "analytics",
        port: 5432,
        sslMode: "require",
      },
      legacyResourceRefs: [{ kind: "data_connection", id: "old-connection" }],
      status: "configured",
      createdAt: AT,
      updatedAt: AT,
    });
    expect(catalog.getInstance(created.id)).toEqual(created);
    expect(catalog.updateInstance(created.id, { label: "Warehouse", status: "disabled" })).toEqual({
      ...created,
      label: "Warehouse",
      status: "disabled",
    });
    expect(writes).toEqual(["Create integration instance", "Update integration instance"]);
  });

  test("configuration changes force existing bindings back through authorization", () => {
    const { db, catalog } = harness();
    const instance = catalog.createInstance({
      definitionId: "postgresql",
      label: "Reports DB",
      config: { host: "db.internal", database: "reports" },
    });
    db.prepare(
      `INSERT INTO integration_authorization_bindings (
        id, integration_instance_id, requirement_id, authorization_profile_id,
        host_id, state, capabilities_json, scopes_json, subject_json,
        secret_ref, issued_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'active', '[]', '[]', '{}', ?, ?, ?, ?)`,
    ).run(
      "binding-1",
      instance.id,
      "requirement-1",
      "database-readonly",
      "host-1",
      "keychain:v1:host-1:00000000-0000-0000-0000-000000000000",
      AT,
      AT,
      AT,
    );

    catalog.updateInstance(instance.id, {
      config: { host: "different.internal", database: "reports" },
    });

    expect(
      db
        .prepare(
          "SELECT state, reauthentication_reason FROM integration_authorization_bindings WHERE id = ?",
        )
        .get("binding-1"),
    ).toEqual({
      state: "needs_reauthentication",
      reauthentication_reason: "Non-secret integration configuration changed.",
    });
  });

  test("fails stale definition instances closed until their config is migrated", () => {
    const { db, catalog } = harness();
    db.prepare("UPDATE integration_definitions SET version = 1 WHERE id = 'notion'").run();
    const instance = catalog.createInstance({
      definitionId: "notion",
      label: "Product Notion",
      config: {},
    });
    db.prepare(
      `INSERT INTO integration_authorization_bindings (
        id, integration_instance_id, requirement_id, authorization_profile_id,
        host_id, state, capabilities_json, scopes_json, subject_json,
        secret_ref, issued_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'active', '[]', '[]', '{}', ?, ?, ?, ?)`,
    ).run(
      "binding-notion-v1",
      instance.id,
      "requirement-notion-v1",
      "integration-token",
      "host-1",
      "keychain:v1:host-1:11111111-1111-1111-1111-111111111111",
      AT,
      AT,
      AT,
    );

    const restarted = createIntegrationCatalog({
      db,
      hostId: "host-1",
      now: () => AT,
      assertLocalWritable: () => undefined,
    });

    expect(restarted.getInstance(instance.id)?.status).toBe("error");
    expect(restarted.getInstance(instance.id)?.definitionVersion).toBe(1);
    expect(
      db
        .prepare("SELECT state FROM integration_authorization_bindings WHERE id = ?")
        .get("binding-notion-v1"),
    ).toEqual({ state: "needs_reauthentication" });
    expect(restarted.updateInstance(instance.id, { config: {} })).toMatchObject({
      definitionVersion: 2,
      status: "configured",
      config: { apiBaseUrl: "https://api.notion.com" },
    });
  });

  test("proposes native, MCP, and managed CLI routes without credential values", () => {
    const { catalog } = harness();
    const native = catalog.proposeSetup({
      objective: "Capture a read-only database report",
      definitionId: "postgresql",
      instanceLabel: "Reports DB",
      capabilityProfileIds: ["read-query"],
      config: { host: "localhost", database: "reports" },
      requestSurface: "agent_mcp_api",
    });
    const mcp = catalog.proposeSetup({
      objective: "Let both harnesses read project issues",
      definitionId: "linear",
      instanceLabel: "Product Linear",
      routeKind: "mcp",
      capabilityProfileIds: ["read-content"],
      config: {},
      requestSurface: "control_form",
    });
    const cli = catalog.proposeSetup({
      objective: "Use a managed read-only SQL client",
      definitionId: "postgresql",
      instanceLabel: "CLI Reports DB",
      routeId: "psql-cli",
      capabilityProfileIds: ["read-query"],
      config: { host: "localhost", database: "reports" },
      requestSurface: "human_cli",
    });

    expect(native.routeKind).toBe("native");
    expect(native.config).toEqual({
      host: "localhost",
      database: "reports",
      port: 5432,
      sslMode: "require",
    });
    expect(native.blockers).toEqual(["human_authorization_required"]);
    expect(mcp.routeKind).toBe("mcp");
    expect(mcp.runtimeAdapters).toEqual(["claude", "codex"]);
    expect(mcp.activationScope).toBe("global");
    expect(mcp.blockers).toEqual(["route_not_implemented", "human_authorization_required"]);
    expect(cli.routeKind).toBe("managed_cli");
    expect(cli.blockers).toEqual(["human_authorization_required"]);
    expect(cli.routeInventory).toEqual({
      command: "psql",
      executablePath: "/usr/local/bin/psql",
      sha256: "a".repeat(64),
      version: "psql (PostgreSQL) 18.0",
    });
    expect(catalog.listSetupPlans()).toHaveLength(3);
  });

  test("records an exact digest-bound installation and rollback proposal when psql is missing", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const installerInventory = {
      command: "brew",
      executablePath: "/opt/homebrew/bin/brew",
      sha256: "b".repeat(64),
      version: "Homebrew 4.6.0",
    };
    const proposal = {
      command: "psql",
      manager: "homebrew" as const,
      packageName: "postgresql@17",
      requestedVersion: "17",
      installerInventory,
      installArgs: ["install", "postgresql@17"],
      rollbackArgs: ["uninstall", "postgresql@17"],
      executableCandidates: [
        "/opt/homebrew/opt/postgresql@17/bin/psql",
        "/usr/local/opt/postgresql@17/bin/psql",
      ],
      expectedVersionPattern: "^psql \\(PostgreSQL\\) 17(?:\\.[0-9]+){0,2}(?:\\s.*)?$",
    };
    const catalog = createIntegrationCatalog({
      db,
      hostId: "host-1",
      now: () => AT,
      assertLocalWritable: () => undefined,
      inspectManagedCli: () => {
        throw new Error("psql missing");
      },
      proposeManagedCliInstallation: () => ({
        ...proposal,
        planDigest: installationPlanDigest(proposal),
      }),
    });

    const plan = catalog.proposeSetup({
      objective: "Install and use a reviewed SQL client",
      definitionId: "postgresql",
      instanceLabel: "Installable reports DB",
      routeId: "psql-cli",
      capabilityProfileIds: ["read-query"],
      config: { host: "localhost", database: "reports" },
      requestSurface: "agent_mcp_api",
    });

    expect(plan.blockers).toEqual(["software_missing", "human_authorization_required"]);
    expect(plan.managedCliInstallation).toEqual({
      ...proposal,
      planDigest: installationPlanDigest(proposal),
    });
    expect(catalog.getSetupPlan(plan.id)?.managedCliInstallation).toEqual(
      plan.managedCliInstallation,
    );
    expect(JSON.stringify(plan)).not.toMatch(/password|provider-secret/i);
  });

  test("fails closed instead of mislabeling a local credential as remote", () => {
    const { catalog } = harness();
    expect(() =>
      catalog.proposeSetup({
        objective: "Read a database through another host",
        definitionId: "postgresql",
        instanceLabel: "Remote DB",
        hostId: "host-2",
        capabilityProfileIds: ["read-query"],
        config: { host: "db.internal", database: "reports" },
        requestSurface: "agent_mcp_api",
      }),
    ).toThrow("must be proposed on their target host");
    expect(() =>
      catalog.createInstance({
        definitionId: "postgresql",
        label: "Remote DB",
        hostId: "host-2",
        config: { host: "db.internal", database: "reports" },
      }),
    ).toThrow("credential-owning host");
  });

  test("keeps Better Stack broad global authority out of ordinary read plans", () => {
    const { catalog } = harness();
    const logs = catalog.proposeSetup({
      objective: "Read recent application logs",
      definitionId: "better-stack",
      instanceLabel: "Production logs",
      capabilityProfileIds: ["read-logs"],
      config: { logsEndpoint: "https://example.betterstackdata.com" },
      requestSurface: "agent_mcp_api",
    });
    const uptime = catalog.proposeSetup({
      objective: "Read team uptime monitors",
      definitionId: "better-stack",
      instanceLabel: "Product uptime",
      capabilityProfileIds: ["read-uptime"],
      config: { teamName: "Product" },
      requestSurface: "agent_mcp_api",
    });

    expect(logs.authorizationProfileIds).toEqual(["logs-sql-readonly"]);
    expect(uptime.authorizationProfileIds).toEqual(["team-uptime-token"]);
    expect(uptime.routeId).toBe("mcp-better-stack-uptime");
    expect(uptime.routeKind).toBe("mcp");
    expect(logs.authorizationProfileIds).not.toContain("global-api-token");
    expect(uptime.authorizationProfileIds).not.toContain("global-api-token");
  });

  test("rejects Better Stack authorization plans before route-specific config is usable", () => {
    const { catalog } = harness();
    expect(() =>
      catalog.proposeSetup({
        objective: "Read logs without a source endpoint",
        definitionId: "better-stack",
        instanceLabel: "Broken logs",
        capabilityProfileIds: ["read-logs"],
        config: {},
        requestSurface: "agent_mcp_api",
      }),
    ).toThrow("require a SQL endpoint");
    expect(() =>
      catalog.proposeSetup({
        objective: "Read uptime without choosing a team",
        definitionId: "better-stack",
        instanceLabel: "Broken uptime",
        capabilityProfileIds: ["read-uptime"],
        config: {},
        requestSurface: "agent_mcp_api",
      }),
    ).toThrow("require an exact team name");
  });

  test("fails closed on unknown, malformed, or secret-bearing config", () => {
    const schema = harness().catalog.getDefinition("postgresql")!.configSchema;

    expect(() => validateNonSecretConfig(schema, { database: "reports" })).toThrow(
      "field host is required",
    );
    expect(() =>
      validateNonSecretConfig(schema, {
        host: "localhost",
        database: "reports",
        apiToken: "not-allowed",
      }),
    ).toThrow("Secret-like field apiToken");
    expect(() =>
      validateNonSecretConfig(schema, {
        host: "sk-this-looks-like-a-token",
        database: "reports",
      }),
    ).toThrow("Secret-like value");
    expect(() =>
      validateNonSecretConfig(schema, {
        host: "postgres://user:password@db.internal",
        database: "reports",
      }),
    ).toThrow("Credentials are not allowed");
    expect(() =>
      validateNonSecretConfig(schema, {
        host: "localhost",
        database: "reports",
        port: 70000,
      }),
    ).toThrow("exceeds its maximum");
    const notionSchema = harness().catalog.getDefinition("notion")!.configSchema;
    expect(() => validateNonSecretConfig(notionSchema, { apiBaseUrl: "not a URL" })).toThrow(
      "is not an allowed value",
    );
    expect(() =>
      validateNonSecretConfig(notionSchema, { apiBaseUrl: "https://notion-proxy.example" }),
    ).toThrow("is not an allowed value");
  });

  test("rejects a route that does not cover every requested capability", () => {
    const { catalog } = harness();
    expect(() =>
      catalog.proposeSetup({
        objective: "Use a route that does not exist",
        definitionId: "better-stack",
        instanceLabel: "Everything",
        routeId: "native-better-stack-logs",
        capabilityProfileIds: ["read-logs", "read-uptime"],
        config: {},
        requestSurface: "agent_mcp_api",
      }),
    ).toThrow("No route");
  });

  test("rejects inconsistent route authorization and secret-bearing schemas", () => {
    const postgresql = BUILT_IN_INTEGRATION_DEFINITIONS.find(
      (definition) => definition.id === "postgresql",
    )!;
    const missingRouteAuthorization = structuredClone(postgresql);
    missingRouteAuthorization.routes[0].authorizationProfileIds = [];
    expect(() => validateIntegrationDefinition(missingRouteAuthorization)).toThrow(
      "omits authorization profile database-readonly",
    );

    const secretSchema = structuredClone(postgresql);
    secretSchema.configSchema.properties.apiToken = { type: "string", title: "API token" };
    expect(() => validateIntegrationDefinition(secretSchema)).toThrow(
      "Secret-like config schema field apiToken",
    );
  });
});

describe("integration HTTP routes", () => {
  test("cancels only the human CLI request that owns the supplied handle", async () => {
    const { catalog, authorizations } = harness();
    const plan = catalog.proposeSetup({
      objective: "Read project issues",
      definitionId: "linear",
      instanceLabel: "CLI Linear",
      routeKind: "native",
      capabilityProfileIds: ["read-content"],
      config: {},
      requestSurface: "human_cli",
    });
    const cancelHandle = "c".repeat(43);
    const created = fakeResponse();
    await handleIntegrationHttpRoute({
      request: fakeRequest("POST", {
        setupPlanId: plan.id,
        cancelHandleDigest: createHash("sha256").update(cancelHandle).digest("hex"),
      }),
      response: created.response,
      url: new URL("http://local/api/integration-authorization-requests"),
      catalog,
      authorizations,
      fulfillment: fulfillmentStub,
      routeVerification: routeVerificationStub,
    });
    const requestId = JSON.parse(created.body).request.id as string;
    expect(JSON.parse(created.body).cancelHandleAccepted).toBe(true);

    await expect(
      handleIntegrationHttpRoute({
        request: fakeRequest("POST", { cancelHandle: "d".repeat(43) }),
        response: fakeResponse().response,
        url: new URL(`http://local/api/integration-authorization-requests/${requestId}/cancel`),
        catalog,
        authorizations,
        fulfillment: fulfillmentStub,
        routeVerification: routeVerificationStub,
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(authorizations.getRequest(requestId)?.state).toBe("awaiting_user");

    const cancelled = fakeResponse();
    expect(
      await handleIntegrationHttpRoute({
        request: fakeRequest("POST", { cancelHandle }),
        response: cancelled.response,
        url: new URL(`http://local/api/integration-authorization-requests/${requestId}/cancel`),
        catalog,
        authorizations,
        fulfillment: fulfillmentStub,
        routeVerification: routeVerificationStub,
      }),
    ).toBe(true);
    expect(JSON.parse(cancelled.body)).toMatchObject({ id: requestId, state: "cancelled" });
  });

  test("serves the agent-readable catalog and persists a setup proposal", async () => {
    const { catalog, authorizations } = harness();
    const get = fakeResponse();
    expect(
      await handleIntegrationHttpRoute({
        request: fakeRequest("GET"),
        response: get.response,
        url: new URL("http://local/api/integrations"),
        catalog,
        authorizations,
        fulfillment: fulfillmentStub,
        routeVerification: routeVerificationStub,
      }),
    ).toBe(true);
    expect(get.status).toBe(200);
    expect(JSON.parse(get.body).definitions).toHaveLength(7);

    const post = fakeResponse();
    expect(
      await handleIntegrationHttpRoute({
        request: fakeRequest("POST", {
          objective: "Read project issues",
          definitionId: "linear",
          instanceLabel: "Product Linear",
          routeKind: "native",
          capabilityProfileIds: ["read-content"],
          config: {},
          requestSurface: "agent_mcp_api",
        }),
        response: post.response,
        url: new URL("http://local/api/integration-setup-plans"),
        catalog,
        authorizations,
        fulfillment: fulfillmentStub,
        routeVerification: routeVerificationStub,
      }),
    ).toBe(true);
    expect(post.status).toBe(201);
    expect(JSON.parse(post.body).routeId).toBe("native-linear");

    const authorization = fakeResponse();
    expect(
      await handleIntegrationHttpRoute({
        request: fakeRequest("POST", { setupPlanId: JSON.parse(post.body).id }),
        response: authorization.response,
        url: new URL("http://local/api/integration-authorization-requests"),
        catalog,
        authorizations,
        fulfillment: fulfillmentStub,
        routeVerification: routeVerificationStub,
      }),
    ).toBe(true);
    expect(authorization.status).toBe(201);
    expect(JSON.parse(authorization.body).request.state).toBe("awaiting_user");
    expect(JSON.stringify(JSON.parse(authorization.body).requirements)).not.toContain(
      "secretValue",
    );
  });

  test("maps invalid setup input to a client error", async () => {
    const { catalog, authorizations } = harness();
    await expect(
      handleIntegrationHttpRoute({
        request: fakeRequest("POST", {
          objective: "Read project issues",
          definitionId: "linear",
          instanceLabel: "Product Linear",
          routeKind: "mcp",
          capabilityProfileIds: ["read-content"],
          config: { apiToken: "must-not-be-here" },
          requestSurface: "agent_mcp_api",
        }),
        response: fakeResponse().response,
        url: new URL("http://local/api/integration-setup-plans"),
        catalog,
        authorizations,
        fulfillment: fulfillmentStub,
        routeVerification: routeVerificationStub,
      }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
