import { expect, test } from "bun:test";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { handleHumanControlHttpRoute } from "../auth/human-control-http-routes";
import { handleCredentialBackendHttpRoute } from "./credential-backend-http-routes";

const ORIGIN = "http://localhost:5173";

const VALID_PROPOSAL = {
  profileId: "team-vault",
  kind: "infisical",
  hostId: "host-1",
  apiUrl: "https://app.infisical.com/api",
  projectId: "project-1",
  environment: "prod",
  secretPath: "/agent-canvas",
  requestSurface: "control_form",
};

test("exposes credential-free structured proposal and review routes", async () => {
  const proposals: unknown[] = [];
  const review = safeReview();
  const profiles = {
    listProfiles: () => [review.profile],
    propose: (input: unknown) => {
      proposals.push(input);
      return review;
    },
    review: () => review,
  };
  const proposed = fakeResponse();
  await handleCredentialBackendHttpRoute({
    request: fakeRequest("POST", {
      profileId: "team-vault",
      kind: "infisical",
      hostId: "host-1",
      apiUrl: "https://app.infisical.com/api",
      projectId: "project-1",
      environment: "prod",
      secretPath: "/agent-canvas",
      requestSurface: "control_form",
    }),
    response: proposed.response,
    url: new URL("http://localhost:4127/api/credential-backends/proposals"),
    profiles: profiles as never,
    allowedOrigins: [ORIGIN],
  });

  expect(proposed.status).toBe(201);
  expect(proposals).toHaveLength(1);
  expect(proposed.body).not.toMatch(/machine-secret|bootstrapSecretRef/);

  const listed = fakeResponse();
  await handleCredentialBackendHttpRoute({
    request: fakeRequest("GET"),
    response: listed.response,
    url: new URL("http://localhost:4127/api/credential-backends/profiles"),
    profiles: profiles as never,
    allowedOrigins: [ORIGIN],
  });
  expect(listed.status).toBe(200);
  expect(listed.body).not.toMatch(/machine-secret|bootstrapSecretRef/);

  await expect(
    handleCredentialBackendHttpRoute({
      request: fakeRequest("GET", undefined, "http://evil.test"),
      response: fakeResponse().response,
      url: new URL("http://localhost:4127/api/credential-backends/profiles"),
      profiles: profiles as never,
      allowedOrigins: [ORIGIN],
    }),
  ).rejects.toMatchObject({ status: 403 });
});

test("accepts bootstrap credentials only on the exact loopback human-control route", async () => {
  const fulfilled: unknown[] = [];
  const response = fakeResponse();
  await handleHumanControlHttpRoute({
    request: fakeRequest("POST", {
      fields: { clientId: "machine-id", clientSecret: "machine-secret" },
      challengeId: "challenge-1",
      presenceResponse: { id: "credential-1" },
      actionDigest: "a".repeat(64),
      payloadDigest: "b".repeat(64),
      payloadSalt: "c".repeat(64),
    }),
    response: response.response,
    url: new URL(
      "http://localhost:4127/api/human-control/credential-backend-setup-requests/backend-request-1/fulfill",
    ),
    humanControl: {} as never,
    fulfillment: {} as never,
    credentialBackends: {
      fulfill: async (origin: string, requestId: string, input: unknown) => {
        fulfilled.push({ origin, requestId, input });
        return safeReview();
      },
    } as never,
    allowedOrigins: [ORIGIN],
  });
  expect(response.status).toBe(201);
  expect(fulfilled).toEqual([
    expect.objectContaining({ origin: ORIGIN, requestId: "backend-request-1" }),
  ]);

  await expect(
    handleHumanControlHttpRoute({
      request: fakeRequest("POST", {}, ORIGIN, "100.64.0.2"),
      response: fakeResponse().response,
      url: new URL(
        "http://localhost:4127/api/human-control/credential-backend-setup-requests/backend-request-1/fulfill",
      ),
      humanControl: {} as never,
      fulfillment: {} as never,
      credentialBackends: {} as never,
      allowedOrigins: [ORIGIN],
    }),
  ).rejects.toMatchObject({ status: 403 });
});

test("POST /api/credential-backends/proposals validates the body (issue #9 5(b))", async () => {
  const review = safeReview();
  const proposals: unknown[] = [];
  const profiles = {
    listProfiles: () => [review.profile],
    propose: (input: unknown) => {
      proposals.push(input);
      return review;
    },
    review: () => review,
  };

  const accepted = fakeResponse();
  await handleCredentialBackendHttpRoute({
    request: fakeRequest("POST", VALID_PROPOSAL),
    response: accepted.response,
    url: new URL("http://localhost:4127/api/credential-backends/proposals"),
    profiles: profiles as never,
    allowedOrigins: [ORIGIN],
  });
  expect(accepted.status).toBe(201);
  expect(proposals).toEqual([VALID_PROPOSAL]);

  const missingField = fakeResponse();
  await handleCredentialBackendHttpRoute({
    request: fakeRequest("POST", { ...VALID_PROPOSAL, hostId: undefined }),
    response: missingField.response,
    url: new URL("http://localhost:4127/api/credential-backends/proposals"),
    profiles: profiles as never,
    allowedOrigins: [ORIGIN],
  });
  expect(missingField.status).toBe(400);

  const unknownKind = fakeResponse();
  await handleCredentialBackendHttpRoute({
    request: fakeRequest("POST", { ...VALID_PROPOSAL, kind: "not-a-real-backend" }),
    response: unknownKind.response,
    url: new URL("http://localhost:4127/api/credential-backends/proposals"),
    profiles: profiles as never,
    allowedOrigins: [ORIGIN],
  });
  expect(unknownKind.status).toBe(400);

  const unknownField = fakeResponse();
  await handleCredentialBackendHttpRoute({
    request: fakeRequest("POST", { ...VALID_PROPOSAL, extraField: "unexpected" }),
    response: unknownField.response,
    url: new URL("http://localhost:4127/api/credential-backends/proposals"),
    profiles: profiles as never,
    allowedOrigins: [ORIGIN],
  });
  expect(unknownField.status).toBe(400);

  // Only one call reached the handler — the three invalid payloads above
  // were rejected before ever reaching `profiles.propose`.
  expect(proposals).toHaveLength(1);
});

function safeReview() {
  return {
    profile: {
      id: "team-vault",
      kind: "infisical" as const,
      hostId: "host-1",
      state: "awaiting_user" as const,
      apiUrl: "https://app.infisical.com/api",
      projectId: "project-1",
      environment: "prod",
      secretPath: "/agent-canvas",
      bootstrap: "device_secret" as const,
      createdAt: "2026-07-18T00:00:00.000Z",
      updatedAt: "2026-07-18T00:00:00.000Z",
    },
    request: {
      id: "backend-request-1",
      profileId: "team-vault",
      hostId: "host-1",
      state: "awaiting_user" as const,
      requestSurface: "control_form" as const,
      expiresAt: "2026-07-19T00:00:00.000Z",
      createdAt: "2026-07-18T00:00:00.000Z",
      updatedAt: "2026-07-18T00:00:00.000Z",
    },
    fields: [
      { id: "clientId" as const, label: "Machine identity client ID", secret: false },
      { id: "clientSecret" as const, label: "Machine identity client secret", secret: true },
    ],
  };
}

function fakeRequest(method: string, body?: unknown, origin = ORIGIN, remoteAddress = "127.0.0.1") {
  const encoded = body === undefined ? [] : [JSON.stringify(body)];
  return Object.assign(Readable.from(encoded), {
    method,
    headers: { origin },
    socket: { remoteAddress },
  }) as unknown as IncomingMessage;
}

function fakeResponse() {
  const captured = {
    status: 0,
    body: "",
    response: undefined as unknown as ServerResponse,
  };
  const response = {
    writeHead(status: number) {
      captured.status = status;
      return response;
    },
    end(body = "") {
      captured.body = body;
    },
  } as unknown as ServerResponse;
  captured.response = response;
  return captured;
}
