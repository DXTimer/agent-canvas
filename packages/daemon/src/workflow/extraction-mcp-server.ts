import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  ResolveWorkflowExtractionContextRequest,
  SubmitWorkflowExtractionDraftRequest,
  WorkflowActor,
} from "@agent-canvas/shared";
import type { AgentSessionOrchestrationOperation } from "@agent-canvas/shared";
import {
  resolveWorkflowExtractionContextRequestSchema,
  submitWorkflowExtractionDraftRequestSchema,
} from "@agent-canvas/shared/schemas/workflow-extraction";

export type WorkflowExtractionMcpOrchestration = {
  resolveContext(
    extractionId: string,
    request: ResolveWorkflowExtractionContextRequest,
    actor: WorkflowActor,
  ): unknown | Promise<unknown>;
  submitDraft(
    extractionId: string,
    request: SubmitWorkflowExtractionDraftRequest,
    actor: WorkflowActor,
  ): unknown | Promise<unknown>;
  assertAuthoringBinding(extractionId: string, actor: WorkflowActor): unknown;
};

export type WorkflowExtractionMcpAuthority = {
  extractionId: string;
  orchestration: WorkflowExtractionMcpOrchestration;
  authorize(
    operation: Extract<AgentSessionOrchestrationOperation, `workflow.extraction.${string}`>,
  ): { sessionId: string };
};

export function createWorkflowExtractionMcpServer(authority: WorkflowExtractionMcpAuthority) {
  const server = new McpServer({ name: "agent-canvas-workflow-extraction", version: "1.0.0" });

  server.registerTool(
    "resolve_workflow_extraction_context",
    {
      title: "Resolve workflow extraction context",
      description:
        "Resolve only the extraction reservation's authorized included roots into bounded sanitized context. Excluded roots are access-checked but never enter the returned context.",
      inputSchema: resolveWorkflowExtractionContextRequestSchema,
    },
    async (request) => {
      const authenticated = authority.authorize("workflow.extraction.context");
      const actor = { kind: "agent" as const, id: authenticated.sessionId };
      authority.orchestration.assertAuthoringBinding(authority.extractionId, actor);
      return text(
        await authority.orchestration.resolveContext(authority.extractionId, request, actor),
      );
    },
  );

  server.registerTool(
    "submit_workflow_extraction_draft",
    {
      title: "Submit workflow extraction draft",
      description:
        "Atomically submit one inactive workflow draft, immutable initial executable provenance, and at least one exact evaluation case for this extraction. This tool cannot activate or generically mutate workflows.",
      inputSchema: submitWorkflowExtractionDraftRequestSchema,
    },
    async (request) => {
      const authenticated = authority.authorize("workflow.extraction.submit");
      const actor = { kind: "agent" as const, id: authenticated.sessionId };
      authority.orchestration.assertAuthoringBinding(authority.extractionId, actor);
      return text(
        await authority.orchestration.submitDraft(authority.extractionId, request, actor),
      );
    },
  );

  return server;
}

function text(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}
