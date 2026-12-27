import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { initializeDaemonDatabase } from "../db/schema";
import { createIntegrationAuthorizations } from "./authorizations";
import { createIntegrationCatalog } from "./catalog";
import { createHostCredentialBroker, type HostCredentialBroker } from "./credential-broker";
import { createContextCapabilityGrants } from "./capability-grants";
import { handleIntegrationMcpHttpRoute } from "./integration-mcp-http-routes";

const liveTest = process.env.AGENT_CANVAS_INTEGRATION_MCP_LIVE === "1" ? test : test.skip;

liveTest(
  "loopback MCP endpoint reads a real Keychain binding and queries actual PostgreSQL",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-canvas-integration-mcp-live-"));
    const databasePath = join(root, "agent-canvas.sqlite");
    const db = new Database(databasePath);
    let broker: HostCredentialBroker | undefined;
    let secretRef: string | undefined;
    let client: Client | undefined;
    let httpServer: ReturnType<typeof createServer> | undefined;
    try {
      initializeDaemonDatabase(db);
      const now = () => new Date().toISOString();
      const hostId = `mcp-live-${crypto.randomUUID()}`;
      const catalog = createIntegrationCatalog({
        db,
        hostId,
        now,
        assertLocalWritable: () => undefined,
        inspectMcpBridge: (command) => ({
          command,
          executablePath: process.execPath,
          sha256: "b".repeat(64),
          version: "live",
        }),
      });
      const authorizations = createIntegrationAuthorizations({
        db,
        catalog,
        now,
        assertLocalWritable: () => undefined,
      });
      const grants = createContextCapabilityGrants({ db, hostId, catalog, now });
      const plan = catalog.proposeSetup({
        objective: "Live MCP query",
        definitionId: "postgresql",
        instanceLabel: "Live MCP PostgreSQL",
        routeId: "mcp-postgresql",
        runtimeAdapters: ["claude", "codex"],
        capabilityProfileIds: ["read-query"],
        config: {
          host: process.env.AGENT_CANVAS_POSTGRES_HOST ?? "127.0.0.1",
          port: Number(process.env.AGENT_CANVAS_POSTGRES_PORT ?? 5432),
          database: process.env.AGENT_CANVAS_POSTGRES_DATABASE ?? "postgres",
          sslMode: process.env.AGENT_CANVAS_POSTGRES_TLS === "1" ? "require" : "disable",
        },
        requestSurface: "agent_mcp_api",
      });
      const requirement = authorizations.createRequest(plan.id).requirements[0];
      const instance = catalog.createInstance({
        definitionId: plan.definitionId,
        label: plan.instanceLabel,
        config: plan.config,
      });
      broker = createHostCredentialBroker({ hostId, compiledIdentity: true });
      expect(broker.status().available).toBe(true);
      secretRef = broker.allocateRef();
      broker.put(secretRef, {
        username: process.env.AGENT_CANVAS_POSTGRES_USER ?? "report_reader",
        password: process.env.AGENT_CANVAS_POSTGRES_PASSWORD ?? "route-reader-secret",
      });
      const bindingId = crypto.randomUUID();
      const timestamp = now();
      db.prepare(
        `INSERT INTO credential_broker_entries (secret_ref, state, binding_id, created_at, updated_at)
     VALUES (?, 'active', ?, ?, ?)`,
      ).run(secretRef, bindingId, timestamp, timestamp);
      db.prepare(
        `INSERT INTO integration_authorization_bindings (
      id, integration_instance_id, requirement_id, authorization_profile_id,
      host_id, state, capabilities_json, scopes_json, subject_json, secret_ref,
      issued_at, created_at, updated_at
    ) VALUES (?, ?, ?, 'database-readonly', ?, 'active', '["read-query"]',
      '[]', '{}', ?, ?, ?, ?)`,
      ).run(
        bindingId,
        instance.id,
        requirement.id,
        hostId,
        secretRef,
        timestamp,
        timestamp,
        timestamp,
      );
      const sessionId = crypto.randomUUID();
      db.prepare(
        `INSERT INTO sessions (
          id, host_id, context_id, runtime_adapter, status, title, prompt,
          created_at, updated_at
        ) VALUES (?, ?, 'context-live', 'codex-cli', 'running', 'Live MCP',
          'Query through a live grant', ?, ?)`,
      ).run(sessionId, hostId, timestamp, timestamp);
      const issued = grants.issueForSession(
        {
          id: sessionId,
          hostId,
          contextId: "context-live",
          runtimeAdapter: "codex-cli",
          status: "running",
          title: "Live MCP",
          prompt: "Query through a live grant",
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        "live",
        { integrationInstanceId: instance.id, capabilityProfileIds: ["read-query"] },
      );

      let expectedHost = "";
      httpServer = createServer(async (request, response) => {
        const url = new URL(request.url ?? "/", `http://${request.headers.host ?? expectedHost}`);
        await handleIntegrationMcpHttpRoute({
          request,
          response,
          url,
          db,
          broker: broker!,
          expectedHost,
          grants,
          capturePostgres: async () => {
            throw new Error("Live query smoke does not request capture.");
          },
          captureBetterStackUptime: async () => {
            throw new Error("Live query smoke does not request Better Stack capture.");
          },
        });
      });
      await new Promise<void>((resolve, reject) => {
        httpServer!.once("error", reject);
        httpServer!.listen(0, "127.0.0.1", resolve);
      });
      const address = httpServer.address();
      if (!address || typeof address === "string") throw new Error("MCP test server did not bind.");
      expectedHost = `127.0.0.1:${address.port}`;
      const transport = new StreamableHTTPClientTransport(
        new URL(`http://${expectedHost}/mcp/integrations/${instance.id}`),
        { requestInit: { headers: { authorization: `Bearer ${issued.token}` } } },
      );
      client = new Client({ name: "live-mcp-client", version: "1.0.0" });
      await within(client.connect(transport), 5_000);
      const result = await within(
        client.callTool({
          name: "query_postgresql",
          arguments: { query: "SELECT 7 AS live_value", rowLimit: 1 },
        }),
        10_000,
      );
      const text = (result as { content: Array<{ text: string }> }).content[0].text;
      expect(JSON.parse(text)).toEqual({
        rows: [{ live_value: 7 }],
        rowCount: 1,
        truncated: false,
      });
      expect(JSON.stringify(result)).not.toContain(
        process.env.AGENT_CANVAS_POSTGRES_PASSWORD ?? "route-reader-secret",
      );
    } finally {
      await client?.close().catch(() => undefined);
      await new Promise<void>((resolve) => httpServer?.close(() => resolve()) ?? resolve());
      if (broker && secretRef) broker.delete(secretRef);
      db.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

async function within<T>(operation: Promise<T>, timeoutMs: number) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("MCP live operation timed out.")), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
