import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type {
  AgentSessionOrchestrationOperation,
  UpdateWorkflowAuthoringProposalRequest,
  WorkflowAuthoringProposal,
} from "@agent-canvas/shared";
import { updateWorkflowAuthoringProposalRequestSchema } from "@agent-canvas/shared/schemas/workflow-authoring-proposal";
import { isLoopbackRequest } from "../auth/signed-mutations";
import { workflowPrimitiveDiscovery } from "@agent-canvas/shared";
import {
  WORKFLOW_PRIMITIVE_AUTHORING_OPERATIONS,
  type WorkflowPrimitiveAuthoringOperation,
} from "./primitive-authoring-access";
import { readWorkflowProposalForAgent, workflowProposalReadSchema } from "./authoring-tool-results";
import {
  workflowProjectInspectionSchema,
  type createWorkflowAuthoringProjectAccess,
} from "./authoring-project-access";

const OPERATIONS = ["workflow.authoring.read", "workflow.authoring.update"] as const;

export async function handleWorkflowAuthoringMcpHttpRoute({
  request,
  response,
  url,
  expectedHost,
  authenticate,
  authorize,
  binding,
  get,
  update,
  primitives,
  projects,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  expectedHost: string;
  authenticate: (token: string) => {
    sessionId: string;
    operations: AgentSessionOrchestrationOperation[];
  };
  authorize: (
    token: string,
    operation: AgentSessionOrchestrationOperation,
  ) => { sessionId: string };
  binding: (sessionId: string) => { proposalId: string; ownerHostId: string } | undefined;
  get: (binding: { proposalId: string; ownerHostId: string }) => Promise<WorkflowAuthoringProposal>;
  update: (
    binding: { proposalId: string; ownerHostId: string },
    sessionId: string,
    input: UpdateWorkflowAuthoringProposalRequest,
  ) => Promise<WorkflowAuthoringProposal>;
  primitives?: (
    binding: { proposalId: string; ownerHostId: string },
    sessionId: string,
    operation: WorkflowPrimitiveAuthoringOperation,
    request: Record<string, unknown>,
  ) => Promise<unknown>;
  projects?: ReturnType<typeof createWorkflowAuthoringProjectAccess>;
}) {
  if (url.pathname !== "/mcp/workflow-authoring") return false;
  const fail = (status: number, message: string) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
    return true;
  };
  if (!isLoopbackRequest(request) || request.headers.host !== expectedHost)
    return fail(403, "Workflow authoring MCP requires its exact loopback host.");
  if (request.method !== "POST") return fail(405, "Method not allowed.");
  const token =
    typeof request.headers.authorization === "string"
      ? request.headers.authorization.match(/^Bearer ([A-Za-z0-9_-]{20,256})$/)?.[1]
      : undefined;
  if (!token) return fail(401, "Workflow authoring capability required.");
  let sessionId: string;
  let bound: { proposalId: string; ownerHostId: string } | undefined;
  try {
    const auth = authenticate(token);
    if (
      auth.operations.length !== OPERATIONS.length ||
      OPERATIONS.some((operation) => !auth.operations.includes(operation))
    ) {
      return fail(403, "Capability is not scoped to workflow authoring.");
    }
    sessionId = auth.sessionId;
    bound = binding(sessionId);
  } catch {
    return fail(401, "Workflow authoring capability is unavailable.");
  }
  if (!bound) return fail(403, "Session is not bound to a workflow proposal.");
  const proposalBinding = bound;
  const server = new McpServer({ name: "agent-canvas-workflow-authoring", version: "1.0.0" });
  const text = (value: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  });
  if (projects)
    server.registerTool(
      "inspect_workflow_project",
      {
        title: "Inspect approved project source",
        description:
          "Discover registered project checkouts on this authoring host with operation list and an optional project-name query. Use the returned contextId with list_files or read_file and a relative path to inspect scripts such as bin/release, manifests and documentation. Follow next requests for complete files or listings. Read-only: this never executes commands, changes source or deploys anything.",
        inputSchema: workflowProjectInspectionSchema,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
      async (input) => {
        authorize(token, "workflow.authoring.read");
        return text(await projects(input));
      },
    );
  server.registerTool(
    "discover_workflow_primitives",
    {
      title: "Discover workflow primitives",
      description:
        "Read the schema-v5 contracts and activation status before proposing state, scripts, schedules, or persistent event processing.",
      inputSchema: z.object({}).strict(),
    },
    async () => {
      authorize(token, "workflow.authoring.read");
      return text(
        primitives
          ? await primitives(proposalBinding, sessionId, "discover", {})
          : workflowPrimitiveDiscovery(),
      );
    },
  );
  if (primitives)
    server.registerTool(
      "prepare_workflow_primitive",
      {
        title: "Prepare workflow building blocks",
        description:
          "Discover contracts and catalogs; prepare runtime and inputs with runtime.prepare; register and check event triggers with trigger.prepare; publish scripts, prepare environments and run checks. Preparation returns actual readiness or a concrete blocker and never starts the workflow. Read preparation contracts before calling these operations. Follow returned next requests for complete source.",
        inputSchema: z
          .object({
            operation: z.enum(WORKFLOW_PRIMITIVE_AUTHORING_OPERATIONS),
            request: z.record(z.string(), z.unknown()).default({}),
          })
          .strict(),
      },
      async ({ operation, request }) => {
        authorize(
          token,
          operation === "discover" ||
            operation === "contracts" ||
            operation === "catalog" ||
            operation === "trigger.sources" ||
            operation === "script.read"
            ? "workflow.authoring.read"
            : "workflow.authoring.update",
        );
        const result = await primitives(proposalBinding, sessionId, operation, request);
        if (JSON.stringify(result).length > 12_000)
          return text({
            message:
              "The result is retained in the proposal. Read the indicated sections for validation and check receipts.",
            proposal: readWorkflowProposalForAgent(await get(proposalBinding)),
          });
        return text(result);
      },
    );
  server.registerTool(
    "get_workflow_proposal",
    {
      title: "Read workflow proposal",
      description:
        "Read the staged candidate, revision, validation and check receipts. Large results return exact section/next requests; follow them through this tool without filesystem access.",
      inputSchema: workflowProposalReadSchema,
    },
    async (input) => {
      authorize(token, "workflow.authoring.read");
      return text(readWorkflowProposalForAgent(await get(proposalBinding), input));
    },
  );
  server.registerTool(
    "update_workflow_proposal",
    {
      title: "Update staged workflow proposal",
      description:
        "Submit a new workflow candidate or exact-revision graph mutations. Existing saved workflows are never changed by this tool.",
      // Keep the tool menu compact. Exact contracts are available through discovery;
      // the same strict shared schema still validates every submitted payload below.
      inputSchema: z
        .object({
          expectedRevision: z.number().int().nonnegative(),
          executable: z.record(z.string(), z.unknown()).optional(),
          layout: z.record(z.string(), z.unknown()).optional(),
          mutations: z.array(z.record(z.string(), z.unknown())).optional(),
        })
        .strict(),
    },
    async (input) => {
      authorize(token, "workflow.authoring.update");
      return text(
        readWorkflowProposalForAgent(
          await update(
            proposalBinding,
            sessionId,
            updateWorkflowAuthoringProposalRequestSchema.parse(input),
          ),
        ),
      );
    },
  );
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  response.once("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(request, response);
  } catch {
    if (!response.headersSent) fail(500, "Workflow authoring tool failed.");
    else if (!response.writableEnded) response.end();
  }
  return true;
}
