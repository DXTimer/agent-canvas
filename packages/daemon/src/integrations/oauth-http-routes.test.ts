import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { handleIntegrationHttpRoute } from "./http-routes";

const expectedHost = "127.0.0.1:4127";

test("OAuth callback accepts only the exact loopback host and does not reflect provider input", async () => {
  const attacker = fakeResponse();
  await expect(
    route(
      request("attacker.example", "127.0.0.1"),
      attacker.value,
      new URL("http://attacker.example/api/integrations/oauth/callback?state=x&code=y"),
      async () => undefined,
    ),
  ).rejects.toThrow("exact loopback");

  const failed = fakeResponse();
  await route(
    request(expectedHost, "127.0.0.1"),
    failed.value,
    new URL(
      `http://${expectedHost}/api/integrations/oauth/callback?error=${encodeURIComponent("<script>steal()</script>")}`,
    ),
    async () => {
      throw new Error("provider supplied secret detail");
    },
  );
  expect(failed.status).toBe(400);
  expect(failed.body).not.toContain("script");
  expect(failed.body).not.toContain("secret detail");
  expect(failed.headers["cache-control"]).toBe("no-store");
});

test("OAuth callback completes the flow and returns a self-closing no-store page", async () => {
  const completed: string[][] = [];
  const response = fakeResponse();
  await route(
    request(expectedHost, "::1"),
    response.value,
    new URL(`http://${expectedHost}/api/integrations/oauth/callback?state=state-1&code=code-1`),
    async (state, code) => {
      completed.push([state, code]);
    },
  );
  expect(completed).toEqual([["state-1", "code-1"]]);
  expect(response.status).toBe(200);
  expect(response.headers["content-type"]).toContain("text/html");
  expect(response.body).toContain("window.close");
});

function route(
  requestValue: IncomingMessage,
  response: ServerResponse,
  url: URL,
  complete: (state: string, code: string) => Promise<unknown>,
) {
  return handleIntegrationHttpRoute({
    request: requestValue,
    response,
    url,
    catalog: {} as never,
    authorizations: {} as never,
    fulfillment: {} as never,
    routeVerification: {} as never,
    oauth: { complete } as never,
    expectedHost,
  });
}

function request(host: string, remoteAddress: string) {
  return {
    method: "GET",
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
