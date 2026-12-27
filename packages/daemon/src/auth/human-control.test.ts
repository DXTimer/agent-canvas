import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { IntegrationCredentialRequirements } from "@agent-canvas/shared";
import type { ManagedCredentialBroker } from "../integrations/managed-credential-broker";
import { initializeDaemonDatabase } from "../db/schema";
import { createExternalDataAudit } from "../external-data/audit";
import { createExternalDataOperations } from "../external-data/operations";
import { createIntegrationAuthorizations } from "../integrations/authorizations";
import {
  bindingReusePayloadDigest,
  createIntegrationBindingReuse,
} from "../integrations/binding-reuse";
import { createIntegrationCatalog } from "../integrations/catalog";
import { createHostCredentialBroker } from "../integrations/credential-broker";
import { createIntegrationFulfillment, secretPayloadDigest } from "../integrations/fulfillment";
import { createHumanControl } from "./human-control";
import { handleHumanControlHttpRoute } from "./human-control-http-routes";

const ORIGIN = "http://localhost:5173";

function harness(
  attestationFormat = "apple",
  installations?: Record<string, unknown>,
  allowedAttestationFormats = ["apple"],
  secretAccess?: Parameters<typeof createHumanControl>[0]["secretAccess"],
  projectEnvironments?: Parameters<typeof createHumanControl>[0]["projectEnvironments"],
) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let currentTime = "2026-07-18T00:00:00.000Z";
  const catalog = createIntegrationCatalog({
    db,
    hostId: "host-1",
    now: () => currentTime,
    assertLocalWritable: () => undefined,
    inspectMcpBridge: (command) => ({
      command,
      executablePath: "/opt/agent-canvas/agent-canvas-daemon",
      sha256: "a".repeat(64),
      version: "test",
    }),
  });
  const authorizations = createIntegrationAuthorizations({
    db,
    catalog,
    now: () => currentTime,
    assertLocalWritable: () => undefined,
  });
  const webauthn = {
    async generateRegistrationOptions() {
      return { challenge: "registration-challenge", rp: { id: "localhost" } } as never;
    },
    async verifyRegistrationResponse() {
      return {
        verified: true,
        registrationInfo: {
          fmt: attestationFormat,
          aaguid: "test-aaguid",
          credential: {
            id: "credential-1",
            publicKey: new Uint8Array([1, 2, 3]),
            counter: 0,
            transports: ["internal", "hybrid"],
          },
          credentialType: "public-key",
          attestationObject: new Uint8Array(),
          userVerified: true,
          credentialDeviceType: "singleDevice",
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: "localhost",
        },
      } as never;
    },
    async generateAuthenticationOptions(input: {
      allowCredentials?: Array<{ id: string; transports?: string[] }>;
    }) {
      return {
        challenge: "presence-challenge",
        rpId: "localhost",
        allowCredentials: input.allowCredentials,
      } as never;
    },
    async verifyAuthenticationResponse(input: { response: unknown }) {
      const response = input.response as { assertion?: string };
      return {
        verified: response.assertion === "from-authenticator",
        authenticationInfo: {
          credentialID: "credential-1",
          newCounter: 1,
          userVerified: true,
          credentialDeviceType: "singleDevice",
          credentialBackedUp: false,
          origin: ORIGIN,
          rpID: "localhost",
        },
      } as never;
    },
  };
  const audit = createExternalDataAudit({ db, hostId: "host-1", now: () => currentTime });
  const bindingReuse = createIntegrationBindingReuse({
    db,
    hostId: "host-1",
    catalog,
    authorizations,
    now: () => currentTime,
    assertLocalWritable: () => undefined,
    recordAudit: audit.record,
  });
  const writeGrants = createExternalDataOperations({
    db,
    hostId: "host-1",
    now: () => currentTime,
    assertLocalWritable: () => undefined,
    recordAudit: audit.record,
  });
  const humanControl = createHumanControl({
    db,
    hostId: "host-1",
    catalog,
    authorizations,
    bindingReuse,
    installations: installations as never,
    writeGrants,
    secretAccess,
    projectEnvironments,
    now: () => currentTime,
    allowedOrigins: [ORIGIN],
    allowedAttestationFormats,
    challengeTtlMs: 60_000,
    webauthn,
  });
  writeGrants.setWriteGrantApprovalVerifier((origin, requestId, input) =>
    humanControl
      .verifyPresence(origin, {
        challengeId: input.challengeId,
        response: input.presenceResponse,
        action: "issue_write_grant",
        authorizationRequestId: requestId,
        actionDigest: input.actionDigest,
        payloadDigest: input.payloadDigest,
        payloadSalt: input.payloadSalt,
      })
      .then((approval) => ({ ...approval, action: "issue_write_grant" as const })),
  );
  const secrets = new Map<string, string>();
  let failNextBrokerPut = false;
  const broker: ManagedCredentialBroker = createHostCredentialBroker({
    hostId: "host-1",
    compiledIdentity: true,
    native: {
      put(_service, account, secret) {
        if (failNextBrokerPut) {
          failNextBrokerPut = false;
          throw new Error("injected broker failure");
        }
        secrets.set(text(account), text(secret));
      },
      get(_service, account) {
        return secrets.get(text(account))!;
      },
      delete(_service, account) {
        secrets.delete(text(account));
      },
    },
  });
  const bindingStateChanges: string[] = [];
  const fulfillment = createIntegrationFulfillment({
    db,
    hostId: "host-1",
    catalog,
    authorizations,
    humanControl,
    broker,
    now: () => currentTime,
    assertLocalWritable: () => undefined,
    recordAudit: audit.record,
    onBindingStateChanged: (binding) => bindingStateChanges.push(binding.state),
  });
  return {
    db,
    catalog,
    authorizations,
    humanControl,
    bindingReuse,
    writeGrants,
    fulfillment,
    audit,
    webauthn,
    secrets,
    broker,
    bindingStateChanges,
    failNextBrokerPut() {
      failNextBrokerPut = true;
    },
    setTime(value: string) {
      currentTime = value;
    },
  };
}

async function register(state: ReturnType<typeof harness>) {
  const options = await state.humanControl.beginRegistration(ORIGIN);
  return state.humanControl.completeRegistration(ORIGIN, {
    challengeId: options.challengeId,
    response: {
      id: "credential-1",
      assertion: "from-authenticator",
      authenticatorAttachment: "platform",
    },
    label: "Touch ID",
  });
}

function fakeRequest(method: string, body?: unknown, origin = ORIGIN, remoteAddress = "127.0.0.1") {
  const encoded = body === undefined ? undefined : JSON.stringify(body);
  return {
    method,
    headers: { origin },
    socket: { remoteAddress },
    async *[Symbol.asyncIterator]() {
      if (encoded !== undefined) yield Buffer.from(encoded);
    },
  } as unknown as IncomingMessage;
}

function fakeResponse() {
  const captured = {
    status: 0,
    body: "",
    headers: {} as Record<string, string>,
    response: undefined as unknown as ServerResponse,
  };
  const response = {
    writeHead(status: number, headers: Record<string, string>) {
      captured.status = status;
      captured.headers = headers;
      return response;
    },
    end(body = "") {
      captured.body = body;
    },
  } as unknown as ServerResponse;
  captured.response = response;
  return captured;
}

function authorizationRequest(state: ReturnType<typeof harness>) {
  const plan = state.catalog.proposeSetup({
    objective: "Capture a read-only report",
    definitionId: "postgresql",
    instanceLabel: "Reports DB",
    capabilityProfileIds: ["read-query"],
    config: { host: "db.internal", database: "reports" },
    requestSurface: "agent_mcp_api",
  });
  return state.authorizations.createRequest(plan.id).request;
}

async function boundPresence(
  state: ReturnType<typeof harness>,
  request: ReturnType<typeof authorizationRequest>,
  requirements: IntegrationCredentialRequirements,
  credentialBackendProfileId = "device-default",
) {
  const payloadSalt = "b".repeat(64);
  const payloadDigest = secretPayloadDigest(payloadSalt, requirements, credentialBackendProfileId);
  const options = await state.humanControl.beginPresence(ORIGIN, {
    action: "fulfill_secret",
    authorizationRequestId: request.id,
    payloadDigest,
    payloadSalt,
  });
  return {
    options,
    payloadDigest,
    request: {
      challengeId: options.challengeId,
      presenceResponse: platformPresenceResponse(),
      actionDigest: options.actionDigest,
      payloadSalt,
      credentialBackendProfileId,
      requirements,
    },
  };
}

function platformPresenceResponse(assertion = "from-authenticator") {
  return { id: "credential-1", assertion, authenticatorAttachment: "platform" };
}

test("existing-secret fulfillment cannot resolve a changed reference before exact human approval", async () => {
  const state = harness();
  await register(state);
  const request = authorizationRequest(state);
  const id = request.requirementIds[0];
  const reference = {
    connection: "default",
    projectId: "credentials",
    environment: "prod",
    path: "/",
    key: "GH_TOKEN",
  };
  const requirements = { [id]: { username: "reporter", password: { secretReference: reference } } };
  let stored = 0;
  state.broker.putInputs = async (_ref, fields) => {
    stored += 1;
    expect(fields.password).toEqual({ secretReference: reference });
  };
  const changed = await boundPresence(state, request, requirements);
  await expect(
    state.fulfillment.fulfill(ORIGIN, request.id, {
      ...changed.request,
      requirements: {
        [id]: {
          ...requirements[id],
          password: { secretReference: { ...reference, key: "OTHER_TOKEN" } },
        },
      },
    }),
  ).rejects.toThrow();
  expect(stored).toBe(0);
  const approved = await boundPresence(state, request, requirements);
  const result = await state.fulfillment.fulfill(ORIGIN, request.id, approved.request);
  expect(stored).toBe(1);
  expect(result.bindings[0].state).toBe("pending_verification");
  expect(JSON.stringify(result)).not.toContain("GH_TOKEN");
  state.db.close();
});

describe("human control WebAuthn boundary", () => {
  test("binds project publication approval to exact checkout, destinations and opaque value binding", async () => {
    const reviewed = {
      id: "publication-review",
      hostId: "host-1",
      checkout: {
        id: "checkout",
        projectId: "project",
        hostId: "host-1",
        path: "/project",
        branch: "main",
      },
      environment: "development",
      target: "app",
      kind: "write" as const,
      references: {
        API_KEY: {
          connection: "default",
          projectId: "development-project",
          environment: "dev",
          path: "/",
          key: "API_KEY",
        },
      },
      operator: false,
      payloadBinding: "opaque-hmac",
      expiresAt: "2026-07-18T00:05:00.000Z",
    };
    const state = harness("apple", undefined, ["apple"], undefined, {
      review: () => structuredClone(reviewed),
    });
    await register(state);
    const input = {
      action: "publish_project_environment" as const,
      authorizationRequestId: reviewed.id,
      payloadDigest: "a".repeat(64),
      payloadSalt: "b".repeat(64),
    };
    const first = await state.humanControl.beginPresence(ORIGIN, input);
    expect(first.display.targetHostId).toBe("host-1");
    expect(first.display.authorizationProfiles).toEqual(["API_KEY"]);
    reviewed.operator = true;
    await expect(
      state.humanControl.verifyPresence(ORIGIN, {
        ...input,
        challengeId: first.challengeId,
        actionDigest: first.actionDigest,
        response: platformPresenceResponse(),
      }),
    ).rejects.toThrow("changed after");
    const second = await state.humanControl.beginPresence(ORIGIN, input);
    reviewed.references.API_KEY.projectId = "production-project";
    await expect(
      state.humanControl.verifyPresence(ORIGIN, {
        ...input,
        challengeId: second.challengeId,
        actionDigest: second.actionDigest,
        response: platformPresenceResponse(),
      }),
    ).rejects.toThrow("changed after");
    const fresh = await state.humanControl.beginPresence(ORIGIN, input);
    const approval = {
      ...input,
      challengeId: fresh.challengeId,
      actionDigest: fresh.actionDigest,
      response: platformPresenceResponse(),
    };
    expect((await state.humanControl.verifyPresence(ORIGIN, approval)).action).toBe(
      "publish_project_environment",
    );
    await expect(state.humanControl.verifyPresence(ORIGIN, approval)).rejects.toThrow();
    state.db.close();
  });
  test("binds fleet access approval to the exact project, role and recipient", async () => {
    const reviewed = {
      id: "access-review",
      hostName: "Recipient",
      identityId: "runtime-identity",
      expiresAt: "2026-07-18T00:05:00.000Z",
      authorizationBoundary: "project" as const,
      operation: {
        kind: "grant" as const,
        connection: "default",
        hostId: "remote-host",
        projectId: "dev-project",
        role: "viewer" as "viewer" | "member",
        references: [],
      },
    };
    const state = harness("apple", undefined, ["apple"], {
      review: () => structuredClone(reviewed),
    });
    await register(state);
    const input = {
      action: "manage_secret_access" as const,
      authorizationRequestId: reviewed.id,
      payloadDigest: "a".repeat(64),
      payloadSalt: "b".repeat(64),
    };
    const first = await state.humanControl.beginPresence(ORIGIN, input);
    expect(first.display.targetHostId).toBe("remote-host");
    expect(first.display.authorizationProfiles).toEqual(["Whole project: dev-project", "viewer"]);
    reviewed.operation.role = "member";
    await expect(
      state.humanControl.verifyPresence(ORIGIN, {
        ...input,
        challengeId: first.challengeId,
        actionDigest: first.actionDigest,
        response: platformPresenceResponse(),
      }),
    ).rejects.toThrow("changed after");
    const fresh = await state.humanControl.beginPresence(ORIGIN, input);
    const approval = {
      ...input,
      challengeId: fresh.challengeId,
      actionDigest: fresh.actionDigest,
      response: platformPresenceResponse(),
    };
    expect((await state.humanControl.verifyPresence(ORIGIN, approval)).targetHostId).toBe(
      "remote-host",
    );
    await expect(state.humanControl.verifyPresence(ORIGIN, approval)).rejects.toThrow();
    state.db.close();
  });
  test("exposes only local, exact-origin control routes with restricted CORS", async () => {
    const state = harness();
    const local = fakeResponse();
    expect(
      await handleHumanControlHttpRoute({
        request: fakeRequest("GET"),
        response: local.response,
        url: new URL("http://localhost:4127/api/human-control/status"),
        humanControl: state.humanControl,
        fulfillment: state.fulfillment,
        allowedOrigins: [ORIGIN],
      }),
    ).toBe(true);
    expect(local.status).toBe(200);
    expect(local.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect(local.headers["access-control-allow-methods"]).toBe("GET,POST,OPTIONS");
    expect(local.body).not.toContain("public_key");

    await expect(
      handleHumanControlHttpRoute({
        request: fakeRequest("GET", undefined, "http://evil.test"),
        response: fakeResponse().response,
        url: new URL("http://localhost:4127/api/human-control/status"),
        humanControl: state.humanControl,
        fulfillment: state.fulfillment,
        allowedOrigins: [ORIGIN],
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      handleHumanControlHttpRoute({
        request: fakeRequest("GET", undefined, ORIGIN, "100.64.0.12"),
        response: fakeResponse().response,
        url: new URL("http://localhost:4127/api/human-control/status"),
        humanControl: state.humanControl,
        fulfillment: state.fulfillment,
        allowedOrigins: [ORIGIN],
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  test("registers an attested platform credential with user verification", async () => {
    const state = harness();
    expect(state.humanControl.status()).toMatchObject({ configured: false, supported: true });

    const credential = await register(state);

    expect(credential).toMatchObject({
      credentialId: "credential-1",
      label: "Touch ID",
      rpId: "localhost",
      origin: ORIGIN,
      attestationFormat: "apple",
      deviceType: "singleDevice",
      backedUp: false,
    });
    expect(state.humanControl.status()).toMatchObject({ configured: true });
    await expect(state.humanControl.beginRegistration(ORIGIN)).rejects.toThrow(
      "already configured",
    );
  });

  test("accepts privacy-preserving none attestation only from a platform authenticator", async () => {
    const state = harness("none", undefined, ["apple", "none"]);

    expect(await register(state)).toMatchObject({
      attestationFormat: "none",
      deviceType: "singleDevice",
    });

    const crossPlatform = harness("none", undefined, ["apple", "none"]);
    const options = await crossPlatform.humanControl.beginRegistration(ORIGIN);
    await expect(
      crossPlatform.humanControl.completeRegistration(ORIGIN, {
        challengeId: options.challengeId,
        response: {
          id: "credential-1",
          assertion: "from-authenticator",
          authenticatorAttachment: "cross-platform",
        },
      }),
    ).rejects.toThrow("requires a platform authenticator");
  });

  test("rejects an unapproved or wrong-origin registration", async () => {
    const unapproved = harness("packed");
    const options = await unapproved.humanControl.beginRegistration(ORIGIN);
    await expect(
      unapproved.humanControl.completeRegistration(ORIGIN, {
        challengeId: options.challengeId,
        response: { id: "virtual-credential", authenticatorAttachment: "platform" },
      }),
    ).rejects.toThrow("attestation format packed is not approved");

    await expect(harness().humanControl.beginRegistration("http://evil.test")).rejects.toThrow(
      "Control origin is not allowed",
    );
  });

  test("binds one WebAuthn assertion to the exact action and secret payload", async () => {
    const state = harness();
    await register(state);
    const request = authorizationRequest(state);
    const requirement = state.authorizations.listRequirements(request.setupPlanId)[0];
    const bound = await boundPresence(state, request, {
      [requirement.id]: { username: "reporter", password: "database-secret" },
    });

    expect(bound.options.display).toEqual({
      action: "fulfill_secret",
      provider: "PostgreSQL",
      integrationLabel: "Reports DB",
      authorizationProfiles: ["database-readonly"],
      targetHostId: "host-1",
    });
    expect(bound.options.options).toMatchObject({
      hints: ["client-device"],
      allowCredentials: [{ id: "credential-1", transports: ["internal"] }],
    });
    await expect(
      state.humanControl.verifyPresence(ORIGIN, {
        challengeId: bound.options.challengeId,
        response: platformPresenceResponse(),
        action: "fulfill_secret",
        authorizationRequestId: request.id,
        actionDigest: bound.options.actionDigest,
        payloadDigest: "a".repeat(64),
        payloadSalt: bound.request.payloadSalt,
      }),
    ).rejects.toThrow("does not match the exact privileged payload");
    const proof = await state.humanControl.verifyPresence(ORIGIN, {
      challengeId: bound.options.challengeId,
      response: platformPresenceResponse(),
      action: "fulfill_secret",
      authorizationRequestId: request.id,
      actionDigest: bound.options.actionDigest,
      payloadDigest: bound.payloadDigest,
      payloadSalt: bound.request.payloadSalt,
    });
    expect(proof).toMatchObject({
      action: "fulfill_secret",
      actionDigest: bound.options.actionDigest,
      targetHostId: "host-1",
      authorizationRequestId: request.id,
    });
    await expect(
      state.humanControl.verifyPresence(ORIGIN, {
        challengeId: bound.options.challengeId,
        response: platformPresenceResponse(),
        action: "fulfill_secret",
        authorizationRequestId: request.id,
        actionDigest: bound.options.actionDigest,
        payloadDigest: bound.payloadDigest,
        payloadSalt: bound.request.payloadSalt,
      }),
    ).rejects.toThrow("already consumed");
  });

  test("rejects cross-device passkey assertions for host-local human control", async () => {
    const state = harness();
    await register(state);
    const request = authorizationRequest(state);
    const requirement = state.authorizations.listRequirements(request.setupPlanId)[0];
    const bound = await boundPresence(state, request, {
      [requirement.id]: { username: "reporter", password: "database-secret" },
    });

    await expect(
      state.humanControl.verifyPresence(ORIGIN, {
        challengeId: bound.options.challengeId,
        response: {
          ...platformPresenceResponse(),
          authenticatorAttachment: "cross-platform",
        },
        action: "fulfill_secret",
        authorizationRequestId: request.id,
        actionDigest: bound.options.actionDigest,
        payloadDigest: bound.payloadDigest,
        payloadSalt: bound.request.payloadSalt,
      }),
    ).rejects.toThrow("requires this host's platform authenticator");
    await expect(
      state.humanControl.verifyPresence(ORIGIN, {
        challengeId: bound.options.challengeId,
        response: platformPresenceResponse(),
        action: "fulfill_secret",
        authorizationRequestId: request.id,
        actionDigest: bound.options.actionDigest,
        payloadDigest: bound.payloadDigest,
        payloadSalt: bound.request.payloadSalt,
      }),
    ).rejects.toThrow("already consumed");
  });

  test("does not advertise a credential that lacks an internal transport", async () => {
    const state = harness();
    await register(state);
    state.db
      .prepare("UPDATE human_control_credentials SET transports_json = ?")
      .run(JSON.stringify(["hybrid"]));
    const request = authorizationRequest(state);
    const payloadSalt = "b".repeat(64);

    await expect(
      state.humanControl.beginPresence(ORIGIN, {
        action: "fulfill_secret",
        authorizationRequestId: request.id,
        payloadDigest: secretPayloadDigest(payloadSalt, {}),
        payloadSalt,
      }),
    ).rejects.toThrow("No host-local platform credential");
  });

  test("requires fresh Touch ID for the exact compatible binding reuse selection", async () => {
    const state = harness();
    await register(state);
    const sourcePlan = state.catalog.proposeSetup({
      objective: "Read reports from Claude",
      definitionId: "postgresql",
      instanceLabel: "Shared reports",
      routeId: "mcp-postgresql",
      runtimeAdapters: ["claude"],
      capabilityProfileIds: ["read-query"],
      config: { host: "db.internal", database: "reports" },
      requestSurface: "agent_mcp_api",
    });
    const sourceRequirement = state.authorizations.createRequest(sourcePlan.id).requirements[0];
    const instance = state.catalog.createInstance({
      definitionId: sourcePlan.definitionId,
      label: sourcePlan.instanceLabel,
      config: sourcePlan.config,
    });
    const bindingId = "11111111-1111-4111-8111-111111111111";
    state.db
      .prepare(
        `INSERT INTO integration_authorization_bindings (
          id, integration_instance_id, requirement_id, authorization_profile_id,
          host_id, state, capabilities_json, scopes_json, subject_json, secret_ref,
          issued_at, created_at, updated_at
        ) VALUES (?, ?, ?, 'database-readonly', 'host-1', 'active',
          '["read-query"]', '[]', '{}', 'keychain:never-return-this', ?, ?, ?)`,
      )
      .run(
        bindingId,
        instance.id,
        sourceRequirement.id,
        "2026-07-18T00:00:00.000Z",
        "2026-07-18T00:00:00.000Z",
        "2026-07-18T00:00:00.000Z",
      );
    state.db
      .prepare(
        `INSERT INTO integration_setup_plan_binding_uses (
          setup_plan_id, binding_id, authorization_profile_id,
          approved_by_credential_id, created_at
        ) VALUES (?, ?, 'database-readonly', 'source-human', ?)`,
      )
      .run(sourcePlan.id, bindingId, "2026-07-18T00:00:00.000Z");
    const targetPlan = state.catalog.proposeSetup({
      objective: "Read the same reports from Codex",
      definitionId: "postgresql",
      instanceLabel: "Shared reports",
      routeId: "mcp-postgresql",
      runtimeAdapters: ["codex"],
      capabilityProfileIds: ["read-query"],
      config: sourcePlan.config,
      requestSurface: "control_form",
    });
    const payloadSalt = "c".repeat(64);
    const payloadDigest = bindingReusePayloadDigest(payloadSalt, targetPlan.id, [bindingId]);
    const presence = await state.humanControl.beginPresence(ORIGIN, {
      action: "reuse_binding",
      authorizationRequestId: targetPlan.id,
      payloadDigest,
      payloadSalt,
    });
    expect(presence.display).toEqual({
      action: "reuse_binding",
      provider: "PostgreSQL",
      integrationLabel: "Shared reports",
      authorizationProfiles: ["database-readonly"],
      targetHostId: "host-1",
    });

    const response = fakeResponse();
    expect(
      await handleHumanControlHttpRoute({
        request: fakeRequest("POST", {
          challengeId: presence.challengeId,
          presenceResponse: platformPresenceResponse(),
          actionDigest: presence.actionDigest,
          payloadDigest,
          payloadSalt,
          bindingIds: [bindingId],
        }),
        response: response.response,
        url: new URL(
          `http://localhost:4127/api/human-control/integration-setup-plans/${targetPlan.id}/reuse-binding`,
        ),
        humanControl: state.humanControl,
        fulfillment: state.fulfillment,
        bindingReuse: state.bindingReuse,
        allowedOrigins: [ORIGIN],
      }),
    ).toBe(true);
    expect(response.status).toBe(201);
    expect(JSON.parse(response.body)).toMatchObject({
      instance: { id: instance.id },
      bindings: [{ id: bindingId }],
    });
    expect(response.body).not.toContain("never-return-this");
    expect(
      state.db
        .prepare(
          `SELECT approved_by_credential_id FROM integration_setup_plan_binding_uses
           WHERE setup_plan_id = ?`,
        )
        .get(targetPlan.id),
    ).toMatchObject({ approved_by_credential_id: expect.any(String) });
  });

  test("binds software installation presence to the exact installer and rollback plan", async () => {
    const review = {
      request: {
        id: "installation-1",
        setupPlanId: "plan-install-1",
        hostId: "host-1",
        planDigest: "d".repeat(64),
        state: "awaiting_user",
      },
      provider: "PostgreSQL",
      integrationLabel: "Reports DB",
      plan: {
        manager: "homebrew",
        packageName: "postgresql@17",
        requestedVersion: "17",
        planDigest: "d".repeat(64),
        installerInventory: { sha256: "e".repeat(64) },
        installArgs: ["install", "postgresql@17"],
        rollbackArgs: ["uninstall", "postgresql@17"],
      },
    };
    const installations = { review: () => review };
    const state = harness("apple", installations);
    await register(state);
    const payloadSalt = "a".repeat(64);
    const payloadDigest = "b".repeat(64);
    const presence = await state.humanControl.beginPresence(ORIGIN, {
      action: "install_software",
      authorizationRequestId: review.request.id,
      payloadDigest,
      payloadSalt,
    });

    expect(presence.display).toEqual({
      action: "install_software",
      provider: "PostgreSQL",
      integrationLabel: "Reports DB",
      authorizationProfiles: ["install:homebrew:postgresql@17"],
      targetHostId: "host-1",
    });
    review.plan.installArgs = ["install", "unreviewed-package"];
    await expect(
      state.humanControl.verifyPresence(ORIGIN, {
        challengeId: presence.challengeId,
        response: platformPresenceResponse(),
        action: "install_software",
        authorizationRequestId: review.request.id,
        actionDigest: presence.actionDigest,
        payloadDigest,
        payloadSalt,
      }),
    ).rejects.toThrow("privileged action changed");
  });

  test("executes installation only after the protected route verifies Touch ID presence", async () => {
    let installs = 0;
    const review = {
      request: {
        id: "installation-http-1",
        setupPlanId: "plan-install-http-1",
        hostId: "host-1",
        planDigest: "d".repeat(64),
        state: "awaiting_user",
      },
      provider: "PostgreSQL",
      integrationLabel: "Reports DB",
      plan: {
        manager: "homebrew",
        packageName: "postgresql@17",
        requestedVersion: "17",
        planDigest: "d".repeat(64),
        installerInventory: { sha256: "e".repeat(64) },
        installArgs: ["install", "postgresql@17"],
        rollbackArgs: ["uninstall", "postgresql@17"],
      },
    };
    const installations = {
      review: () => review,
      install: async () => {
        installs += 1;
        return { ...review.request, state: "installed" };
      },
    };
    const state = harness("apple", installations);
    await register(state);
    const payloadSalt = "a".repeat(64);
    const payloadDigest = "b".repeat(64);
    const presence = await state.humanControl.beginPresence(ORIGIN, {
      action: "install_software",
      authorizationRequestId: review.request.id,
      payloadDigest,
      payloadSalt,
    });
    const response = fakeResponse();

    expect(
      await handleHumanControlHttpRoute({
        request: fakeRequest("POST", {
          challengeId: presence.challengeId,
          presenceResponse: platformPresenceResponse(),
          actionDigest: presence.actionDigest,
          payloadDigest,
          payloadSalt,
        }),
        response: response.response,
        url: new URL(
          `http://localhost:4127/api/human-control/managed-cli-installations/${review.request.id}/install`,
        ),
        humanControl: state.humanControl,
        fulfillment: state.fulfillment,
        installations: installations as never,
        allowedOrigins: [ORIGIN],
      }),
    ).toBe(true);
    expect(response.status).toBe(201);
    expect(installs).toBe(1);
    expect(JSON.parse(response.body)).toMatchObject({ state: "installed" });
  });

  test("rejects expired presence challenges", async () => {
    const state = harness();
    await register(state);
    const request = authorizationRequest(state);
    const requirement = state.authorizations.listRequirements(request.setupPlanId)[0];
    const bound = await boundPresence(state, request, {
      [requirement.id]: { username: "reporter", password: "database-secret" },
    });
    state.setTime("2026-07-18T00:02:00.000Z");
    await expect(
      state.humanControl.verifyPresence(ORIGIN, {
        challengeId: bound.options.challengeId,
        response: platformPresenceResponse(),
        action: "fulfill_secret",
        authorizationRequestId: request.id,
        actionDigest: bound.options.actionDigest,
        payloadDigest: bound.payloadDigest,
        payloadSalt: bound.request.payloadSalt,
      }),
    ).rejects.toThrow("challenge expired");
  });

  test("binds OAuth initiation to its exact method and fresh platform assertion", async () => {
    const state = harness();
    await register(state);
    const plan = state.catalog.proposeSetup({
      objective: "Read Linear with OAuth",
      definitionId: "linear",
      instanceLabel: "Product Linear",
      routeId: "native-linear-oauth",
      capabilityProfileIds: ["read-content-oauth"],
      config: { apiBaseUrl: "https://api.linear.app", oauthClientId: "linear-client-1" },
      requestSurface: "agent_mcp_api",
    });
    const authorization = state.authorizations.createRequest(plan.id);
    const presence = await state.humanControl.beginPresence(ORIGIN, {
      action: "complete_oauth",
      authorizationRequestId: authorization.request.id,
      payloadDigest: "d".repeat(64),
      payloadSalt: "e".repeat(64),
    });
    expect(presence.display).toEqual({
      action: "complete_oauth",
      provider: "Linear",
      integrationLabel: "Product Linear",
      authorizationProfiles: ["oauth-read"],
      targetHostId: "host-1",
    });
    await expect(
      state.humanControl.verifyPresence(ORIGIN, {
        challengeId: presence.challengeId,
        response: platformPresenceResponse(),
        action: "fulfill_secret",
        authorizationRequestId: authorization.request.id,
        actionDigest: presence.actionDigest,
        payloadDigest: "d".repeat(64),
        payloadSalt: "e".repeat(64),
      }),
    ).rejects.toThrow("does not match the exact privileged payload");
    expect(
      await state.humanControl.verifyPresence(ORIGIN, {
        challengeId: presence.challengeId,
        response: platformPresenceResponse(),
        action: "complete_oauth",
        authorizationRequestId: authorization.request.id,
        actionDigest: presence.actionDigest,
        payloadDigest: "d".repeat(64),
        payloadSalt: "e".repeat(64),
      }),
    ).toMatchObject({ action: "complete_oauth", credentialId: expect.any(String) });
  });

  test("fulfills exact credential fields into opaque pending-verification bindings", async () => {
    const state = harness();
    await register(state);
    const request = authorizationRequest(state);
    const requirement = state.authorizations.listRequirements(request.setupPlanId)[0];
    const fields = {
      [requirement.id]: { username: "reporter", password: "database-secret" },
    };
    const bound = await boundPresence(state, request, fields);

    await expect(
      state.fulfillment.fulfill(ORIGIN, request.id, {
        ...bound.request,
        requirements: { [requirement.id]: { username: "reporter" } },
      }),
    ).rejects.toThrow("Credential fields do not match");

    const result = await state.fulfillment.fulfill(ORIGIN, request.id, bound.request);

    expect(result.request.state).toBe("fulfilled");
    expect(result.bindings).toHaveLength(1);
    expect(result.bindings[0]).toMatchObject({
      state: "pending_verification",
      authorizationProfileId: "database-readonly",
      capabilities: ["read-query"],
    });
    expect(JSON.stringify(result)).not.toContain("database-secret");
    expect(JSON.stringify(result)).not.toContain("keychain:v1");
    expect([...state.secrets.values()][0]).toContain("database-secret");
    expect(
      state.db.prepare("SELECT secret_ref, state FROM credential_broker_entries").get() as Record<
        string,
        unknown
      >,
    ).toMatchObject({ state: "active" });
    expect(state.audit.list({ action: "integration.binding.fulfill" })).toHaveLength(1);
    expect(JSON.stringify(state.audit.list())).not.toContain("database-secret");
  });

  test("denies forged agent approval before approving an exact ambient filesystem plan without creating a broker secret", async () => {
    const state = harness();
    await register(state);
    const plan = state.catalog.proposeSetup({
      objective: "Capture approved project files",
      definitionId: "local-files",
      instanceLabel: "Project files",
      capabilityProfileIds: ["capture"],
      config: { rootPath: "/workspace/project" },
      requestSurface: "agent_mcp_api",
    });
    const authorization = state.authorizations.createRequest(plan.id);
    const payloadSalt = "c".repeat(64);
    const payloadDigest = secretPayloadDigest(payloadSalt, {});
    const presence = await state.humanControl.beginPresence(ORIGIN, {
      action: "approve_ambient",
      authorizationRequestId: authorization.request.id,
      payloadDigest,
      payloadSalt,
    });
    expect(presence.display).toMatchObject({
      action: "approve_ambient",
      provider: "Local files",
      authorizationProfiles: ["ambient-filesystem"],
    });

    await expect(
      state.fulfillment.approveAmbient(ORIGIN, authorization.request.id, {
        challengeId: presence.challengeId,
        presenceResponse: platformPresenceResponse("forged-by-agent-shell"),
        actionDigest: presence.actionDigest,
        payloadDigest,
        payloadSalt,
      }),
    ).rejects.toThrow("User presence was not verified");
    expect(state.fulfillment.listBindings(plan.id)).toHaveLength(0);
    expect(state.authorizations.getRequest(authorization.request.id)?.state).toBe("awaiting_user");

    const validPresence = await state.humanControl.beginPresence(ORIGIN, {
      action: "approve_ambient",
      authorizationRequestId: authorization.request.id,
      payloadDigest,
      payloadSalt,
    });

    const approvalResponse = fakeResponse();
    expect(
      await handleHumanControlHttpRoute({
        request: fakeRequest("POST", {
          challengeId: validPresence.challengeId,
          presenceResponse: platformPresenceResponse(),
          actionDigest: validPresence.actionDigest,
          payloadDigest,
          payloadSalt,
        }),
        response: approvalResponse.response,
        url: new URL(
          `http://localhost:4127/api/human-control/authorization-requests/${authorization.request.id}/approve-ambient`,
        ),
        humanControl: state.humanControl,
        fulfillment: state.fulfillment,
        allowedOrigins: [ORIGIN],
      }),
    ).toBe(true);
    expect(approvalResponse.status).toBe(201);
    const result = JSON.parse(approvalResponse.body);

    expect(result.request.state).toBe("fulfilled");
    expect(result.instance.config).toEqual({ rootPath: "/workspace/project" });
    expect(result.bindings).toEqual([
      expect.objectContaining({
        authorizationProfileId: "ambient-filesystem",
        state: "pending_verification",
      }),
    ]);
    expect(state.secrets.size).toBe(0);
    expect(
      state.db.prepare("SELECT COUNT(*) AS count FROM credential_broker_entries").get(),
    ).toEqual({ count: 0 });
    const stored = state.db
      .prepare("SELECT secret_ref FROM integration_authorization_bindings WHERE id = ?")
      .get(result.bindings[0].id) as { secret_ref: string };
    expect(stored.secret_ref).toBe(`ambient:${result.bindings[0].id}`);
    expect(state.audit.list({ action: "integration.ambient.approve" })).toHaveLength(1);

    state.fulfillment.recordVerification(result.bindings[0].id, { state: "active" });
    const rotatedRequest = state.authorizations.createRequest(plan.id).request;
    const rotatedSalt = "d".repeat(64);
    const rotatedDigest = secretPayloadDigest(rotatedSalt, {});
    const rotatedPresence = await state.humanControl.beginPresence(ORIGIN, {
      action: "approve_ambient",
      authorizationRequestId: rotatedRequest.id,
      payloadDigest: rotatedDigest,
      payloadSalt: rotatedSalt,
    });
    const rotated = await state.fulfillment.approveAmbient(ORIGIN, rotatedRequest.id, {
      challengeId: rotatedPresence.challengeId,
      presenceResponse: platformPresenceResponse(),
      actionDigest: rotatedPresence.actionDigest,
      payloadDigest: rotatedDigest,
      payloadSalt: rotatedSalt,
    });
    expect(state.fulfillment.getBinding(result.bindings[0].id)?.state).toBe("revoked");
    expect(rotated.bindings[0].state).toBe("pending_verification");
    expect(state.bindingStateChanges.slice(-2)).toEqual(["revoked", "pending_verification"]);
    expect(state.secrets.size).toBe(0);
  });

  test("binds provider write-grant issuance to exact scope and fresh human presence", async () => {
    const state = harness();
    const credential = await register(state);
    state.db
      .prepare(
        `INSERT INTO data_connections (
           id, kind, label, connector_host_id, non_secret_config_json,
           credential_binding_ref, sync_policy_json, status, last_checked_at,
           created_at, updated_at
         ) VALUES ('notion-write', 'notion', 'Product Notion', 'host-1', '{}',
           NULL, '{}', 'active', NULL, ?, ?)`,
      )
      .run("2026-07-18T00:00:00.000Z", "2026-07-18T00:00:00.000Z");
    const request = state.writeGrants.requestWriteGrant(
      {
        connectionId: "notion-write",
        capability: "page.update",
        resourceScope: "page:roadmap",
        expiresAt: "2026-07-18T01:00:00.000Z",
      },
      {
        sessionId: "session-requester",
        contextCapabilityGrantId: "live-grant-1",
        setupPlanId: "setup-plan-1",
      },
    );
    const payloadSalt = "e".repeat(64);
    const payloadDigest = secretPayloadDigest(payloadSalt, {});
    const forgedPresence = await state.humanControl.beginPresence(ORIGIN, {
      action: "issue_write_grant",
      authorizationRequestId: request.id,
      payloadDigest,
      payloadSalt,
    });
    expect(forgedPresence.display).toMatchObject({
      action: "issue_write_grant",
      provider: "Provider write access",
      integrationLabel: "Product Notion",
      authorizationProfiles: ["page.update:page:roadmap"],
      targetHostId: "host-1",
    });
    const forged = fakeResponse();
    expect(
      await handleHumanControlHttpRoute({
        request: fakeRequest("POST", {
          challengeId: forgedPresence.challengeId,
          presenceResponse: platformPresenceResponse("forged-by-agent-shell"),
          actionDigest: forgedPresence.actionDigest,
          payloadDigest,
          payloadSalt,
        }),
        response: forged.response,
        url: new URL(
          `http://localhost:4127/api/human-control/provider-write-grant-requests/${request.id}/approve`,
        ),
        humanControl: state.humanControl,
        fulfillment: state.fulfillment,
        writeGrants: state.writeGrants,
        allowedOrigins: [ORIGIN],
      }),
    ).toBe(true);
    expect(forged.status).toBe(400);
    expect(state.writeGrants.getWriteGrantRequest(request.id)?.state).toBe("awaiting_user");
    expect(state.writeGrants.listWriteGrants()).toHaveLength(0);

    const stalePresence = await state.humanControl.beginPresence(ORIGIN, {
      action: "issue_write_grant",
      authorizationRequestId: request.id,
      payloadDigest,
      payloadSalt,
    });
    state.db
      .prepare(
        "UPDATE provider_write_grant_requests SET context_capability_grant_id = ? WHERE id = ?",
      )
      .run("substituted-live-grant", request.id);
    await expect(
      state.writeGrants.approveWriteGrantRequest(ORIGIN, request.id, {
        challengeId: stalePresence.challengeId,
        presenceResponse: platformPresenceResponse(),
        actionDigest: stalePresence.actionDigest,
        payloadDigest,
        payloadSalt,
      }),
    ).rejects.toThrow("changed after user-presence options were issued");
    expect(state.writeGrants.listWriteGrants()).toHaveLength(0);
    state.db
      .prepare(
        "UPDATE provider_write_grant_requests SET context_capability_grant_id = ? WHERE id = ?",
      )
      .run("live-grant-1", request.id);

    const presence = await state.humanControl.beginPresence(ORIGIN, {
      action: "issue_write_grant",
      authorizationRequestId: request.id,
      payloadDigest,
      payloadSalt,
    });
    const approved = fakeResponse();
    await handleHumanControlHttpRoute({
      request: fakeRequest("POST", {
        challengeId: presence.challengeId,
        presenceResponse: platformPresenceResponse(),
        actionDigest: presence.actionDigest,
        payloadDigest,
        payloadSalt,
      }),
      response: approved.response,
      url: new URL(
        `http://localhost:4127/api/human-control/provider-write-grant-requests/${request.id}/approve`,
      ),
      humanControl: state.humanControl,
      fulfillment: state.fulfillment,
      writeGrants: state.writeGrants,
      allowedOrigins: [ORIGIN],
    });
    expect(approved.status).toBe(201);
    const result = JSON.parse(approved.body);
    expect(result.request).toMatchObject({
      state: "fulfilled",
      fulfilledGrantId: result.grant.id,
      requestedBySessionId: "session-requester",
      contextCapabilityGrantId: "live-grant-1",
      setupPlanId: "setup-plan-1",
    });
    expect(result.grant).toMatchObject({
      connectionId: "notion-write",
      capability: "page.update",
      resourceScope: "page:roadmap",
      approvedBy: `human-control:${credential.id}`,
      state: "active",
    });
  });

  test("denies forged loopback fulfillment without a WebAuthn assertion", async () => {
    const state = harness();
    await register(state);
    const request = authorizationRequest(state);
    const requirement = state.authorizations.listRequirements(request.setupPlanId)[0];
    const requirements = {
      [requirement.id]: { username: "reporter", password: "database-secret" },
    };
    const bound = await boundPresence(state, request, requirements);

    await expect(
      state.fulfillment.fulfill(ORIGIN, request.id, {
        ...bound.request,
        presenceResponse: platformPresenceResponse("forged-by-agent-shell"),
      }),
    ).rejects.toThrow("User presence was not verified");
    expect(state.secrets.size).toBe(0);
    expect(
      state.db.prepare("SELECT COUNT(*) AS count FROM credential_broker_entries").get(),
    ).toEqual({ count: 0 });
    expect(
      state.db.prepare("SELECT COUNT(*) AS count FROM integration_authorization_bindings").get(),
    ).toEqual({ count: 0 });
  });

  test("binds Touch ID fulfillment to the exact credential backend profile", async () => {
    const state = harness();
    await register(state);
    const request = authorizationRequest(state);
    const requirement = state.authorizations.listRequirements(request.setupPlanId)[0];
    const requirements = {
      [requirement.id]: { username: "reporter", password: "database-secret" },
    };
    const bound = await boundPresence(state, request, requirements, "device-default");

    await expect(
      state.fulfillment.fulfill(ORIGIN, request.id, {
        ...bound.request,
        credentialBackendProfileId: "team-vault",
      }),
    ).rejects.toThrow("exact privileged payload");
    expect(state.secrets.size).toBe(0);
    expect(
      state.db.prepare("SELECT COUNT(*) AS count FROM credential_broker_entries").get(),
    ).toEqual({ count: 0 });
  });

  test("binds credential-backend revocation to the exact current profile", async () => {
    const state = harness();
    await register(state);
    let updatedAt = "2026-07-18T00:00:00.000Z";
    const profile = () => ({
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
      updatedAt,
    });
    const humanControl = createHumanControl({
      db: state.db,
      hostId: "host-1",
      catalog: state.catalog,
      authorizations: state.authorizations,
      credentialBackends: {
        review: () => {
          throw new Error("not used");
        },
        getProfile: profile,
      },
      now: () => "2026-07-18T00:00:30.000Z",
      allowedOrigins: [ORIGIN],
      allowedAttestationFormats: ["apple", "none"],
      webauthn: state.webauthn,
    });
    const payloadSalt = "9".repeat(64);
    const payloadDigest = "8".repeat(64);
    const presence = await humanControl.beginPresence(ORIGIN, {
      action: "revoke_credential_backend",
      authorizationRequestId: "team-vault",
      payloadDigest,
      payloadSalt,
    });
    expect(presence.display).toMatchObject({
      action: "revoke_credential_backend",
      provider: "Infisical",
      integrationLabel: "team-vault",
      authorizationProfiles: ["revoke:machine-identity-bootstrap"],
    });

    updatedAt = "2026-07-18T00:00:20.000Z";
    await expect(
      humanControl.verifyPresence(ORIGIN, {
        challengeId: presence.challengeId,
        response: platformPresenceResponse(),
        action: "revoke_credential_backend",
        authorizationRequestId: "team-vault",
        actionDigest: presence.actionDigest,
        payloadDigest,
        payloadSalt,
      }),
    ).rejects.toThrow("changed after user-presence options");
  });

  test("cleans staged Keychain entries when fulfillment fails after presence", async () => {
    const state = harness();
    await register(state);
    const request = authorizationRequest(state);
    const requirement = state.authorizations.listRequirements(request.setupPlanId)[0];
    const bound = await boundPresence(state, request, {
      [requirement.id]: { username: "reporter", password: "database-secret" },
    });
    state.failNextBrokerPut();

    await expect(state.fulfillment.fulfill(ORIGIN, request.id, bound.request)).rejects.toThrow(
      "injected broker failure",
    );
    expect(state.secrets.size).toBe(0);
    expect(
      state.db.prepare("SELECT COUNT(*) AS count FROM credential_broker_entries").get(),
    ).toEqual({ count: 0 });
    expect(
      state.db.prepare("SELECT COUNT(*) AS count FROM integration_authorization_bindings").get(),
    ).toEqual({ count: 0 });
    expect(state.authorizations.getRequest(request.id)?.state).toBe("awaiting_user");
  });

  test("rotates, expires, reauthenticates, and revokes host-local bindings", async () => {
    const state = harness();
    await register(state);
    const firstRequest = authorizationRequest(state);
    const requirement = state.authorizations.listRequirements(firstRequest.setupPlanId)[0];
    const firstPresence = await boundPresence(state, firstRequest, {
      [requirement.id]: { username: "reporter", password: "first-secret" },
    });
    const first = (await state.fulfillment.fulfill(ORIGIN, firstRequest.id, firstPresence.request))
      .bindings[0];
    expect((await state.fulfillment.readBindingSecret(first.id, true)).password).toBe(
      "first-secret",
    );

    expect(
      state.fulfillment.recordVerification(first.id, {
        state: "active",
        subject: { account: "reporter" },
        expiresAt: "2026-07-18T00:01:00.000Z",
      }),
    ).toMatchObject({ state: "active", subject: { account: "reporter" } });
    state.setTime("2026-07-18T00:02:00.000Z");
    expect(state.fulfillment.refreshExpiredBindings()).toHaveLength(1);
    expect(state.fulfillment.getBinding(first.id)?.state).toBe("needs_reauthentication");
    await expect(state.fulfillment.readBindingSecret(first.id)).rejects.toThrow("not usable");

    const replacement = state.fulfillment.requestCredentialReplacement(first.integrationInstanceId);
    const secondRequest = replacement.request;
    expect(secondRequest).toMatchObject({
      state: "awaiting_user",
    });
    expect(secondRequest.setupPlanId).not.toBe(firstRequest.setupPlanId);
    expect(
      state.fulfillment.requestCredentialReplacement(first.integrationInstanceId).request.id,
    ).toBe(secondRequest.id);
    const replacementRequirement = replacement.requirements[0];
    const secondPresence = await boundPresence(state, secondRequest, {
      [replacementRequirement.id]: { username: "reporter", password: "rotated-secret" },
    });
    const second = (
      await state.fulfillment.fulfill(ORIGIN, secondRequest.id, secondPresence.request)
    ).bindings[0];
    expect(state.fulfillment.getBinding(first.id)?.state).toBe("revoked");
    expect(state.secrets.size).toBe(1);
    expect((await state.fulfillment.readBindingSecret(second.id, true)).password).toBe(
      "rotated-secret",
    );

    state.fulfillment.recordVerification(second.id, { state: "active" });
    expect((await state.fulfillment.revokeBinding(second.id)).state).toBe("revoked");
    expect(state.secrets.size).toBe(0);
    expect(
      state.db.prepare("SELECT COUNT(*) AS count FROM credential_broker_entries").get(),
    ).toEqual({ count: 0 });
    expect(state.audit.list({ action: "integration.binding.verify" })).toHaveLength(3);
    expect(state.audit.list({ action: "integration.binding.revoke" })).toHaveLength(1);
    expect(state.bindingStateChanges).toEqual([
      "active",
      "needs_reauthentication",
      "revoked",
      "active",
      "revoked",
    ]);
  });
});

function text(value: Uint8Array) {
  const end = value.indexOf(0);
  return Buffer.from(value.subarray(0, end < 0 ? value.length : end)).toString("utf8");
}
