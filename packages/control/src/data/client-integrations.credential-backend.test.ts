import { afterEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { secretAccessPayloadDigest } from "../../../daemon/src/secrets/secret-access-actions";

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;

afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
  mock.restore();
});

test("all credential backend setup reads and proposals use the protected daemon origin", async () => {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { protocol: "http:", hostname: "localhost" } },
  });
  const calls: Array<{ url: string; method: string }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? "GET" });
    return Response.json({ profiles: [] });
  }) as typeof fetch;
  const { integrationApi } = await import(`./client-integrations.ts?protected-origin=${Date.now()}`);
  await integrationApi.credentialBackendProfiles();
  await integrationApi.credentialBackendSetupReview("review/1");
  await integrationApi.proposeCredentialBackend({
    profileId: "default", kind: "infisical", hostId: "host-1",
    apiUrl: "https://app.infisical.com", projectId: "platform", environment: "prod",
    secretPath: "/", requestSurface: "control_form",
  });
  expect(calls).toEqual([
    { url: "http://localhost:43187/api/credential-backends/profiles", method: "GET" },
    { url: "http://localhost:43187/api/credential-backends/setup-requests/review%2F1/review", method: "GET" },
    { url: "http://localhost:43187/api/credential-backends/proposals", method: "POST" },
  ]);
});

test("fleet access browser approval uses the daemon's exact payload binding", async () => {
  mock.module("@simplewebauthn/browser", () => ({ startAuthentication: async () => ({ id: "human" }), startRegistration: async () => ({}) }));
  Object.defineProperty(globalThis, "window", { configurable: true, value: { PublicKeyCredential: function() {}, location: { protocol: "http:", hostname: "localhost" } } });
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return Response.json(String(url).endsWith("/presence/options") ? { challengeId: "challenge", actionDigest: "a".repeat(64), options: {} } : { operation: "grant" });
  }) as unknown as typeof fetch;
  const { integrationApi } = await import(`./client-integrations.ts?secret-access=${Date.now()}`);
  const review = { id: "review", operation: { kind: "grant" as const, connection: "default", hostId: "remote-host", projectId: "dev-project", role: "viewer" as const, references: [] }, hostName: "Remote", identityId: "identity", expiresAt: "2026-09-20T12:00:00Z", authorizationBoundary: "project" as const };
  await integrationApi.approveSecretAccess(review);
  expect(calls[0].body.action).toBe("manage_secret_access");
  expect(calls[0].body.payloadDigest).toBe(secretAccessPayloadDigest(String(calls[0].body.payloadSalt), review));
  expect(calls[1].url).toBe("http://localhost:43187/api/human-control/secret-access/review/approve");
  expect(calls[1].body.payloadDigest).toBe(calls[0].body.payloadDigest);
});

test("project publication browser approval binds the complete redacted review without retransmitting values", async () => {
  mock.module("@simplewebauthn/browser", () => ({ startAuthentication: async () => ({ id: "human" }), startRegistration: async () => ({}) }));
  Object.defineProperty(globalThis, "window", { configurable: true, value: { PublicKeyCredential: function() {}, location: { protocol: "http:", hostname: "localhost" } } });
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return Response.json(String(url).endsWith("/presence/options") ? { challengeId: "challenge", actionDigest: "a".repeat(64), options: {} } : { keys: ["API_KEY"], verified: true });
  }) as unknown as typeof fetch;
  const { integrationApi } = await import(`./client-integrations.ts?environment-publication=${Date.now()}`);
  const review = { id: "review", hostId: "local", checkout: { id: "checkout", projectId: "project", hostId: "local", path: "/project", branch: "main" }, environment: "production", target: "app", kind: "write" as const, references: { API_KEY: { connection: "default", projectId: "production-project", environment: "prod", path: "/", key: "API_KEY" } }, operator: true, payloadBinding: "opaque-hmac", expiresAt: "2026-09-20T12:00:00Z" };
  await integrationApi.approveEnvironmentMutation(review);
  const digest = createHash("sha256").update(String(calls[0].body.payloadSalt) + JSON.stringify(review)).digest("hex");
  expect(calls[0].body).toMatchObject({ action: "publish_project_environment", authorizationRequestId: review.id, payloadDigest: digest });
  expect(calls[1].url).toBe("http://localhost:43187/api/human-control/project-environments/review/approve");
  expect(calls[1].body.payloadDigest).toBe(digest);
  expect(calls.every((call) => !Object.hasOwn(call.body, "value") && !Object.hasOwn(call.body, "values"))).toBe(true);
});

test("binds editable Infisical credentials to the exact reviewed scope and protected route", async () => {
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
      return Response.json({ challengeId: "challenge-1", actionDigest: "a".repeat(64), options: {} });
    }
    return Response.json({ request: { id: "request-1", state: "fulfilled" } });
  }) as unknown as typeof fetch;
  const { integrationApi } = await import(
    `./client-integrations.ts?credential-backend=${Date.now()}`
  );
  const profile = {
    id: "infisical-default",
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
  };
  const fields = { clientId: "machine-id", clientSecret: "editable-secret" };

  await integrationApi.fulfillCredentialBackend(
    {
      profile,
      request: {
        id: "request-1",
        profileId: profile.id,
        hostId: profile.hostId,
        state: "awaiting_user",
        requestSurface: "control_form",
        expiresAt: "2026-07-19T00:00:00.000Z",
        createdAt: "2026-07-18T00:00:00.000Z",
        updatedAt: "2026-07-18T00:00:00.000Z",
      },
      fields: [],
    },
    fields,
  );

  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatchObject({
    url: "http://localhost:43187/api/human-control/presence/options",
    body: {
      action: "configure_credential_backend",
      authorizationRequestId: "request-1",
    },
  });
  expect(JSON.stringify(calls[0])).not.toContain(fields.clientSecret);
  const salt = String(calls[0].body.payloadSalt);
  const expectedDigest = createHash("sha256")
    .update(salt)
    .update(
      JSON.stringify({
        requestId: "request-1",
        profile: {
          id: profile.id,
          kind: profile.kind,
          hostId: profile.hostId,
          apiUrl: profile.apiUrl,
          projectId: profile.projectId,
          environment: profile.environment,
          secretPath: profile.secretPath,
        },
        fields,
      }),
    )
    .digest("hex");
  expect(calls[0].body.payloadDigest).toBe(expectedDigest);
  expect(calls[1]).toMatchObject({
    url: "http://localhost:43187/api/human-control/credential-backend-setup-requests/request-1/fulfill",
    body: {
      fields,
      challengeId: "challenge-1",
      actionDigest: "a".repeat(64),
      payloadDigest: expectedDigest,
      payloadSalt: salt,
    },
  });
});

test("binds credential-store revocation to the exact active profile", async () => {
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
      return Response.json({ challengeId: "challenge-2", actionDigest: "d".repeat(64), options: {} });
    }
    return Response.json({ id: "team-vault", state: "revoked" });
  }) as unknown as typeof fetch;
  const { integrationApi } = await import(
    `./client-integrations.ts?credential-backend-revoke=${Date.now()}`
  );
  const profile = {
    id: "team-vault",
    kind: "infisical" as const,
    hostId: "host-1",
    state: "active" as const,
    apiUrl: "https://app.infisical.com/api",
    projectId: "project-1",
    environment: "prod",
    secretPath: "/agent-canvas",
    bootstrap: "device_secret" as const,
    createdAt: "2026-07-18T00:00:00.000Z",
    updatedAt: "2026-07-18T01:00:00.000Z",
  };

  await integrationApi.revokeCredentialBackend(profile);

  const salt = String(calls[0].body.payloadSalt);
  const digest = createHash("sha256")
    .update(salt)
    .update(
      JSON.stringify({
        profile: {
          id: profile.id,
          kind: profile.kind,
          hostId: profile.hostId,
          state: profile.state,
          apiUrl: profile.apiUrl,
          projectId: profile.projectId,
          environment: profile.environment,
          secretPath: profile.secretPath,
          bootstrap: profile.bootstrap,
          updatedAt: profile.updatedAt,
        },
      }),
    )
    .digest("hex");
  expect(calls[0]).toMatchObject({
    url: "http://localhost:43187/api/human-control/presence/options",
    body: {
      action: "revoke_credential_backend",
      authorizationRequestId: profile.id,
      payloadDigest: digest,
      payloadSalt: salt,
    },
  });
  expect(calls[1]).toMatchObject({
    url: "http://localhost:43187/api/human-control/credential-backend-profiles/team-vault/revoke",
    body: {
      challengeId: "challenge-2",
      actionDigest: "d".repeat(64),
      payloadDigest: digest,
      payloadSalt: salt,
    },
  });
});
