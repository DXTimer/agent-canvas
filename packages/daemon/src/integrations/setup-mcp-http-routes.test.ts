import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { handleIntegrationSetupMcpHttpRoute } from "./setup-mcp-http-routes";

function request(
  remoteAddress: string,
  method = "POST",
  host = "127.0.0.1:4127",
  authorization?: string,
) {
  return {
    method,
    headers: { host, authorization },
    socket: { remoteAddress },
  } as unknown as IncomingMessage;
}

function response() {
  const captured = { status: 0, body: "" };
  const target = {
    writeHead(status: number) {
      captured.status = status;
      return target;
    },
    end(body = "") {
      captured.body = body;
    },
  } as unknown as ServerResponse;
  return { captured, target };
}

const orchestration = {
  snapshot: async () => ({ hostId: "host-1", definitions: [], instances: [], setupPlans: [] }),
  proposeSetup: async () => {
    throw new Error("not used");
  },
  requestAuthorization: async () => {
    throw new Error("not used");
  },
  getAuthorizationRequest: async () => undefined,
  verify: async () => {
    throw new Error("not used");
  },
} as never;
const agentWork = {} as never;
const agentSources = {} as never;
const authenticateAgentSession = () => ({ sessionId: "session-1" });
const authorizeAgentSession = () => ({ sessionId: "session-1" });

test("setup MCP fails closed outside its exact loopback endpoint", async () => {
  for (const incoming of [
    request("10.0.0.8"),
    request("127.0.0.1", "POST", "localhost:4127"),
    request("127.0.0.1", "GET"),
  ]) {
    const { captured, target } = response();
    expect(
      await handleIntegrationSetupMcpHttpRoute({
        request: incoming,
        response: target,
        url: new URL("http://127.0.0.1:4127/mcp/agent-canvas"),
        expectedHost: "127.0.0.1:4127",
        orchestration,
        agentWork,
        agentSources,
        authenticateAgentSession,
        authorizeAgentSession,
      }),
    ).toBe(true);
    expect(captured.status).toBe(incoming.method === "GET" ? 405 : 403);
    expect(captured.body).not.toMatch(/secret|token|password/i);
  }
});

test("setup MCP rejects malformed or unavailable agent capabilities before reading MCP input", async () => {
  for (const [authorization, authenticate] of [
    ["Basic dXNlcjpwYXNz", authenticateAgentSession],
    [
      "Bearer invalid-agent-session-capability",
      () => {
        throw new Error("revoked");
      },
    ],
  ] as const) {
    const { captured, target } = response();
    await handleIntegrationSetupMcpHttpRoute({
      request: request("127.0.0.1", "POST", "127.0.0.1:4127", authorization),
      response: target,
      url: new URL("http://127.0.0.1:4127/mcp/agent-canvas"),
      expectedHost: "127.0.0.1:4127",
      orchestration,
      agentWork,
      agentSources,
      authenticateAgentSession: authenticate,
      authorizeAgentSession,
    });
    expect(captured.status).toBe(401);
    expect(captured.body).not.toContain(authorization);
  }
});
