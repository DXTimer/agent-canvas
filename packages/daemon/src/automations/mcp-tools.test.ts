import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { migrateAutomations } from "../db/automations-migration";
import { createAutomationStore } from "./store";
import { createAutomationService, type AutomationExecution } from "./service";
import { registerAutomationTools } from "./mcp-tools";

test("real MCP protocol enforces conversation and workspace scope", async () => {
  const db = new Database(":memory:");
  migrateAutomations(db);
  const execution: AutomationExecution = {
    validateTarget: async (target) => target,
    workspace: async () => process.cwd(),
    heartbeatReady: async () => false,
    launch: async () => {
      throw new Error("Contract test does not accept provider behavior.");
    },
    getLaunch: () => {
      throw new Error("No launch");
    },
    cancelLaunch: async () => {},
    submit: async () => {},
    cancelSubmission: async () => {},
    reconcile: async () => undefined,
  };
  const service = createAutomationService({
    store: createAutomationStore(db),
    hostId: "owner",
    execution,
  });
  const server = new McpServer({ name: "scope-contract", version: "1" });
  let permitted = true;
  registerAutomationTools(server, {
    service,
    authorize: () => {
      if (!permitted) throw new Error("Capability denied");
      return { sessionId: "self" };
    },
    contextId: () => "workspace",
  });
  const client = new Client({ name: "scope-client", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const input = {
    name: "Scoped",
    prompt: "Check",
    target: { kind: "heartbeat", sessionId: "self" },
    schedule: { kind: "interval", everyMs: 60_000 },
    enabled: false,
  };
  try {
    expect((await client.listTools()).tools).toHaveLength(6);
    const foreign = await service.create({
      ...input,
      target: { kind: "heartbeat", sessionId: "other" },
    });
    expect(
      (await client.callTool({ name: "automation_get", arguments: { id: foreign.id } })).isError,
    ).toBe(true);
    expect(
      (
        await client.callTool({
          name: "automation_create",
          arguments: { request: { ...input, target: { kind: "heartbeat", sessionId: "other" } } },
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await client.callTool({
          name: "automation_create",
          arguments: {
            request: {
              ...input,
              target: {
                kind: "job",
                contextId: "foreign",
                providerInstanceId: "codex",
                runtimeAdapter: "codex-cli",
                workspace: "existing",
              },
            },
          },
        })
      ).isError,
    ).toBe(true);
    const created = await client.callTool({
      name: "automation_create",
      arguments: { request: input },
    });
    expect(created.isError).not.toBe(true);
    expect(
      service.list().find((a) => a.name === "Scoped" && a.createdBySessionId === "self"),
    ).toBeDefined();
    const listed = await client.callTool({ name: "automation_list", arguments: {} });
    const content = listed.content as { type: string; text: string }[];
    expect(JSON.parse(content[0]!.text).automations).toHaveLength(1);
    permitted = false;
    expect((await client.callTool({ name: "automation_list", arguments: {} })).isError).toBe(true);
  } finally {
    await client.close();
    await server.close();
    await service.stop();
    db.close();
  }
});
