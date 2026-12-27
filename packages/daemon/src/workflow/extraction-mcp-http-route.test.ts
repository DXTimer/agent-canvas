import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer } from "node:http";
import { WORKFLOW_EXTRACTION_AGENT_OPERATIONS, type SessionRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { createAgentSessionOrchestrationCapabilities } from "../sessions/agent-session-orchestration-capabilities";
import { handleIntegrationSetupMcpHttpRoute } from "../integrations/setup-mcp-http-routes";
import type { IntegrationSetupOrchestration } from "../integrations/setup-mcp-server";
import { handleWorkflowExtractionMcpHttpRoute } from "./extraction-mcp-http-route";

const AT = "2026-09-09T12:00:00.000Z";

test("workflow extraction HTTP MCP rejects generic capabilities and exposes only two scoped tools", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const session: SessionRecord = {
    id: "authoring-session",
    hostId: "host-1",
    contextId: "context-1",
    runtimeAdapter: "codex-cli",
    status: "running",
    title: "Extract workflow",
    prompt: "Use extraction tools",
    createdAt: AT,
    updatedAt: AT,
  };
  db.prepare(
    `INSERT INTO sessions
     (id, host_id, context_id, runtime_adapter, status, title, prompt, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    session.id,
    session.hostId,
    session.contextId,
    session.runtimeAdapter,
    session.status,
    session.title,
    session.prompt,
    session.createdAt,
    session.updatedAt,
  );
  const capabilities = createAgentSessionOrchestrationCapabilities({
    db,
    client: createLoopbackDbClient(db as never),
    hostId: "host-1",
    now: () => AT,
  });
  const restricted = capabilities.issue(session, {
    operations: [...WORKFLOW_EXTRACTION_AGENT_OPERATIONS],
  });
  const unboundRestricted = capabilities.issue(session, {
    operations: [...WORKFLOW_EXTRACTION_AGENT_OPERATIONS],
  });
  const generic = capabilities.issue(session);
  const calls: unknown[] = [];
  const orchestration = {
    getForAuthoringSession: () => ({
      extraction: {
        id: "workflow-extraction-1",
        orchestrationCapabilityId: restricted.capability.id,
      },
    }),
    assertAuthoringBinding: (extractionId: string, actor: unknown) => {
      calls.push({ operation: "assert", extractionId, actor });
    },
    resolveContext: (extractionId: string, request: unknown, actor: unknown) => {
      calls.push({ operation: "context", extractionId, request, actor });
      return { context: { ephemeral: true, sources: [] } };
    },
    submitDraft: () => {
      throw new Error("not used");
    },
  };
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
  let expectedHost = "";
  const httpServer = createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? expectedHost}`);
    void (async () => {
      if (
        await handleWorkflowExtractionMcpHttpRoute({
          request,
          response,
          url,
          expectedHost,
          orchestration,
          authenticateAgentSession: (token) => capabilities.authenticate(token),
          authorizeAgentSession: (token, operation) => capabilities.authorize(token, operation),
        })
      ) {
        return;
      }
      await handleIntegrationSetupMcpHttpRoute({
        request,
        response,
        url,
        expectedHost,
        orchestration: setup,
        agentWork: {} as never,
        agentSources: {} as never,
        authenticateAgentSession: (token) => capabilities.authenticate(token),
        authorizeAgentSession: (token, operation) => capabilities.authorize(token, operation),
      });
    })();
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("MCP server did not bind.");
  expectedHost = `127.0.0.1:${address.port}`;

  const genericClient = new Client({ name: "generic-capability-test", version: "1.0.0" });
  await expect(
    genericClient.connect(
      new StreamableHTTPClientTransport(new URL(`http://${expectedHost}/mcp/workflow-extraction`), {
        requestInit: { headers: { authorization: `Bearer ${generic.token}` } },
      }),
    ),
  ).rejects.toThrow();
  const genericSurfaceClient = new Client({
    name: "extraction-on-generic-surface-test",
    version: "1.0.0",
  });
  await expect(
    genericSurfaceClient.connect(
      new StreamableHTTPClientTransport(new URL(`http://${expectedHost}/mcp/agent-canvas`), {
        requestInit: { headers: { authorization: `Bearer ${restricted.token}` } },
      }),
    ),
  ).rejects.toThrow();
  const unboundClient = new Client({ name: "unbound-capability-test", version: "1.0.0" });
  await expect(
    unboundClient.connect(
      new StreamableHTTPClientTransport(new URL(`http://${expectedHost}/mcp/workflow-extraction`), {
        requestInit: { headers: { authorization: `Bearer ${unboundRestricted.token}` } },
      }),
    ),
  ).rejects.toThrow();

  const client = new Client({ name: "extraction-capability-test", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://${expectedHost}/mcp/workflow-extraction`), {
        requestInit: { headers: { authorization: `Bearer ${restricted.token}` } },
      }),
    );
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      "resolve_workflow_extraction_context",
      "submit_workflow_extraction_draft",
    ]);
    await client.callTool({
      name: "resolve_workflow_extraction_context",
      arguments: { expectedGeneration: 1 },
    });
    expect(calls).toEqual([
      {
        operation: "assert",
        extractionId: "workflow-extraction-1",
        actor: { kind: "agent", id: "authoring-session" },
      },
      {
        operation: "context",
        extractionId: "workflow-extraction-1",
        request: { expectedGeneration: 1 },
        actor: { kind: "agent", id: "authoring-session" },
      },
    ]);
  } finally {
    await client.close().catch(() => undefined);
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    db.close();
  }
});
