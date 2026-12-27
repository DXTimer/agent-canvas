import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isLoopbackRequest } from "../auth/signed-mutations";
import type { ManagedCredentialBroker } from "./managed-credential-broker";
import type { createContextCapabilityGrants } from "./capability-grants";
import { createIntegrationMcpServer } from "./integration-mcp-server";

type McpDatabase = Parameters<typeof createIntegrationMcpServer>[0]["db"];
type CapturePostgres = Parameters<typeof createIntegrationMcpServer>[0]["capturePostgres"];
type CaptureBetterStackUptime = Parameters<
  typeof createIntegrationMcpServer
>[0]["captureBetterStackUptime"];

export async function handleIntegrationMcpHttpRoute({
  request,
  response,
  url,
  db,
  broker,
  expectedHost,
  grants,
  capturePostgres,
  captureBetterStackUptime,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  db: McpDatabase;
  broker: ManagedCredentialBroker;
  expectedHost: string;
  grants: ReturnType<typeof createContextCapabilityGrants>;
  capturePostgres: CapturePostgres;
  captureBetterStackUptime: CaptureBetterStackUptime;
}) {
  const match = url.pathname.match(/^\/mcp\/integrations\/([^/]+)$/);
  if (!match) return false;

  if (!isLoopbackRequest(request) || request.headers.host !== expectedHost) {
    sendMcpError(
      response,
      403,
      -32000,
      "Integration MCP is available only through its exact loopback endpoint.",
    );
    return true;
  }
  if (request.method !== "POST") {
    sendMcpError(response, 405, -32000, "Method not allowed.", { allow: "POST" });
    return true;
  }

  const instanceId = decodeURIComponent(match[1]);
  if (!/^[a-z][a-z0-9-]{0,127}$/.test(instanceId)) {
    sendMcpError(response, 400, -32600, "Integration MCP instance id is invalid.");
    return true;
  }
  if (!broker.status().available) {
    sendMcpError(response, 503, -32603, "The host credential broker is unavailable.");
    return true;
  }

  const token = bearerToken(request.headers.authorization);
  const server = createIntegrationMcpServer({
    db,
    instanceId,
    broker,
    capturePostgres,
    captureBetterStackUptime,
    authorizeTool: (input) => grants.authorize(token, input),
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
    if (!response.headersSent) {
      sendMcpError(response, 500, -32603, "Internal MCP server error.");
    } else if (!response.writableEnded) {
      response.end();
    }
  }
  return true;
}

function bearerToken(value: string | string[] | undefined) {
  if (typeof value !== "string" || !value.startsWith("Bearer ")) return undefined;
  const token = value.slice("Bearer ".length);
  return token && !/\s/.test(token) ? token : undefined;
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
