import { Database } from "bun:sqlite";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { expect, test } from "bun:test";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AgentWorkOrchestration, IntegrationSetupOrchestration } from "./setup-mcp-server";
import { initializeDaemonDatabase } from "../db/schema";
import { createAgentSessionOrchestrationCapabilities } from "../sessions/agent-session-orchestration-capabilities";
import { handleIntegrationSetupMcpHttpRoute } from "./setup-mcp-http-routes";
import { runIntegrationSetupCli } from "./setup-cli";

const AT = "2026-07-18T19:00:00.000Z";

test("session capability exposes work tools over real Streamable HTTP and revocation closes them", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare(
    `INSERT INTO sessions (
       id, host_id, context_id, runtime_adapter, status, title, prompt, created_at, updated_at
     ) VALUES ('session-1', 'host-1', 'context-1', 'codex-cli', 'running', 'Agent', 'Work', ?, ?)`,
  ).run(AT, AT);
  const capabilities = createAgentSessionOrchestrationCapabilities({
    db,
    client: createLoopbackDbClient(db as never),
    hostId: "host-1",
    now: () => AT,
  });
  const issued = capabilities.issue({
    id: "session-1",
    hostId: "host-1",
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "running",
    title: "Agent",
    prompt: "Work",
    createdAt: AT,
    updatedAt: AT,
  });
  const setup = {
    snapshot: async () => ({ hostId: "host-1", definitions: [], instances: [], setupPlans: [] }),
    proposeSetup: async () => {
      throw new Error("not used");
    },
    requestAuthorization: async () => {
      throw new Error("not used");
    },
    getAuthorizationRequest: async () => undefined,
    requestManagedCliInstallation: async () => {
      throw new Error("not used");
    },
    getManagedCliInstallation: async () => undefined,
    verify: async () => {
      throw new Error("not used");
    },
  } as IntegrationSetupOrchestration;
  const work = {
    listRuns: (sessionId) => [
      {
        id: "run-1",
        createdBy: `agent-session:${sessionId}`,
      } as never,
    ],
    getRun: () => ({ id: "run-1" }) as never,
    getDependencyHealth: () => ({ runId: "run-1", state: "ready", issues: [], checkedAt: AT }),
    start: async () => ({ ok: true }),
    continueRun: async () => ({ ok: true }),
    rerun: async () => ({ ok: true }),
    reproduce: async () => ({ ok: true }),
    listOutputs: () => [],
    captureOutput: async () => ({ ok: true }),
  } satisfies AgentWorkOrchestration;
  const sourceRefreshes: unknown[] = [];
  const writeRequests: unknown[] = [];
  const sources = {
    refreshSource: async (sessionId: string, request: unknown) => {
      sourceRefreshes.push({ sessionId, request });
      return {
        item: { id: "source-1", title: "Refreshed source" },
        revision: { id: "revision-2", contentHash: "a".repeat(64), capturedAt: AT },
      };
    },
    requestProviderWriteGrant: (sessionId: string, request: unknown) => {
      writeRequests.push({ sessionId, request });
      return { id: "write-request-1", state: "awaiting_user" };
    },
  } as never;
  let expectedHost = "";
  const httpServer = createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? expectedHost}`);
    void handleIntegrationSetupMcpHttpRoute({
      request,
      response,
      url,
      expectedHost,
      orchestration: setup,
      agentWork: work,
      agentSources: sources,
      authenticateAgentSession: (token) => capabilities.authenticate(token),
      authorizeAgentSession: (token, operation) => capabilities.authorize(token, operation),
    });
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("MCP server did not bind.");
  expectedHost = `127.0.0.1:${address.port}`;
  const client = new Client({ name: "agent-session-http-test", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://${expectedHost}/mcp/agent-canvas`), {
        requestInit: { headers: { authorization: `Bearer ${issued.token}` } },
      }),
    );
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
      "list_context_work_runs",
    );
    const listed = await client.callTool({ name: "list_context_work_runs", arguments: {} });
    expect(JSON.stringify(listed)).toContain("agent-session:session-1");
    const refreshed = await client.callTool({
      name: "refresh_context_source",
      arguments: { sourceItemId: "source-1", capabilityProfileId: "read-query", query: "SELECT 2" },
    });
    expect(JSON.stringify(refreshed)).toContain("revision-2");
    expect(sourceRefreshes).toEqual([
      {
        sessionId: "session-1",
        request: {
          sourceItemId: "source-1",
          capabilityProfileId: "read-query",
          query: "SELECT 2",
        },
      },
    ]);
    const cliOutput: string[] = [];
    expect(
      await runIntegrationSetupCli({
        argv: [
          "sources",
          "refresh",
          "--source",
          "source-1",
          "--profile",
          "read-query",
          "--json",
          JSON.stringify({ query: "SELECT 3" }),
        ],
        env: {
          AGENT_CANVAS_DAEMON_URL: `http://${expectedHost}`,
          AGENT_CANVAS_SESSION_CAPABILITY: issued.token,
        },
        io: {
          stdout: (value) => cliOutput.push(value),
          stderr: () => undefined,
          readStdin: async () => "",
        },
      }),
    ).toBe(0);
    expect(cliOutput.join("")).toContain("revision-2");
    expect(sourceRefreshes.at(-1)).toEqual({
      sessionId: "session-1",
      request: {
        sourceItemId: "source-1",
        capabilityProfileId: "read-query",
        query: "SELECT 3",
      },
    });
    expect(
      await runIntegrationSetupCli({
        argv: [
          "sources",
          "request-write",
          "--instance",
          "reports-db",
          "--profile",
          "read-query",
          "--capability",
          "row.update",
          "--resource-scope",
          "table:public.review_queue",
          "--idempotency-key",
          "review-queue-update",
          "--ttl-seconds",
          "600",
        ],
        env: {
          AGENT_CANVAS_DAEMON_URL: `http://${expectedHost}`,
          AGENT_CANVAS_SESSION_CAPABILITY: issued.token,
        },
        io: {
          stdout: (value) => cliOutput.push(value),
          stderr: () => undefined,
          readStdin: async () => "",
        },
      }),
    ).toBe(0);
    expect(writeRequests).toEqual([
      {
        sessionId: "session-1",
        request: {
          integrationInstanceId: "reports-db",
          capabilityProfileId: "read-query",
          capability: "row.update",
          resourceScope: "table:public.review_queue",
          idempotencyKey: "review-queue-update",
          ttlSeconds: 600,
        },
      },
    ]);

    await capabilities.revokeSession("session-1");
    await expect(
      client.callTool({ name: "list_context_work_runs", arguments: {} }),
    ).rejects.toThrow();
    const cliErrors: string[] = [];
    expect(
      await runIntegrationSetupCli({
        argv: ["sources", "refresh", "--source", "source-1", "--profile", "read-query"],
        env: {
          AGENT_CANVAS_DAEMON_URL: `http://${expectedHost}`,
          AGENT_CANVAS_SESSION_CAPABILITY: issued.token,
        },
        io: {
          stdout: () => undefined,
          stderr: (value) => cliErrors.push(value),
          readStdin: async () => "",
        },
      }),
    ).toBe(1);
    expect(cliErrors.join("")).not.toContain(issued.token);
  } finally {
    await client.close().catch(() => undefined);
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    db.close();
  }
});

test("normal session capability exposes Herald source management over real MCP HTTP", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  db.prepare(
    `INSERT INTO sessions (
       id, host_id, context_id, runtime_adapter, status, title, prompt, created_at, updated_at
     ) VALUES ('session-1', 'host-1', 'context-1', 'codex-cli', 'running', 'Agent', 'Work', ?, ?)`,
  ).run(AT, AT);
  const capabilities = createAgentSessionOrchestrationCapabilities({
    db,
    client: createLoopbackDbClient(db as never),
    hostId: "host-1",
    now: () => AT,
  });
  // This uses the normal issuance path. The default operation set must carry
  // source administration, while the restricted token below remains denied.
  const issued = capabilities.issue({
    id: "session-1",
    hostId: "host-1",
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "running",
    title: "Agent",
    prompt: "Work",
    createdAt: AT,
    updatedAt: AT,
  });
  const source = { source: { id: "source-1", status: "disabled" } };
  const calls: string[] = [];
  const heraldManagement = {
    list: () => ({ sources: [source.source] }),
    bootstrap: () => {
      calls.push("bootstrap");
      return source;
    },
    check: async () => {
      calls.push("check");
      return source;
    },
    setStatus: () => {
      calls.push("status");
      return source;
    },
    bind: () => {
      calls.push("bind");
      return { ...source, bindingId: "binding-1" };
    },
  } as never;
  const setup = {
    snapshot: async () => ({ hostId: "host-1", definitions: [], instances: [], setupPlans: [] }),
    proposeSetup: async () => {
      throw new Error("not used");
    },
    requestAuthorization: async () => {
      throw new Error("not used");
    },
    getAuthorizationRequest: async () => undefined,
    requestManagedCliInstallation: async () => {
      throw new Error("not used");
    },
    getManagedCliInstallation: async () => undefined,
    verify: async () => {
      throw new Error("not used");
    },
  } as IntegrationSetupOrchestration;
  const requestBody = {
    integrationId: "github-codex-accept-e",
    queue: {
      serviceInstanceId: "service-1",
      customerId: "customer-1",
      endpointName: "issues",
      incarnation: "inc-1",
    },
    repositoryId: "123",
    dataUrl: "https://herald.example",
    credentialRefSelector: "keychain:herald",
    pinnedServiceInstanceId: "service-1",
    pinnedAudience: "issues",
    pinnedRingRevision: 1,
    pinnedAssertionKeys: [
      { kid: `hak_${"a".repeat(64)}`, keyVersion: 1, publicKey: "A".repeat(43) },
    ],
  };
  let expectedHost = "";
  const httpServer = createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? expectedHost}`);
    void handleIntegrationSetupMcpHttpRoute({
      request,
      response,
      url,
      expectedHost,
      orchestration: setup,
      agentWork: {} as AgentWorkOrchestration,
      agentSources: {} as never,
      authenticateAgentSession: (token) => capabilities.authenticate(token),
      authorizeAgentSession: (token, operation) => capabilities.authorize(token, operation),
      genericWebhook: {
        status: () => ({ ok: true }),
        repair: async () => ({ repaired: false }),
      } as never,
      workflowHeraldManagement: heraldManagement,
    });
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("MCP server did not bind.");
  expectedHost = `127.0.0.1:${address.port}`;
  const client = new Client({ name: "herald-source-http-test", version: "1.0.0" });
  const restricted = capabilities.issue(
    {
      id: "session-1",
      hostId: "host-1",
      contextId: "context-1",
      runtimeAdapter: "codex-cli",
      status: "running",
      title: "Agent",
      prompt: "Work",
      createdAt: AT,
      updatedAt: AT,
    },
    { operations: ["work.read"] },
  );
  const restrictedClient = new Client({ name: "herald-source-denial-test", version: "1.0.0" });
  try {
    const transport = () =>
      new StreamableHTTPClientTransport(new URL(`http://${expectedHost}/mcp/agent-canvas`), {
        requestInit: { headers: { authorization: `Bearer ${issued.token}` } },
      });
    await client.connect(transport());
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "herald_source_list",
        "herald_source_bootstrap",
        "herald_source_check",
        "herald_source_set_status",
        "herald_source_bind",
      ]),
    );
    await client.callTool({ name: "herald_source_list", arguments: {} });
    await client.callTool({ name: "herald_source_bootstrap", arguments: { request: requestBody } });
    await client.callTool({ name: "herald_source_check", arguments: { sourceId: "source-1" } });
    await client.callTool({
      name: "herald_source_set_status",
      arguments: {
        sourceId: "source-1",
        request: { expectedSourceRevision: 1, status: "active" },
      },
    });
    await client.callTool({
      name: "herald_source_bind",
      arguments: {
        sourceId: "source-1",
        request: {
          expectedSourceRevision: 1,
          workflowId: "workflow-1",
          workflowVersion: 1,
          triggerId: "trigger-1",
          inputMapping: [
            { fieldId: "action", inputId: "action" },
            { fieldId: "repositoryId", inputId: "repositoryId" },
            { fieldId: "issueId", inputId: "issueId" },
            { fieldId: "issueNumber", inputId: "issueNumber" },
          ],
        },
      },
    });
    expect(calls).toEqual(["bootstrap", "check", "status", "bind"]);

    await restrictedClient.connect(
      new StreamableHTTPClientTransport(new URL(`http://${expectedHost}/mcp/agent-canvas`), {
        requestInit: { headers: { authorization: `Bearer ${restricted.token}` } },
      }),
    );
    const denied = await restrictedClient.callTool({
      name: "herald_source_list",
      arguments: {},
    });
    expect(denied).toMatchObject({ isError: true });
    expect(JSON.stringify(denied)).toContain("not granted");
    expect(calls).toEqual(["bootstrap", "check", "status", "bind"]);
  } finally {
    await client.close().catch(() => undefined);
    await restrictedClient.close().catch(() => undefined);
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    db.close();
  }
});
