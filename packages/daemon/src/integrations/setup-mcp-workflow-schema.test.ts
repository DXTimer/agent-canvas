import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { workflowDraftMutationSchema } from "@agent-canvas/shared";
import {
  createIntegrationSetupMcpServer,
  type IntegrationSetupOrchestration,
  type WorkflowAuthoringOrchestration,
  type WorkflowImprovementOrchestration,
} from "./setup-mcp-server";

// Codex app-server rejects draft-7 tuple `items: []` when deserializing its
// JsonSchema struct. This inspects the real SDK tools/list serialization, not
// a hand-built approximation. Live harness exposure is a separate acceptance.
function arraySchemaIssues(value: unknown, path = "$", issues: string[] = []): string[] {
  if (!value || typeof value !== "object") return issues;
  const schema = value as Record<string, unknown>;
  if (schema.type === "array") {
    if (!schema.items || typeof schema.items !== "object" || Array.isArray(schema.items)) {
      issues.push(`${path}.items must be a schema object, not a tuple array`);
    }
  }
  for (const [key, nested] of Object.entries(schema)) {
    arraySchemaIssues(nested, `${path}.${key}`, issues);
  }
  return issues;
}

function emptyArraySchemas(value: unknown): Record<string, unknown>[] {
  if (!value || typeof value !== "object") return [];
  const schema = value as Record<string, unknown>;
  return [
    ...(schema.type === "array" && schema.maxItems === 0 ? [schema] : []),
    ...Object.values(schema).flatMap(emptyArraySchemas),
  ];
}

test("workflow mutation and proposal MCP schemas serialize Codex-compatible array items", async () => {
  const notCalled = () => {
    throw new Error("Schema discovery must not call orchestration");
  };
  const server = createIntegrationSetupMcpServer({
    orchestration: {} as IntegrationSetupOrchestration,
    workflowAuthoring: {
      authorize: notCalled,
      orchestration: {} as WorkflowAuthoringOrchestration,
    },
    workflowImprovement: {
      authorize: notCalled,
      orchestration: {} as WorkflowImprovementOrchestration,
    },
  });
  const client = new Client({ name: "workflow-schema-contract", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const serialized = JSON.parse(JSON.stringify(await client.listTools()));
    const issuesByTool: Record<string, string[]> = {};
    for (const name of ["mutate_standalone_workflow", "submit_workflow_improvement_proposal"]) {
      const tool = serialized.tools.find((item: { name: string }) => item.name === name);
      expect(tool).toBeDefined();
      issuesByTool[name] = arraySchemaIssues(tool.inputSchema);
      const emptyArrays = emptyArraySchemas(tool.inputSchema);
      // Root add/replace branches expose eight ports; v5 local-handler branches add two.
      expect(emptyArrays).toHaveLength(10);
      for (const schema of emptyArrays) {
        expect(schema.minItems).toBe(0);
        expect(schema.items).toMatchObject({
          type: "object",
          properties: { id: { type: "string" } },
        });
      }
    }
    expect(issuesByTool).toEqual({
      mutate_standalone_workflow: [],
      submit_workflow_improvement_proposal: [],
    });
    expect(arraySchemaIssues({ type: "array", items: [] })).toEqual([
      "$.items must be a schema object, not a tuple array",
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("branch mutation ports remain exactly empty for add and replace", () => {
  const step = {
    id: "route",
    title: "Route",
    kind: "branch",
    dependsOn: [],
    dependencyJoin: { kind: "all" },
    inputPorts: [],
    outputPorts: [],
    source: { kind: "workflow_input", inputId: "route" },
    outcomes: [
      { id: "docs", label: "Docs", match: { kind: "equals", value: "docs" } },
      { id: "code", label: "Code", match: { kind: "equals", value: "code" } },
    ],
  };
  const port = { id: "forbidden", schema: { type: "string" }, required: true };
  for (const type of [
    "add_step_v4",
    "replace_step_v4",
    "add_step_v5",
    "replace_step_v5",
  ] as const) {
    const mutation = { type, ...(type.startsWith("replace_") ? { stepId: "route" } : {}), step };
    expect(workflowDraftMutationSchema.safeParse(mutation).success).toBe(true);
    for (const key of ["inputPorts", "outputPorts"] as const) {
      expect(
        workflowDraftMutationSchema.safeParse({ ...mutation, step: { ...step, [key]: [port] } })
          .success,
      ).toBe(false);
      expect(
        workflowDraftMutationSchema.safeParse({ ...mutation, step: { ...step, [key]: {} } })
          .success,
      ).toBe(false);
    }
  }
});
