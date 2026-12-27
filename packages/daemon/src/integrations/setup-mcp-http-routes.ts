import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isLoopbackRequest } from "../auth/signed-mutations";
import {
  createIntegrationSetupMcpServer,
  type AgentSourceMcpAuthority,
  type AgentWorkOrchestration,
  type IntegrationSetupOrchestration,
  type CredentialBackendSetupOrchestration,
  type WorkflowAuthoringOrchestration,
  type WorkflowImprovementOrchestration,
  type GenericWebhookMcpAuthority,
} from "./setup-mcp-server";
import type { AgentSessionOrchestrationOperation } from "@agent-canvas/shared";

export async function handleIntegrationSetupMcpHttpRoute({
  request,
  response,
  url,
  expectedHost,
  orchestration,
  agentWork,
  agentSources,
  workflowAuthoring,
  workflowImprovement,
  authenticateAgentSession,
  authorizeAgentSession,
  credentialBackends,
  genericWebhook,
  genericWebhookPoller,
  workflowHeraldManagement,
  automations,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  expectedHost: string;
  orchestration: IntegrationSetupOrchestration;
  agentWork: AgentWorkOrchestration;
  agentSources: AgentSourceMcpAuthority["orchestration"];
  workflowAuthoring?: WorkflowAuthoringOrchestration;
  workflowImprovement?: WorkflowImprovementOrchestration;
  authenticateAgentSession: (token: string) => {
    sessionId: string;
    operations?: AgentSessionOrchestrationOperation[];
  };
  authorizeAgentSession: (
    token: string,
    operation: AgentSessionOrchestrationOperation,
  ) => { sessionId: string };
  credentialBackends?: CredentialBackendSetupOrchestration;
  genericWebhook?: GenericWebhookMcpAuthority["service"];
  genericWebhookPoller?: GenericWebhookMcpAuthority["poller"];
  workflowHeraldManagement?: GenericWebhookMcpAuthority["heraldManagement"];
  automations?: Omit<import("../automations/mcp-tools").AutomationMcpAuthority, "authorize">;
}) {
  if (url.pathname !== "/mcp/agent-canvas") return false;
  if (!isLoopbackRequest(request) || request.headers.host !== expectedHost) {
    sendMcpError(
      response,
      403,
      -32000,
      "Agent Canvas setup MCP is available only through its exact loopback endpoint.",
    );
    return true;
  }
  if (request.method !== "POST") {
    sendMcpError(response, 405, -32000, "Method not allowed.", { allow: "POST" });
    return true;
  }

  let agentToken: string | undefined;
  if (request.headers.authorization !== undefined) {
    agentToken = bearerToken(request.headers.authorization);
    if (!agentToken) {
      sendMcpError(response, 401, -32001, "A valid agent-session bearer capability is required.");
      return true;
    }
    try {
      const authenticated = authenticateAgentSession(agentToken);
      if (
        authenticated.operations?.some(
          (operation) =>
            operation.startsWith("workflow.extraction.") ||
            operation.startsWith("workflow.authoring."),
        )
      ) {
        sendMcpError(
          response,
          403,
          -32002,
          "Workflow-extraction capabilities are accepted only by the dedicated extraction MCP.",
        );
        return true;
      }
    } catch {
      sendMcpError(response, 401, -32001, "Agent-session capability is unavailable.");
      return true;
    }
  }
  const server = createIntegrationSetupMcpServer({
    orchestration,
    agentWork: agentToken
      ? {
          orchestration: agentWork,
          authorize: (operation) => authorizeAgentSession(agentToken!, operation),
        }
      : undefined,
    agentSources: agentToken
      ? {
          orchestration: agentSources,
          authorize: (operation) => authorizeAgentSession(agentToken!, operation),
        }
      : undefined,
    workflowAuthoring:
      agentToken && workflowAuthoring
        ? {
            orchestration: workflowAuthoring,
            authorize: (operation) => authorizeAgentSession(agentToken!, operation),
          }
        : undefined,
    workflowImprovement:
      agentToken && workflowImprovement
        ? {
            orchestration: workflowImprovement,
            authorize: (operation) => authorizeAgentSession(agentToken!, operation),
          }
        : undefined,
    credentialBackends,
    automations:
      agentToken && automations
        ? {
            ...automations,
            authorize: (operation) => authorizeAgentSession(agentToken!, operation),
          }
        : undefined,
    genericWebhook:
      agentToken && genericWebhook
        ? {
            service: genericWebhook,
            poller: genericWebhookPoller,
            heraldManagement: workflowHeraldManagement,
            authorize: (operation) => authorizeAgentSession(agentToken!, operation),
          }
        : undefined,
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

function bearerToken(value: string | string[]) {
  if (Array.isArray(value)) return undefined;
  const match = value.match(/^Bearer ([A-Za-z0-9_-]{20,256})$/);
  return match?.[1];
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
