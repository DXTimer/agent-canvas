import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  WORKFLOW_EXTRACTION_AGENT_OPERATIONS,
  type AgentSessionOrchestrationOperation,
} from "@agent-canvas/shared";
import { isLoopbackRequest } from "../auth/signed-mutations";
import {
  createWorkflowExtractionMcpServer,
  type WorkflowExtractionMcpOrchestration,
} from "./extraction-mcp-server";

export type WorkflowExtractionMcpRouteOrchestration = WorkflowExtractionMcpOrchestration & {
  getForAuthoringSession(sessionId: string): {
    extraction: { id: string; orchestrationCapabilityId?: string };
  };
};

export async function handleWorkflowExtractionMcpHttpRoute({
  request,
  response,
  url,
  expectedHost,
  orchestration,
  authenticateAgentSession,
  authorizeAgentSession,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  expectedHost: string;
  orchestration: WorkflowExtractionMcpRouteOrchestration;
  authenticateAgentSession: (token: string) => {
    capabilityId: string;
    sessionId: string;
    operations: AgentSessionOrchestrationOperation[];
  };
  authorizeAgentSession: (
    token: string,
    operation: AgentSessionOrchestrationOperation,
  ) => { capabilityId: string; sessionId: string };
}) {
  if (url.pathname !== "/mcp/workflow-extraction") return false;
  if (!isLoopbackRequest(request) || request.headers.host !== expectedHost) {
    sendMcpError(
      response,
      403,
      -32000,
      "Workflow extraction MCP requires its exact loopback host.",
    );
    return true;
  }
  if (request.method !== "POST") {
    sendMcpError(response, 405, -32000, "Method not allowed.", { allow: "POST" });
    return true;
  }
  const token = bearerToken(request.headers.authorization);
  if (!token) {
    sendMcpError(response, 401, -32001, "A workflow-extraction bearer capability is required.");
    return true;
  }
  let authenticated: ReturnType<typeof authenticateAgentSession>;
  try {
    authenticated = authenticateAgentSession(token);
  } catch {
    sendMcpError(response, 401, -32001, "Workflow-extraction capability is unavailable.");
    return true;
  }
  const expectedOperations = [...WORKFLOW_EXTRACTION_AGENT_OPERATIONS];
  if (
    authenticated.operations.length !== expectedOperations.length ||
    expectedOperations.some((operation) => !authenticated.operations.includes(operation))
  ) {
    sendMcpError(response, 403, -32002, "Capability is not scoped exactly to workflow extraction.");
    return true;
  }
  let extraction: ReturnType<typeof orchestration.getForAuthoringSession>["extraction"];
  try {
    extraction = orchestration.getForAuthoringSession(authenticated.sessionId).extraction;
  } catch {
    sendMcpError(
      response,
      403,
      -32002,
      "Capability session is not bound to a workflow extraction.",
    );
    return true;
  }
  if (extraction.orchestrationCapabilityId !== authenticated.capabilityId) {
    sendMcpError(response, 403, -32002, "Capability is not the one bound to this extraction.");
    return true;
  }
  const server = createWorkflowExtractionMcpServer({
    extractionId: extraction.id,
    orchestration,
    authorize: (operation) => {
      const authorized = authorizeAgentSession(token, operation);
      if (authorized.capabilityId !== authenticated.capabilityId) {
        throw new Error("Workflow extraction capability identity changed.");
      }
      return authorized;
    },
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  response.once("close", () => {
    void transport.close().catch(() => undefined);
    void server.close().catch(() => undefined);
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(request, response);
  } catch {
    if (!response.headersSent) sendMcpError(response, 500, -32603, "Internal MCP server error.");
    else if (!response.writableEnded) response.end();
  }
  return true;
}

function bearerToken(value: string | string[] | undefined) {
  if (Array.isArray(value) || !value) return undefined;
  return value.match(/^Bearer ([A-Za-z0-9_-]{20,256})$/)?.[1];
}

function sendMcpError(
  response: ServerResponse,
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
) {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}
