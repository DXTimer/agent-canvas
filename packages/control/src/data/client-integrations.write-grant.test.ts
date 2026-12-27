import { afterEach, expect, mock, test } from "bun:test";

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;

afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
  mock.restore();
});

test("binds provider write approval to a protected issue_write_grant ceremony", async () => {
  mock.module("@simplewebauthn/browser", () => ({
    startAuthentication: async () => ({ id: "credential-1", assertion: "authenticator" }),
    startRegistration: async () => ({}),
  }));
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      PublicKeyCredential: function PublicKeyCredential() {},
      location: { protocol: "http:", hostname: "localhost" },
    },
  });
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url: String(input), body });
    if (String(input).endsWith("/presence/options")) {
      return Response.json({
        challengeId: "challenge-1",
        actionDigest: "a".repeat(64),
        options: {},
      });
    }
    return Response.json({
      request: { id: "request-1", state: "fulfilled" },
      grant: { id: "grant-1", state: "active" },
    });
  }) as unknown as typeof fetch;
  const { integrationApi } = await import(`./client-integrations.ts?write-grant=${Date.now()}`);

  await integrationApi.approveProviderWriteGrant({
    id: "request-1",
    connectionId: "connection-1",
    capability: "page.update",
    resourceScope: "page:roadmap",
    state: "awaiting_user",
    expiresAt: "2026-07-18T04:00:00.000Z",
    createdAt: "2026-07-18T03:00:00.000Z",
    updatedAt: "2026-07-18T03:00:00.000Z",
  });

  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatchObject({
    url: "http://localhost:43187/api/human-control/presence/options",
    body: {
      action: "issue_write_grant",
      authorizationRequestId: "request-1",
    },
  });
  expect(calls[0].body.payloadDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(calls[0].body.payloadSalt).toMatch(/^[a-f0-9]{64}$/);
  expect(calls[1]).toMatchObject({
    url: "http://localhost:43187/api/human-control/provider-write-grant-requests/request-1/approve",
    body: {
      challengeId: "challenge-1",
      presenceResponse: { id: "credential-1", assertion: "authenticator" },
      actionDigest: "a".repeat(64),
      payloadDigest: calls[0].body.payloadDigest,
      payloadSalt: calls[0].body.payloadSalt,
    },
  });
});
