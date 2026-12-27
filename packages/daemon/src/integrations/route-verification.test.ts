import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { IntegrationAuthorizationBindingRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createIntegrationAuthorizations } from "./authorizations";
import { createIntegrationCatalog } from "./catalog";
import {
  createIntegrationRouteVerification,
  ROUTE_PUBLICATION_RETRY_REASON,
} from "./route-verification";
import { ManagedCliInventoryDriftError } from "./managed-cli";

const AT = "2026-07-18T10:00:00.000Z";

function harness(
  runPostgres: Parameters<typeof createIntegrationRouteVerification>[0]["runPostgres"],
  options: {
    routeId?: string;
    runManagedPsql?: Parameters<typeof createIntegrationRouteVerification>[0]["runManagedPsql"];
    publishDataConnection?: Parameters<
      typeof createIntegrationRouteVerification
    >[0]["publishDataConnection"];
    recordManagedCliVersionDrift?: Parameters<
      typeof createIntegrationRouteVerification
    >[0]["recordManagedCliVersionDrift"];
    publishMcpDefinition?: Parameters<
      typeof createIntegrationRouteVerification
    >[0]["publishMcpDefinition"];
  } = {},
) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const catalog = createIntegrationCatalog({
    db,
    hostId: "host-1",
    now: () => AT,
    assertLocalWritable: () => undefined,
    inspectManagedCli: (command) => ({
      command,
      executablePath: "/opt/homebrew/bin/psql",
      sha256: "a".repeat(64),
      version: "psql (PostgreSQL) 18.0",
    }),
    inspectMcpBridge: (command) => ({
      command,
      executablePath: "/opt/agent-canvas/agent-canvas-daemon-integration-mcp",
      sha256: "b".repeat(64),
      version: "test",
    }),
  });
  const authorizations = createIntegrationAuthorizations({
    db,
    catalog,
    now: () => AT,
    assertLocalWritable: () => undefined,
  });
  const plan = catalog.proposeSetup({
    objective: "Verify the reporting database",
    definitionId: "postgresql",
    instanceLabel: "Reports DB",
    routeId: options.routeId,
    capabilityProfileIds: ["read-query"],
    config: { host: "db.internal", database: "reports" },
    requestSurface: "agent_mcp_api",
  });
  const requirement = authorizations.createRequest(plan.id).requirements[0];
  const instance = catalog.createInstance({
    definitionId: plan.definitionId,
    label: plan.instanceLabel,
    hostId: plan.hostId,
    config: plan.config,
  });
  let binding: IntegrationAuthorizationBindingRecord = {
    id: "binding-1",
    integrationInstanceId: instance.id,
    requirementId: requirement.id,
    authorizationProfileId: requirement.authorizationProfileId,
    hostId: "host-1",
    state: "pending_verification",
    capabilities: ["read-query"],
    scopes: [],
    subject: {},
    createdAt: AT,
    updatedAt: AT,
  };
  const fulfillment = {
    listBindings: () => [binding],
    readBindingSecret: () => ({ username: "reporter", password: "provider-secret" }),
    recordVerification(
      _id: string,
      result: {
        state: IntegrationAuthorizationBindingRecord["state"];
        reason?: string;
      },
    ) {
      binding = {
        ...binding,
        state: result.state,
        reauthenticationReason: result.reason,
        updatedAt: AT,
      };
      return binding;
    },
  };
  const verification = createIntegrationRouteVerification({
    hostId: "host-1",
    catalog,
    authorizations,
    fulfillment: fulfillment as never,
    now: () => AT,
    runPostgres,
    runManagedPsql: options.runManagedPsql,
    publishDataConnection: options.publishDataConnection,
    recordManagedCliVersionDrift: options.recordManagedCliVersionDrift,
    publishMcpDefinition: options.publishMcpDefinition,
  });
  return {
    verification,
    getBinding: () => binding,
    setBinding: (next: IntegrationAuthorizationBindingRecord) => {
      binding = next;
    },
    instance,
    catalog,
  };
}

function providerHarness({
  definitionId,
  capabilityProfileId,
  config,
  profileId,
  secret,
  verificationOptions,
}: {
  definitionId: "local-files" | "notion" | "linear" | "posthog" | "better-stack";
  capabilityProfileId: string;
  config: Record<string, unknown>;
  profileId: string;
  secret: Record<string, string>;
  verificationOptions: Partial<Parameters<typeof createIntegrationRouteVerification>[0]>;
}) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const catalog = createIntegrationCatalog({
    db,
    hostId: "host-1",
    now: () => AT,
    assertLocalWritable: () => undefined,
    inspectMcpBridge: (command) => ({
      command,
      executablePath: "/opt/agent-canvas/agent-canvas-daemon-integration-mcp",
      sha256: "b".repeat(64),
      version: "test",
    }),
  });
  const authorizations = createIntegrationAuthorizations({
    db,
    catalog,
    now: () => AT,
    assertLocalWritable: () => undefined,
  });
  const plan = catalog.proposeSetup({
    objective: `Verify ${definitionId}`,
    definitionId,
    instanceLabel: `Test ${definitionId}`,
    capabilityProfileIds: [capabilityProfileId],
    config,
    requestSurface: "agent_mcp_api",
  });
  const requirement = authorizations.createRequest(plan.id).requirements[0];
  const instance = catalog.createInstance({
    definitionId,
    label: plan.instanceLabel,
    config: plan.config,
  });
  let binding: IntegrationAuthorizationBindingRecord = {
    id: `binding-${definitionId}`,
    integrationInstanceId: instance.id,
    requirementId: requirement.id,
    authorizationProfileId: profileId,
    hostId: "host-1",
    state: "pending_verification",
    capabilities: [capabilityProfileId],
    scopes: [],
    subject: {},
    createdAt: AT,
    updatedAt: AT,
  };
  const verification = createIntegrationRouteVerification({
    hostId: "host-1",
    catalog,
    authorizations,
    fulfillment: {
      listBindings: () => [binding],
      readBindingSecret: async () => secret,
      recordVerification: (_id, result) => {
        binding = { ...binding, state: result.state, updatedAt: AT };
        return binding;
      },
    },
    now: () => AT,
    ...verificationOptions,
  });
  return { verification, instance, secret, binding: () => binding };
}

describe("integration native route verification", () => {
  test("verifies and publishes the exact human-approved local-files root without a secret", async () => {
    const roots: string[] = [];
    const published: unknown[][] = [];
    const state = providerHarness({
      definitionId: "local-files",
      capabilityProfileId: "capture",
      config: { rootPath: "/workspace/project-link" },
      profileId: "ambient-filesystem",
      secret: {},
      verificationOptions: {
        verifyLocalFiles: async (rootPath) => {
          roots.push(rootPath);
          return "/private/project";
        },
        publishDataConnection: (...args) => {
          published.push(args);
          return args[0];
        },
      },
    });

    const result = await state.verification.verify(state.instance.id);

    expect(result).toMatchObject({
      routeId: "native-files",
      routeKind: "native",
      status: "active",
      detail: "Approved local-files root is reachable.",
    });
    expect(roots).toEqual(["/workspace/project-link"]);
    expect(published[0]).toEqual([
      expect.objectContaining({
        id: state.instance.id,
        kind: "local-files",
        config: {
          root: "/private/project",
          approvedRootInput: "/workspace/project-link",
        },
      }),
      state.instance.id,
      "binding-local-files",
    ]);
    expect(published[0][0]).not.toHaveProperty("credentialBindingRef");
    expect(state.binding().state).toBe("active");
  });

  test("activates a PostgreSQL binding only after a bounded provider check", async () => {
    const calls: unknown[][] = [];
    const state = harness(async (...args) => {
      calls.push(args);
      return { rows: [{ agent_canvas_health: 1 }] };
    });

    const result = await state.verification.verify(state.instance.id);

    expect(result).toEqual({
      instanceId: state.instance.id,
      routeId: "native-postgresql",
      routeKind: "native",
      status: "active",
      bindingIds: ["binding-1"],
      detail: "Read-only PostgreSQL authentication succeeded.",
      verifiedAt: AT,
    });
    expect(state.getBinding().state).toBe("active");
    expect(calls[0][1]).toBe("provider-secret");
    expect(calls[0][2]).toBe("SELECT 1 AS agent_canvas_health");
    expect(JSON.stringify(result)).not.toContain("provider-secret");
    expect(JSON.stringify(result)).not.toContain("reporter");
  });

  test("marks the binding invalid and returns a redacted provider failure", async () => {
    const state = harness(async () => {
      throw new Error("password provider-secret rejected for reporter");
    });

    await expect(state.verification.verify(state.instance.id)).rejects.toThrow(
      "PostgreSQL route verification failed",
    );
    expect(state.getBinding().state).toBe("invalid");
  });

  test("refuses to send an existing credential to configuration changed after authorization", async () => {
    let calls = 0;
    const state = harness(async () => {
      calls += 1;
      return { rows: [] };
    });
    state.catalog.updateInstance(state.instance.id, {
      config: { host: "different.internal", database: "reports" },
    });

    await expect(state.verification.verify(state.instance.id)).rejects.toThrow("incompatible");
    expect(calls).toBe(0);
  });

  test("refuses a binding for a profile that is not the selected route requirement", async () => {
    let calls = 0;
    const state = harness(async () => {
      calls += 1;
      return { rows: [] };
    });
    state.setBinding({
      ...state.getBinding(),
      authorizationProfileId: "unexpected-profile",
    });

    await expect(state.verification.verify(state.instance.id)).rejects.toThrow(
      "do not exactly match",
    );
    expect(calls).toBe(0);
  });

  test("verifies the managed psql route and publishes a route-bound capture connection", async () => {
    const calls: unknown[][] = [];
    const published: unknown[][] = [];
    const state = harness(async () => ({ rows: [] }), {
      routeId: "psql-cli",
      runManagedPsql: async (...args) => {
        calls.push(args);
        return { executable: "/opt/homebrew/bin/psql", version: "psql (PostgreSQL) 18.0" };
      },
      publishDataConnection: (...args) => {
        published.push(args);
        return args[0];
      },
    });

    const result = await state.verification.verify(state.instance.id);

    expect(result).toMatchObject({
      routeId: "psql-cli",
      routeKind: "managed_cli",
      status: "active",
      detail: "Managed psql (PostgreSQL) 18.0 authentication succeeded.",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toEqual({ username: "reporter", password: "provider-secret" });
    expect(calls[0][2]).toMatchObject({
      executablePath: "/opt/homebrew/bin/psql",
      sha256: "a".repeat(64),
    });
    expect(published).toHaveLength(1);
    expect(published[0][0]).toMatchObject({
      kind: "postgresql",
      config: {
        integrationAccessRoute: "managed_cli",
        integrationRouteInventory: {
          command: "psql",
          executablePath: "/opt/homebrew/bin/psql",
          sha256: "a".repeat(64),
          version: "psql (PostgreSQL) 18.0",
        },
      },
      credentialBindingRef: "integration-binding:binding-1",
    });
    expect(JSON.stringify(result)).not.toContain("provider-secret");
  });

  test("records managed CLI inventory drift instead of treating it as an ordinary provider error", async () => {
    const drifted: string[] = [];
    const state = harness(async () => ({ rows: [] }), {
      routeId: "psql-cli",
      runManagedPsql: async () => {
        throw new ManagedCliInventoryDriftError();
      },
      recordManagedCliVersionDrift: (setupPlanId) => drifted.push(setupPlanId),
    });

    await expect(state.verification.verify(state.instance.id)).rejects.toThrow(
      "PostgreSQL route verification failed",
    );
    expect(drifted).toEqual([state.catalog.listSetupPlans()[0].id]);
    expect(state.getBinding().state).toBe("invalid");
  });

  test("publishes one credential-free MCP definition for session grants across both adapters", async () => {
    const activations: unknown[][] = [];
    const state = harness(async () => ({ rows: [{ agent_canvas_health: 1 }] }), {
      routeId: "mcp-postgresql",
      publishMcpDefinition: async (...args) => {
        activations.push(args);
        return { detail: "MCP bridge activated for claude and codex; restart may be required." };
      },
    });

    const result = await state.verification.verify(state.instance.id);

    expect(result).toMatchObject({
      routeId: "mcp-postgresql",
      routeKind: "mcp",
      status: "active",
      detail: "MCP bridge activated for claude and codex; restart may be required.",
    });
    expect(activations).toHaveLength(1);
    expect(activations[0][1]).toMatchObject({
      runtimeAdapters: ["claude", "codex"],
      activationScope: "global",
    });
    expect(activations[0][2]).toMatchObject({
      sha256: "b".repeat(64),
      executablePath: "/opt/agent-canvas/agent-canvas-daemon-integration-mcp",
    });
  });

  test("keeps publication failures retryable and recovers legacy publication-only invalid state", async () => {
    let failPublication = true;
    const state = harness(async () => ({ rows: [{ agent_canvas_health: 1 }] }), {
      routeId: "mcp-postgresql",
      publishMcpDefinition: async () => {
        if (failPublication) throw new Error("temporary publication failure");
        return { detail: "MCP publication recovered." };
      },
    });

    await expect(state.verification.verify(state.instance.id)).rejects.toThrow(
      "route publication failed",
    );
    expect(state.getBinding()).toMatchObject({
      state: "pending_verification",
      reauthenticationReason: ROUTE_PUBLICATION_RETRY_REASON,
    });

    state.setBinding({
      ...state.getBinding(),
      state: "invalid",
      reauthenticationReason: ROUTE_PUBLICATION_RETRY_REASON,
    });
    failPublication = false;
    await expect(state.verification.verify(state.instance.id)).resolves.toMatchObject({
      status: "active",
      detail: "MCP publication recovered.",
    });
    expect(state.getBinding().state).toBe("active");
  });

  test("verifies Notion through a bounded search and clears the in-memory token", async () => {
    const calls: unknown[] = [];
    const state = providerHarness({
      definitionId: "notion",
      capabilityProfileId: "read-content",
      config: {},
      profileId: "integration-token",
      secret: { token: "notion-test-token" },
      verificationOptions: {
        notionTransport: {
          search: async (...args) => {
            calls.push(args);
            return { results: [], has_more: false };
          },
        },
      },
    });

    const result = await state.verification.verify(state.instance.id);

    expect(result.detail).toBe("Notion search access succeeded.");
    expect(calls).toHaveLength(1);
    expect(state.binding().state).toBe("active");
    expect(state.secret.token).toBe("");
  });

  test("verifies Linear through the viewer query", async () => {
    const calls: unknown[] = [];
    const state = providerHarness({
      definitionId: "linear",
      capabilityProfileId: "read-content",
      config: {},
      profileId: "integration-token",
      secret: { token: "linear-test-token" },
      verificationOptions: {
        linearTransport: {
          viewer: async (...args) => {
            calls.push(args);
            return { id: "viewer-1" };
          },
        },
      },
    });

    const result = await state.verification.verify(state.instance.id);

    expect(result.detail).toBe("Linear viewer access succeeded.");
    expect(calls).toHaveLength(1);
    expect(state.binding().state).toBe("active");
  });

  test("verifies PostHog with a bounded read query", async () => {
    const calls: unknown[][] = [];
    const published: unknown[][] = [];
    const state = providerHarness({
      definitionId: "posthog",
      capabilityProfileId: "read-analytics",
      config: { projectId: "project-1" },
      profileId: "project-api-key",
      secret: { api_key: "posthog-test-key" },
      verificationOptions: {
        runPostHog: async (...args) => {
          calls.push(args);
          return { rows: [[1]], columns: ["agent_canvas_health"] };
        },
        publishDataConnection: (...args) => {
          published.push(args);
          return args[0];
        },
      },
    });

    const result = await state.verification.verify(state.instance.id);

    expect(result.detail).toBe("PostHog read query succeeded.");
    expect(calls[0][2]).toBe("SELECT 1 AS agent_canvas_health");
    expect(calls[0][3]).toMatchObject({ rowLimit: 1, timeoutMs: 5_000 });
    expect(published).toHaveLength(1);
    expect(published[0][0]).toMatchObject({
      id: state.instance.id,
      kind: "posthog",
      config: { baseUrl: "https://us.posthog.com", projectId: "project-1" },
    });
    expect(published[0][1]).toBe(state.instance.id);
    expect(published[0][2]).toBe("binding-posthog");
  });

  test("verifies Better Stack Logs with scoped SQL credentials", async () => {
    const calls: unknown[][] = [];
    const state = providerHarness({
      definitionId: "better-stack",
      capabilityProfileId: "read-logs",
      config: { logsEndpoint: "https://example.betterstackdata.com" },
      profileId: "logs-sql-readonly",
      secret: { username: "source-user", password: "source-password" },
      verificationOptions: {
        runBetterStack: async (...args) => {
          calls.push(args);
          return { rows: [[1]], columns: ["agent_canvas_health"] };
        },
      },
    });

    const result = await state.verification.verify(state.instance.id);

    expect(result.detail).toBe("Better Stack Logs read query succeeded.");
    expect(calls[0][0]).toMatchObject({
      kind: "better-stack",
      config: { endpoint: "https://example.betterstackdata.com", username: "source-user" },
    });
    expect(calls[0][1]).toBe("source-password");
    expect(JSON.stringify(result)).not.toContain("source-password");
  });

  test("verifies and publishes team-bound Better Stack Uptime through the MCP route", async () => {
    const calls: unknown[][] = [];
    const publishedConnections: unknown[][] = [];
    const publishedMcp: unknown[][] = [];
    const state = providerHarness({
      definitionId: "better-stack",
      capabilityProfileId: "read-uptime",
      config: { teamName: "Product" },
      profileId: "team-uptime-token",
      secret: { token: "team-uptime-secret" },
      verificationOptions: {
        uptimeTransport: {
          list: async (...args) => {
            calls.push(args);
            return { page: 1, items: [] };
          },
        },
        publishDataConnection: (...args) => {
          publishedConnections.push(args);
          return args[0];
        },
        publishMcpDefinition: async (...args) => {
          publishedMcp.push(args);
          return { detail: "Uptime MCP activated for claude and codex." };
        },
      },
    });

    const result = await state.verification.verify(state.instance.id);

    expect(result).toMatchObject({
      routeId: "mcp-better-stack-uptime",
      routeKind: "mcp",
      status: "active",
      detail: "Uptime MCP activated for claude and codex.",
    });
    expect(calls[0]?.slice(0, 3)).toEqual([
      "team-uptime-secret",
      "Product",
      { resource: "monitors", page: 1 },
    ]);
    expect(publishedConnections[0]?.[0]).toMatchObject({
      kind: "better-stack",
      config: {
        accessMode: "uptime",
        apiBaseUrl: "https://uptime.betterstack.com",
        teamName: "Product",
      },
    });
    expect(publishedMcp).toHaveLength(1);
    expect(JSON.stringify([result, publishedConnections, publishedMcp])).not.toContain(
      "team-uptime-secret",
    );
  });
});
