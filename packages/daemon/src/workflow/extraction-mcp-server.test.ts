import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WORKFLOW_DOCUMENT_SCHEMA_VERSION } from "@agent-canvas/shared";
import {
  createWorkflowExtractionMcpServer,
  type WorkflowExtractionMcpOrchestration,
} from "./extraction-mcp-server";

function submission() {
  return {
    expectedGeneration: 2,
    idempotencyKey: "submit-1",
    executable: {
      documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
      title: "Extracted workflow",
      triggers: [{ id: "manual", kind: "manual" as const }],
      inputs: [],
      outputs: [],
      steps: [
        {
          id: "step-1",
          title: "Run",
          kind: "action" as const,
          capability: { capabilityId: "run", version: 1 },
          dependsOn: [],
          dependencyJoin: "all" as const,
          inputPorts: [],
          outputPorts: [],
        },
      ],
      dataBindings: [],
      policies: { failureMode: "fail_fast" as const },
    },
    rationale: "Retains the repeatable path.",
    evaluationCases: [
      {
        id: "case-1",
        revision: 1 as const,
        title: "Step completes",
        inputs: {},
        expected: {
          evaluator: { id: "workflow-output-assertions" as const, version: 1 as const },
          assertions: [
            {
              id: "step-completes",
              operator: "equals" as const,
              target: { kind: "step_status" as const, stepId: "step-1" },
              expected: "completed",
            },
          ],
        },
      },
    ],
  };
}

test("workflow extraction MCP exposes only context and atomic submit with server-derived actor", async () => {
  const authorizations: string[] = [];
  const calls: unknown[] = [];
  const orchestration = {
    assertAuthoringBinding: (extractionId, actor) => {
      calls.push({ operation: "assert", extractionId, actor });
    },
    resolveContext: (extractionId, request, actor) => {
      calls.push({ operation: "context", extractionId, request, actor });
      return { extraction: { id: extractionId }, context: { ephemeral: true, sources: [] } };
    },
    submitDraft: (extractionId, request, actor) => {
      calls.push({ operation: "submit", extractionId, request, actor });
      return { extraction: { id: extractionId, state: "submitted" }, replayed: false };
    },
  } satisfies WorkflowExtractionMcpOrchestration;
  const server = createWorkflowExtractionMcpServer({
    extractionId: "workflow-extraction-1",
    orchestration,
    authorize: (operation) => {
      authorizations.push(operation);
      return { sessionId: "authoring-session" };
    },
  });
  const client = new Client({ name: "workflow-extraction-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
    "resolve_workflow_extraction_context",
    "submit_workflow_extraction_draft",
  ]);
  await client.callTool({
    name: "resolve_workflow_extraction_context",
    arguments: { expectedGeneration: 1 },
  });
  await client.callTool({ name: "submit_workflow_extraction_draft", arguments: submission() });

  expect(authorizations).toEqual(["workflow.extraction.context", "workflow.extraction.submit"]);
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
    {
      operation: "assert",
      extractionId: "workflow-extraction-1",
      actor: { kind: "agent", id: "authoring-session" },
    },
    expect.objectContaining({
      operation: "submit",
      extractionId: "workflow-extraction-1",
      actor: { kind: "agent", id: "authoring-session" },
    }),
  ]);
  const forged = await client.callTool({
    name: "submit_workflow_extraction_draft",
    arguments: { ...submission(), actor: { kind: "system", id: "forged" } },
  });
  expect(forged.isError).toBe(true);

  await Promise.all([client.close(), server.close()]);
});
