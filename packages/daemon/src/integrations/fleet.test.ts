import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { HostRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createIntegrationAuthorizations } from "./authorizations";
import { createIntegrationCatalog } from "./catalog";
import { createFleetIntegrations } from "./fleet";

const AT = "2026-07-18T02:00:00.000Z";

function integrationNode(hostId: string) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const catalog = createIntegrationCatalog({
    db,
    hostId,
    now: () => AT,
    assertLocalWritable: () => undefined,
  });
  const authorizations = createIntegrationAuthorizations({
    db,
    catalog,
    now: () => AT,
    assertLocalWritable: () => undefined,
  });
  return { db, catalog, authorizations };
}

describe("fleet integration orchestration", () => {
  test("creates plan and authorization only on the credential host", async () => {
    const main = integrationNode("main-host");
    const connector = integrationNode("connector-host");
    const connectorHost: HostRecord = {
      id: "connector-host",
      name: "Connector",
      address: "https://connector.example.test:7443",
      daemonVersion: "test",
      capabilities: [],
      lastSeen: AT,
      status: "online",
      reachableVia: "tailscale",
    };
    const sentBodies: unknown[] = [];
    const fleet = createFleetIntegrations({
      localHostId: "main-host",
      catalog: main.catalog,
      authorizations: main.authorizations,
      fulfillment: { listBindings: () => [] } as never,
      routeVerification: { verify: async () => ({}) } as never,
      listHosts: () => [connectorHost],
      assertHostWritable: () => undefined,
      fetchSignedJson: async <T>(
        _host: HostRecord,
        input: string,
        _timeout?: number,
        init?: RequestInit,
      ) => {
        const url = new URL(input);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (body) sentBodies.push(body);
        if (init?.method === "POST" && url.pathname === "/api/integration-setup-plans") {
          return connector.catalog.proposeSetup(body) as T;
        }
        if (init?.method === "POST" && url.pathname === "/api/integration-authorization-requests") {
          return connector.authorizations.createRequest(body.setupPlanId) as T;
        }
        if (url.pathname === "/api/integration-authorization-requests") {
          return connector.authorizations.listRequests() as T;
        }
        throw new Error(
          `Unexpected signed fleet request: ${init?.method ?? "GET"} ${url.pathname}`,
        );
      },
    });

    const plan = await fleet.proposeSetup({
      objective: "Capture a bounded report on the connector host",
      definitionId: "postgresql",
      instanceLabel: "Remote reports DB",
      hostId: "connector-host",
      capabilityProfileIds: ["read-query"],
      config: { host: "db.internal", database: "reports" },
      requestSurface: "agent_mcp_api",
    });
    const authorization = await fleet.requestAuthorization(plan.id, plan.hostId);

    expect(plan.hostId).toBe("connector-host");
    expect(authorization.request.state).toBe("awaiting_user");
    expect(main.catalog.listSetupPlans()).toEqual([]);
    expect(main.authorizations.listRequests()).toEqual([]);
    expect(connector.catalog.listSetupPlans()).toEqual([plan]);
    expect(connector.authorizations.listRequests()).toEqual([authorization.request]);
    expect(
      connector.db.prepare("SELECT COUNT(*) AS count FROM credential_broker_entries").get(),
    ).toEqual({
      count: 0,
    });
    expect(JSON.stringify(sentBodies)).not.toMatch(
      /password|access_token|refresh_token|secret_ref/i,
    );
    expect(await fleet.listAuthorizationRequests("connector-host")).toEqual([
      authorization.request,
    ]);
  });

  test("rejects unknown or non-writable target hosts before remote setup", async () => {
    const main = integrationNode("main-host");
    const base = {
      localHostId: "main-host",
      catalog: main.catalog,
      authorizations: main.authorizations,
      fulfillment: { listBindings: () => [] } as never,
      routeVerification: { verify: async () => ({}) } as never,
      fetchSignedJson: async () => {
        throw new Error("Remote request must not be sent");
      },
    };
    const request = {
      objective: "Read remote reports",
      definitionId: "postgresql",
      instanceLabel: "Remote reports DB",
      hostId: "connector-host",
      capabilityProfileIds: ["read-query"],
      config: { host: "db.internal", database: "reports" },
      requestSurface: "agent_mcp_api" as const,
    };

    const unknown = createFleetIntegrations({
      ...base,
      listHosts: () => [],
      assertHostWritable: () => undefined,
    });
    expect(() => unknown.proposeSetup(request)).toThrow("Unknown integration host");

    const denied = createFleetIntegrations({
      ...base,
      listHosts: () => [
        {
          id: "connector-host",
          name: "Connector",
          address: "https://connector.example.test:7443",
          daemonVersion: "test",
          capabilities: [],
          lastSeen: AT,
          status: "online",
        },
      ],
      assertHostWritable: () => {
        throw new Error("Host is read-only");
      },
    });
    expect(() => denied.proposeSetup(request)).toThrow("Host is read-only");
  });

  test("rejects a signed peer response labeled as another credential host", async () => {
    const main = integrationNode("main-host");
    const fleet = createFleetIntegrations({
      localHostId: "main-host",
      catalog: main.catalog,
      authorizations: main.authorizations,
      fulfillment: { listBindings: () => [] } as never,
      routeVerification: { verify: async () => ({}) } as never,
      listHosts: () => [
        {
          id: "connector-host",
          name: "Connector",
          address: "https://connector.example.test:7443",
          daemonVersion: "test",
          capabilities: [],
          lastSeen: AT,
          status: "online",
        },
      ],
      assertHostWritable: () => undefined,
      fetchSignedJson: async <T>() =>
        ({
          hostId: "different-host",
          definitions: [],
          instances: [],
          setupPlans: [],
        }) as T,
    });

    await expect(fleet.snapshot("connector-host")).rejects.toThrow("belongs to an unexpected host");
  });

  test("reports daemon version drift as an actionable host update", async () => {
    const main = integrationNode("main-host");
    const fleet = createFleetIntegrations({
      localHostId: "main-host",
      catalog: main.catalog,
      authorizations: main.authorizations,
      fulfillment: { listBindings: () => [] } as never,
      routeVerification: { verify: async () => ({}) } as never,
      listHosts: () => [
        {
          id: "old-host",
          name: "Old daemon",
          address: "https://old.example.test:7443",
          daemonVersion: "old",
          capabilities: [],
          lastSeen: AT,
          status: "online",
        },
      ],
      assertHostWritable: () => undefined,
      fetchSignedJson: async () => {
        throw new Error("404 Not Found");
      },
    });

    await expect(fleet.snapshot("old-host")).rejects.toThrow(
      "Update Agent Canvas on that host and retry",
    );
  });
});
