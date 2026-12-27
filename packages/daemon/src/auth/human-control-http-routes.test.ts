import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import {
  handleHumanControlHttpRoute,
  requireProtectedControlRequest,
} from "./human-control-http-routes";

const allowedOrigin = "http://localhost:5173";

test("same-origin browser status reads work without Origin while mutations remain protected", async () => {
  const incoming = sameOriginRead();
  expect(requireProtectedControlRequest(incoming, [allowedOrigin])).toBe(allowedOrigin);
  const response = fakeResponse();
  await handleHumanControlHttpRoute({
    request: incoming,
    response: response.value,
    url: new URL(`${allowedOrigin}/api/human-control/status`),
    humanControl: baseHumanControl(),
    fulfillment: baseFulfillment(),
    allowedOrigins: [allowedOrigin],
  });
  expect(response.status).toBe(200);
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    incoming.method = method;
    expect(() => requireProtectedControlRequest(incoming, [allowedOrigin])).toThrow(
      "approved browser origin",
    );
  }
});

test("same-origin fallback rejects missing metadata, foreign authorities and explicit invalid origins", () => {
  const cases: Array<Partial<IncomingMessage["headers"]>> = [
    { "sec-fetch-site": undefined },
    { "sec-fetch-site": "same-site" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "none" },
    { referer: undefined },
    { referer: "invalid-url" },
    { referer: "http://attacker.example/" },
    { referer: "http://localhost:5174/" },
    { referer: "http://user@localhost:5173/" },
    { host: "attacker.example" },
    { host: undefined },
    { origin: "null" },
    { origin: "" },
    { origin: "http://attacker.example" },
  ];
  for (const headers of cases) {
    const incoming = sameOriginRead();
    Object.assign(incoming.headers, headers);
    expect(() => requireProtectedControlRequest(incoming, [allowedOrigin])).toThrow(
      "approved browser origin",
    );
  }
  expect(() => requireProtectedControlRequest(sameOriginRead(), [])).toThrow(
    "approved browser origin",
  );
  const remote = sameOriginRead();
  Object.assign(remote, { socket: { remoteAddress: "192.0.2.1" } });
  expect(() => requireProtectedControlRequest(remote, [allowedOrigin])).toThrow("local host");
});

function sameOriginRead() {
  const incoming = request("GET", {}, allowedOrigin);
  delete incoming.headers.origin;
  Object.assign(incoming.headers, {
    host: "localhost:5173",
    referer: `${allowedOrigin}/?view=sources`,
    "sec-fetch-site": "same-origin",
  });
  return incoming;
}

test("fleet secret approval rejects signed peers even through loopback", async () => {
  const incoming = request("POST", {}, allowedOrigin);
  incoming.headers["x-agent-canvas-host-id"] = "paired-peer";
  const response = fakeResponse();
  let called = false;
  await handleHumanControlHttpRoute({
    request: incoming,
    response: response.value,
    url: new URL("http://127.0.0.1/api/human-control/secret-access/review/approve"),
    humanControl: baseHumanControl(),
    fulfillment: baseFulfillment(),
    allowedOrigins: [allowedOrigin],
    secretAccess: {
      approve: async () => {
        called = true;
        return {} as never;
      },
    },
  });
  expect(response.status).toBe(403);
  expect(called).toBe(false);
});

test("fleet secret approval validates its complete presence envelope before mutation", async () => {
  const response = fakeResponse();
  let called = false;
  await handleHumanControlHttpRoute({
    request: request("POST", { challengeId: "missing-fields" }, allowedOrigin),
    response: response.value,
    url: new URL("http://127.0.0.1/api/human-control/secret-access/review/approve"),
    humanControl: baseHumanControl(),
    fulfillment: baseFulfillment(),
    allowedOrigins: [allowedOrigin],
    secretAccess: {
      approve: async () => {
        called = true;
        return {} as never;
      },
    },
  });
  expect(response.status).toBe(400);
  expect(called).toBe(false);
});

function baseHumanControl() {
  return {
    beginRegistration: async () => ({ challengeId: "c1", options: {} }),
    completeRegistration: async (origin: string, request: unknown) => ({ origin, request }),
    beginPresence: async (origin: string, request: unknown) => ({ origin, request }),
    verifyPresence: async () => ({
      action: "reuse_binding" as const,
      targetHostId: "host-1",
      credentialId: "cred-1",
    }),
    status: () => ({ configured: true, credentials: [], supported: true }),
  } as unknown as Parameters<typeof handleHumanControlHttpRoute>[0]["humanControl"];
}

function baseFulfillment() {
  return {
    brokerStatus: () => ({ backend: "encrypted_vault", available: true }),
  } as unknown as Parameters<typeof handleHumanControlHttpRoute>[0]["fulfillment"];
}

test("registration completion accepts a well-shaped body from the local browser", async () => {
  const response = fakeResponse();
  expect(
    await handleHumanControlHttpRoute({
      request: request("POST", { challengeId: "c1", response: { id: "assertion" } }, allowedOrigin),
      response: response.value,
      url: new URL("http://127.0.0.1/api/human-control/registration/complete"),
      humanControl: baseHumanControl(),
      fulfillment: baseFulfillment(),
      allowedOrigins: [allowedOrigin],
    }),
  ).toBe(true);
  expect(response.status).toBe(201);
});

test("registration completion rejects an unrecognized field (strict browser-handoff policy)", async () => {
  const response = fakeResponse();
  await handleHumanControlHttpRoute({
    request: request(
      "POST",
      { challengeId: "c1", response: { id: "assertion" }, extraField: "nope" },
      allowedOrigin,
    ),
    response: response.value,
    url: new URL("http://127.0.0.1/api/human-control/registration/complete"),
    humanControl: baseHumanControl(),
    fulfillment: baseFulfillment(),
    allowedOrigins: [allowedOrigin],
  });
  expect(response.status).toBe(400);
});

test("registration completion rejects a body missing a required field", async () => {
  const response = fakeResponse();
  await handleHumanControlHttpRoute({
    request: request("POST", { response: { id: "assertion" } }, allowedOrigin),
    response: response.value,
    url: new URL("http://127.0.0.1/api/human-control/registration/complete"),
    humanControl: baseHumanControl(),
    fulfillment: baseFulfillment(),
    allowedOrigins: [allowedOrigin],
  });
  expect(response.status).toBe(400);
});

test("presence options rejects an action outside the closed privileged-action enum", async () => {
  const response = fakeResponse();
  await handleHumanControlHttpRoute({
    request: request(
      "POST",
      {
        action: "not_a_real_action",
        authorizationRequestId: "req-1",
        payloadDigest: "digest",
        payloadSalt: "salt",
      },
      allowedOrigin,
    ),
    response: response.value,
    url: new URL("http://127.0.0.1/api/human-control/presence/options"),
    humanControl: baseHumanControl(),
    fulfillment: baseFulfillment(),
    allowedOrigins: [allowedOrigin],
  });
  expect(response.status).toBe(400);
});

test("presence options accepts a recognized privileged action", async () => {
  const response = fakeResponse();
  expect(
    await handleHumanControlHttpRoute({
      request: request(
        "POST",
        {
          action: "fulfill_secret",
          authorizationRequestId: "req-1",
          payloadDigest: "digest",
          payloadSalt: "salt",
        },
        allowedOrigin,
      ),
      response: response.value,
      url: new URL("http://127.0.0.1/api/human-control/presence/options"),
      humanControl: baseHumanControl(),
      fulfillment: baseFulfillment(),
      allowedOrigins: [allowedOrigin],
    }),
  ).toBe(true);
  expect(response.status).toBe(201);
});

test("binding reuse approval rejects a body missing bindingIds", async () => {
  const response = fakeResponse();
  await handleHumanControlHttpRoute({
    request: request(
      "POST",
      {
        challengeId: "c1",
        presenceResponse: {},
        actionDigest: "digest",
        payloadDigest: "digest",
        payloadSalt: "salt",
      },
      allowedOrigin,
    ),
    response: response.value,
    url: new URL("http://127.0.0.1/api/human-control/integration-setup-plans/plan-1/reuse-binding"),
    humanControl: baseHumanControl(),
    fulfillment: baseFulfillment(),
    bindingReuse: {
      review: () => ({ targetHostId: "host-1" }),
      approve: () => ({}),
    } as unknown as Parameters<typeof handleHumanControlHttpRoute>[0]["bindingReuse"],
    allowedOrigins: [allowedOrigin],
  });
  expect(response.status).toBe(400);
});

function request(method: string, body: unknown, origin: string): IncomingMessage {
  const encoded = JSON.stringify(body);
  const stream = Readable.from([encoded]);
  return Object.assign(stream, {
    method,
    headers: {
      "content-length": String(Buffer.byteLength(encoded)),
      origin,
    },
    socket: { remoteAddress: "127.0.0.1" },
  }) as IncomingMessage;
}

function fakeResponse() {
  const state = {
    status: 0,
    body: "",
    value: undefined as unknown as ServerResponse,
  };
  state.value = {
    writeHead(status: number) {
      state.status = status;
      return this;
    },
    end(body?: string) {
      state.body = body ?? "";
      return this;
    },
  } as unknown as ServerResponse;
  return state;
}
