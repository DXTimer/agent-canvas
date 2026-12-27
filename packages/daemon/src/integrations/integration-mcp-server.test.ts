import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { initializeDaemonDatabase } from "../db/schema";
import { createIntegrationAuthorizations } from "./authorizations";
import { createIntegrationCatalog } from "./catalog";
import type { HostCredentialBroker } from "./credential-broker";
import { createIntegrationMcpServer } from "./integration-mcp-server";

const AT = "2026-07-18T12:00:00.000Z";

test("serves bounded PostgreSQL reads through an active MCP binding and stops after revocation", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const catalog = createIntegrationCatalog({
    db,
    hostId: "host-1",
    now: () => AT,
    assertLocalWritable: () => undefined,
    inspectMcpBridge: (command) => ({
      command,
      executablePath: "/tmp/agent-canvas-daemon-integration-mcp",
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
    objective: "Read reports from both harnesses",
    definitionId: "postgresql",
    instanceLabel: "Reports MCP",
    routeId: "mcp-postgresql",
    capabilityProfileIds: ["read-query"],
    config: { host: "db.internal", database: "reports" },
    requestSurface: "agent_mcp_api",
  });
  const requirement = authorizations.createRequest(plan.id).requirements[0];
  const instance = catalog.createInstance({
    definitionId: plan.definitionId,
    label: plan.instanceLabel,
    config: plan.config,
  });
  const bindingId = "11111111-1111-4111-8111-111111111111";
  db.prepare(
    `INSERT INTO integration_authorization_bindings (
      id, integration_instance_id, requirement_id, authorization_profile_id,
      host_id, state, capabilities_json, scopes_json, subject_json, secret_ref,
      issued_at, created_at, updated_at
    ) VALUES (?, ?, ?, 'database-readonly', 'host-1', 'active', '["read-query"]',
      '[]', '{}', ?, ?, ?, ?)`,
  ).run(bindingId, instance.id, requirement.id, "keychain:test", AT, AT, AT);
  db.prepare(
    `INSERT INTO integration_setup_plan_binding_uses (
      setup_plan_id, binding_id, authorization_profile_id,
      approved_by_credential_id, created_at
    ) VALUES (?, ?, 'database-readonly', 'test-human', ?)`,
  ).run(plan.id, bindingId, AT);
  insertCaptureConnection(db, {
    id: instance.id,
    kind: "postgresql",
    label: instance.label,
    hostId: "host-1",
    bindingId,
    config: {
      host: "db.internal",
      port: 5432,
      database: "reports",
      username: "reporter",
      tls: true,
    },
  });
  const secrets = { username: "reporter", password: "provider-secret" };
  const broker = {
    status: () => ({
      backend: "macos_keychain",
      available: true,
      hostBound: true,
      portable: false,
    }),
    allocateRef: () => "keychain:test",
    put: () => undefined,
    read: () => ({ ...secrets }),
    delete: () => undefined,
  } as HostCredentialBroker;
  const calls: unknown[][] = [];
  const captureCalls: unknown[] = [];
  const authorizationCalls: unknown[] = [];
  let failProvider = false;
  let grantSetupPlanId = plan.id;
  const server = createIntegrationMcpServer({
    db,
    instanceId: instance.id,
    broker,
    now: () => AT,
    authorizeTool: (input) => {
      authorizationCalls.push(input);
      return {
        grantId: "grant-1",
        sessionId: "session-1",
        setupPlanId: grantSetupPlanId,
      };
    },
    runPostgres: async (...args) => {
      calls.push(args);
      if (failProvider) throw new Error("provider leaked provider-secret");
      return { rows: [{ value: 1 }, { value: 2 }, { value: 3 }] };
    },
    capturePostgres: async (request) => {
      captureCalls.push(request);
      return {
        item: { id: "source-postgres", title: request.title },
        revision: {
          id: `revision-${captureCalls.length}`,
          contentHash: "c".repeat(64),
          capturedAt: AT,
        },
        blobs: [],
      } as never;
    },
    captureBetterStackUptime: async () => {
      throw new Error("Wrong provider capture callback.");
    },
  });
  const client = new Client({ name: "integration-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const tools = await client.listTools();
  expect(tools.tools.map((tool) => tool.name)).toEqual([
    "query_postgresql",
    "capture_postgresql_query",
  ]);
  const result = await client.callTool({
    name: "query_postgresql",
    arguments: { query: "SELECT value FROM reports", rowLimit: 2 },
  });
  const text = ((result as { content: Array<{ text: string }> }).content[0] as { text: string })
    .text;
  expect(JSON.parse(text)).toEqual({
    rows: [{ value: 1 }, { value: 2 }],
    rowCount: 2,
    truncated: true,
  });
  expect(calls[0][0]).toMatchObject({
    id: instance.id,
    config: { host: "db.internal", database: "reports", username: "reporter" },
  });
  expect(calls[0][1]).toBe("provider-secret");
  expect(calls[0][2]).toBe("SELECT value FROM reports");
  expect(JSON.stringify(result)).not.toContain("provider-secret");
  expect(db.prepare("SELECT action, detail_json FROM external_data_audit").get()).toMatchObject({
    action: "integration.mcp.query",
  });

  const captured = await client.callTool({
    name: "capture_postgresql_query",
    arguments: {
      query: "SELECT value FROM reports",
      title: "Captured reports",
      rowLimit: 25,
      sensitivity: "internal",
    },
  });
  expect(captured.isError).not.toBe(true);
  expect(captureCalls).toEqual([
    expect.objectContaining({
      connectionId: instance.id,
      query: "SELECT value FROM reports",
      title: "Captured reports",
      rowLimit: 25,
    }),
  ]);
  expect(authorizationCalls).toContainEqual(
    expect.objectContaining({ operation: "capture", capabilityProfileId: "read-query" }),
  );
  expect(JSON.stringify(captured)).toContain("source-postgres");
  const publicCapture = await client.callTool({
    name: "capture_postgresql_query",
    arguments: {
      query: "SELECT value FROM reports",
      title: "Unsafe classification",
      sensitivity: "public",
    },
  });
  expect(publicCapture.isError).toBe(true);
  expect(captureCalls).toHaveLength(1);

  const wrongRefreshTarget = await client.callTool({
    name: "capture_postgresql_query",
    arguments: {
      query: "SELECT value FROM reports",
      title: "Wrong refresh target",
      refreshSourceItemId: "another-source",
    },
  });
  expect(wrongRefreshTarget.isError).toBe(true);
  expect(captureCalls).toHaveLength(1);

  db.prepare("UPDATE data_connections SET non_secret_config_json = ? WHERE id = ?").run(
    JSON.stringify({
      host: "different.internal",
      port: 5432,
      database: "reports",
      username: "reporter",
      tls: true,
    }),
    instance.id,
  );
  const driftedCapture = await client.callTool({
    name: "capture_postgresql_query",
    arguments: { query: "SELECT value FROM reports", title: "Drifted capture" },
  });
  expect(driftedCapture.isError).toBe(true);
  expect(captureCalls).toHaveLength(1);
  db.prepare("UPDATE data_connections SET non_secret_config_json = ? WHERE id = ?").run(
    JSON.stringify({
      host: "db.internal",
      port: 5432,
      database: "reports",
      username: "reporter",
      tls: true,
    }),
    instance.id,
  );

  grantSetupPlanId = "unrelated-plan";
  const unrelatedPlan = await client.callTool({
    name: "query_postgresql",
    arguments: { query: "SELECT 1", rowLimit: 1 },
  });
  expect(unrelatedPlan.isError).toBe(true);
  expect(calls).toHaveLength(1);
  grantSetupPlanId = plan.id;

  const denied = await client.callTool({
    name: "query_postgresql",
    arguments: { query: "DELETE FROM reports", rowLimit: 1 },
  });
  expect(denied.isError).toBe(true);
  expect(calls).toHaveLength(1);

  failProvider = true;
  const failed = await client.callTool({
    name: "query_postgresql",
    arguments: { query: "SELECT 1", rowLimit: 1 },
  });
  expect(failed.isError).toBe(true);
  expect(JSON.stringify(failed)).not.toContain("provider-secret");
  expect(
    db
      .prepare("SELECT outcome FROM external_data_audit ORDER BY rowid")
      .all()
      .map((row) => (row as { outcome: string }).outcome),
  ).toEqual(["succeeded", "succeeded", "denied", "denied", "denied", "failed"]);

  db.prepare("UPDATE integration_authorization_bindings SET state = 'revoked' WHERE id = ?").run(
    bindingId,
  );
  const revoked = await client.callTool({
    name: "query_postgresql",
    arguments: { query: "SELECT 1", rowLimit: 1 },
  });
  expect(revoked.isError).toBe(true);
  expect(calls).toHaveLength(2);
  const revokedCapture = await client.callTool({
    name: "capture_postgresql_query",
    arguments: { query: "SELECT 1", title: "Revoked capture" },
  });
  expect(revokedCapture.isError).toBe(true);
  expect(captureCalls).toHaveLength(1);

  await Promise.all([client.close(), server.close()]);
});

test("serves sanitized team-scoped Better Stack Uptime reads through MCP", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const catalog = createIntegrationCatalog({
    db,
    hostId: "host-1",
    now: () => AT,
    assertLocalWritable: () => undefined,
    inspectMcpBridge: (command) => ({
      command,
      executablePath: "/tmp/agent-canvas-daemon-integration-mcp",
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
    objective: "Read one team's uptime incidents from both harnesses",
    definitionId: "better-stack",
    instanceLabel: "Product uptime",
    routeId: "mcp-better-stack-uptime",
    capabilityProfileIds: ["read-uptime"],
    config: { teamName: "Product" },
    requestSurface: "agent_mcp_api",
  });
  const requirement = authorizations.createRequest(plan.id).requirements[0];
  const instance = catalog.createInstance({
    definitionId: plan.definitionId,
    label: plan.instanceLabel,
    config: plan.config,
  });
  const bindingId = "22222222-2222-4222-8222-222222222222";
  db.prepare(
    `INSERT INTO integration_authorization_bindings (
      id, integration_instance_id, requirement_id, authorization_profile_id,
      host_id, state, capabilities_json, scopes_json, subject_json, secret_ref,
      issued_at, created_at, updated_at
    ) VALUES (?, ?, ?, 'team-uptime-token', 'host-1', 'active', '["read-uptime"]',
      '["team:Product"]', '{}', ?, ?, ?, ?)`,
  ).run(bindingId, instance.id, requirement.id, "keychain:uptime", AT, AT, AT);
  db.prepare(
    `INSERT INTO integration_setup_plan_binding_uses (
      setup_plan_id, binding_id, authorization_profile_id,
      approved_by_credential_id, created_at
    ) VALUES (?, ?, 'team-uptime-token', 'test-human', ?)`,
  ).run(plan.id, bindingId, AT);
  insertCaptureConnection(db, {
    id: instance.id,
    kind: "better-stack",
    label: instance.label,
    hostId: "host-1",
    bindingId,
    config: {
      accessMode: "uptime",
      apiBaseUrl: "https://uptime.betterstack.com",
      teamName: "Product",
    },
  });
  const broker = {
    status: () => ({
      backend: "macos_keychain",
      available: true,
      hostBound: true,
      portable: false,
    }),
    allocateRef: () => "keychain:uptime",
    put: () => undefined,
    read: () => ({ token: "uptime-provider-secret" }),
    delete: () => undefined,
  } as HostCredentialBroker;
  const calls: unknown[][] = [];
  const captureCalls: unknown[] = [];
  const server = createIntegrationMcpServer({
    db,
    instanceId: instance.id,
    broker,
    now: () => AT,
    authorizeTool: (input) => {
      expect(input).toMatchObject({ capabilityProfileId: "read-uptime" });
      return { grantId: "grant-uptime", sessionId: "session-uptime", setupPlanId: plan.id };
    },
    uptimeTransport: {
      list: async (...args) => {
        calls.push(args);
        return {
          page: 1,
          nextPage: 2,
          items: [
            {
              id: "25",
              type: "incident",
              attributes: {
                name: "Checkout unavailable",
                status: "Started",
                team_name: "Product",
              },
            },
          ],
        };
      },
    },
    captureBetterStackUptime: async (request) => {
      captureCalls.push(request);
      return {
        item: { id: "source-uptime", title: request.title ?? "Uptime capture" },
        revision: { id: "revision-uptime", contentHash: "d".repeat(64), capturedAt: AT },
        blobs: [],
      } as never;
    },
    capturePostgres: async () => {
      throw new Error("Wrong provider capture callback.");
    },
  });
  const client = new Client({ name: "uptime-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
    "list_better_stack_uptime",
    "capture_better_stack_uptime",
  ]);
  const result = await client.callTool({
    name: "list_better_stack_uptime",
    arguments: {
      resource: "incidents",
      page: 1,
      from: "2026-07-01",
      to: "2026-07-18",
      resolved: false,
    },
  });
  const text = ((result as { content: Array<{ text: string }> }).content[0] as { text: string })
    .text;
  expect(JSON.parse(text)).toMatchObject({
    itemCount: 1,
    page: 1,
    nextPage: 2,
    hasMore: true,
    items: [{ id: "25", attributes: { team_name: "Product" } }],
  });
  expect(calls[0]?.slice(0, 2)).toEqual(["uptime-provider-secret", "Product"]);
  expect(JSON.stringify(result)).not.toContain("uptime-provider-secret");
  expect(
    db.prepare("SELECT action, outcome, detail_json FROM external_data_audit").get(),
  ).toMatchObject({
    action: "integration.mcp.uptime.read",
    outcome: "succeeded",
  });
  expect(JSON.stringify(db.prepare("SELECT * FROM external_data_audit").all())).not.toContain(
    "uptime-provider-secret",
  );

  const captured = await client.callTool({
    name: "capture_better_stack_uptime",
    arguments: {
      resource: "incidents",
      title: "Captured incidents",
      from: "2026-07-01",
      to: "2026-07-18",
    },
  });
  expect(captured.isError).not.toBe(true);
  expect(captureCalls).toEqual([
    expect.objectContaining({
      connectionId: instance.id,
      resource: "incidents",
      title: "Captured incidents",
    }),
  ]);
  expect(JSON.stringify(captured)).toContain("source-uptime");
  const downgradedCapture = await client.callTool({
    name: "capture_better_stack_uptime",
    arguments: {
      resource: "incidents",
      from: "2026-07-01",
      to: "2026-07-18",
      sensitivity: "internal",
    },
  });
  expect(downgradedCapture.isError).toBe(true);
  expect(captureCalls).toHaveLength(1);

  const denied = await client.callTool({
    name: "list_better_stack_uptime",
    arguments: { resource: "incidents", from: "2026-07-01" },
  });
  expect(denied.isError).toBe(true);
  expect(calls).toHaveLength(1);
  expect(
    db
      .prepare("SELECT outcome FROM external_data_audit ORDER BY rowid")
      .all()
      .map((row) => (row as { outcome: string }).outcome),
  ).toEqual(["succeeded", "succeeded", "denied"]);

  db.prepare("UPDATE integration_instances SET non_secret_config_json = ? WHERE id = ?").run(
    JSON.stringify({ ...plan.config, teamName: "Another team" }),
    instance.id,
  );
  const drifted = await client.callTool({
    name: "list_better_stack_uptime",
    arguments: { resource: "monitors" },
  });
  expect(drifted.isError).toBe(true);
  expect(calls).toHaveLength(1);
  db.prepare("UPDATE integration_instances SET non_secret_config_json = ? WHERE id = ?").run(
    JSON.stringify(plan.config),
    instance.id,
  );

  db.prepare("UPDATE integration_authorization_bindings SET state = 'revoked' WHERE id = ?").run(
    bindingId,
  );
  const revoked = await client.callTool({
    name: "list_better_stack_uptime",
    arguments: { resource: "monitors" },
  });
  expect(revoked.isError).toBe(true);
  expect(calls).toHaveLength(1);

  await Promise.all([client.close(), server.close()]);
});

function insertCaptureConnection(
  db: Database,
  input: {
    id: string;
    kind: string;
    label: string;
    hostId: string;
    bindingId: string;
    config: Record<string, unknown>;
  },
) {
  db.prepare(
    `INSERT INTO data_connections (
      id, kind, label, connector_host_id, non_secret_config_json,
      credential_binding_ref, sync_policy_json, status,
      last_checked_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
  ).run(
    input.id,
    input.kind,
    input.label,
    input.hostId,
    JSON.stringify(input.config),
    `integration-binding:${input.bindingId}`,
    JSON.stringify({ _integrationInstanceId: input.id }),
    AT,
    AT,
    AT,
  );
}
