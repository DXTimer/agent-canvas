import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HostCredentialBroker } from "./credential-broker";
import type { createContextCapabilityGrants } from "./capability-grants";
import { handleIntegrationMcpHttpRoute } from "./integration-mcp-http-routes";

const expectedHost = "127.0.0.1:4127";
const broker = {
  status: () => ({
    backend: "macos_keychain",
    available: true,
    hostBound: true,
    portable: false,
  }),
} as HostCredentialBroker;
const db = { prepare: () => ({ get: () => undefined, run: () => undefined }) };
const grants = {
  authorize: () => ({ grantId: "grant-1", sessionId: "session-1", setupPlanId: "plan-1" }),
} as unknown as ReturnType<typeof createContextCapabilityGrants>;
const capturePostgres = async () => {
  throw new Error("Capture should not run in boundary rejection tests.");
};
const captureBetterStackUptime = async () => {
  throw new Error("Capture should not run in boundary rejection tests.");
};

test("integration MCP rejects DNS-rebinding and remote requests before reading credentials", async () => {
  for (const [host, remoteAddress] of [
    ["attacker.example", "127.0.0.1"],
    [expectedHost, "100.64.0.12"],
  ]) {
    const response = fakeResponse();
    await handleIntegrationMcpHttpRoute({
      request: fakeRequest("POST", host, remoteAddress),
      response: response.value,
      url: new URL(`http://${host}/mcp/integrations/postgresql-test`),
      db,
      broker,
      expectedHost,
      grants,
      capturePostgres,
      captureBetterStackUptime,
    });
    expect(response.status).toBe(403);
    expect(JSON.parse(response.body).error.message).toContain("exact loopback endpoint");
  }
});

test("integration MCP exposes only POST on its exact loopback endpoint", async () => {
  const response = fakeResponse();
  await handleIntegrationMcpHttpRoute({
    request: fakeRequest("GET", expectedHost, "127.0.0.1"),
    response: response.value,
    url: new URL(`http://${expectedHost}/mcp/integrations/postgresql-test`),
    db,
    broker,
    expectedHost,
    grants,
    capturePostgres,
    captureBetterStackUptime,
  });
  expect(response.status).toBe(405);
  expect(response.headers.allow).toBe("POST");
});

function fakeRequest(method: string, host: string, remoteAddress: string) {
  return {
    method,
    headers: { host },
    socket: { remoteAddress },
  } as IncomingMessage;
}

function fakeResponse() {
  const state = {
    status: 0,
    headers: {} as Record<string, string>,
    body: "",
    value: undefined as unknown as ServerResponse,
  };
  state.value = {
    writeHead(status: number, headers: Record<string, string>) {
      state.status = status;
      state.headers = headers;
      return this;
    },
    end(body?: string) {
      state.body = body ?? "";
      return this;
    },
  } as unknown as ServerResponse;
  return state;
}
