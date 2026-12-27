import { controlDaemonOrigin } from "./control-daemon-origin";
import type {
  ApproveAmbientIntegrationAuthorizationRequest,
  ApproveProviderWriteGrantRequest,
  ApproveProviderWriteGrantResponse,
  ApproveIntegrationBindingReuseRequest,
  BeginIntegrationOAuthResponse,
  CreateIntegrationInstanceRequest,
  FulfillIntegrationAuthorizationRequest,
  FulfillIntegrationAuthorizationResponse,
  HumanControlPresenceOptionsResponse,
  HumanControlRegistrationOptionsResponse,
  HumanControlStatusResponse,
  IntegrationBindingReuseResponse,
  IntegrationOAuthReviewPayload,
  ProposeIntegrationSetupRequest,
  RuntimeAdapter,
  ManagedCliInstallationRequestRecord,
  ManagedCliInstallationReview,
  ProviderWriteGrantRequestRecord,
  CredentialBackendProfileRecord,
  CredentialBackendSetupReview,
  ProposeCredentialBackendProfileRequest,
  FulfillCredentialBackendSetupRequest,
  RevokeCredentialBackendRequest,
  SecretAccessReview,
  SecretAccessResult,
} from "@agent-canvas/shared";
import { secretAccessApprovalPayload, canonicalIntegrationCredentialRequirements } from "@agent-canvas/shared";
import type { EnvironmentMutationReview, EnvironmentMutationResult } from "@agent-canvas/shared";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { INTEGRATION_ROUTES } from "@agent-canvas/shared/api-routes";
import { browserWebAuthnAvailable } from "../browser-origin";
import { routeRequest } from "./client-request";
import { isDesktop, platform } from "../platform";

export const integrationApi = {
  approveEnvironmentMutation: async (review: EnvironmentMutationReview): Promise<EnvironmentMutationResult> => {
    assertBrowserWebAuthnAvailable();
    const payloadSalt = randomHex(32);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payloadSalt + JSON.stringify(review)));
    const payloadDigest = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const begin = await protectedControlRequest<HumanControlPresenceOptionsResponse>("/api/human-control/presence/options", { method: "POST", body: JSON.stringify({ action: "publish_project_environment", authorizationRequestId: review.id, payloadDigest, payloadSalt }) });
    const presenceResponse = await startAuthentication({ optionsJSON: begin.options as never });
    return protectedControlRequest(`/api/human-control/project-environments/${encodeURIComponent(review.id)}/approve`, { method: "POST", body: JSON.stringify({ challengeId: begin.challengeId, presenceResponse, actionDigest: begin.actionDigest, payloadDigest, payloadSalt }) });
  },
  approveSecretAccess: async (review: SecretAccessReview): Promise<SecretAccessResult> => {
    assertBrowserWebAuthnAvailable();
    const payloadSalt = randomHex(32);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payloadSalt + secretAccessApprovalPayload(review)));
    const payloadDigest = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const begin = await protectedControlRequest<HumanControlPresenceOptionsResponse>("/api/human-control/presence/options", {
      method: "POST", body: JSON.stringify({ action: "manage_secret_access", authorizationRequestId: review.id, payloadDigest, payloadSalt }),
    });
    const presenceResponse = await startAuthentication({ optionsJSON: begin.options as never });
    return protectedControlRequest(`/api/human-control/secret-access/${encodeURIComponent(review.id)}/approve`, {
      method: "POST", body: JSON.stringify({ challengeId: begin.challengeId, presenceResponse, actionDigest: begin.actionDigest, payloadDigest, payloadSalt }),
    });
  },
  catalog: (hostId?: string) =>
    routeRequest(INTEGRATION_ROUTES.integrationCatalog, { query: { hostId } }),
  proposeSetup: (request: ProposeIntegrationSetupRequest) =>
    routeRequest(INTEGRATION_ROUTES.createIntegrationSetupPlan, { body: request }),
  createInstance: (request: CreateIntegrationInstanceRequest) =>
    routeRequest(INTEGRATION_ROUTES.createIntegrationInstance, { body: request }),
  requestAuthorization: (setupPlanId: string, hostId?: string) =>
    routeRequest(INTEGRATION_ROUTES.createIntegrationAuthorizationRequest, {
      body: { setupPlanId, hostId },
    }),
  requestCredentialReplacement: (instanceId: string, hostId?: string) =>
    routeRequest(INTEGRATION_ROUTES.replaceIntegrationInstanceCredential, {
      params: { instanceId },
      query: { hostId },
    }),
  requestManagedCliInstallation: (setupPlanId: string) =>
    routeRequest(INTEGRATION_ROUTES.createManagedCliInstallation, { body: { setupPlanId } }),
  managedCliInstallations: () => routeRequest(INTEGRATION_ROUTES.listManagedCliInstallations),
  managedCliInstallationReview: (requestId: string) =>
    routeRequest(INTEGRATION_ROUTES.managedCliInstallationReview, { params: { requestId } }),
  authorizationRequest: (id: string, hostId?: string) =>
    routeRequest(INTEGRATION_ROUTES.getIntegrationAuthorizationRequest, {
      params: { requestId: id },
      query: { hostId },
    }),
  authorizationRequests: (hostId?: string) =>
    routeRequest(INTEGRATION_ROUTES.listIntegrationAuthorizationRequests, { query: { hostId } }),
  authorizationRequirements: (setupPlanId: string, hostId?: string) =>
    routeRequest(INTEGRATION_ROUTES.listIntegrationAuthorizationRequirements, {
      query: { setupPlanId, hostId },
    }),
  authorizationBindings: (hostId?: string) =>
    routeRequest(INTEGRATION_ROUTES.listIntegrationAuthorizationBindings, { query: { hostId } }),
  liveCapabilities: (runtimeAdapter: RuntimeAdapter, hostId?: string) =>
    routeRequest(INTEGRATION_ROUTES.listIntegrationLiveCapabilities, {
      query: { runtimeAdapter, hostId },
    }),
  bindingReuseReview: (setupPlanId: string) =>
    routeRequest(INTEGRATION_ROUTES.integrationSetupPlanBindingReuse, {
      params: { setupPlanId },
    }),
  verifyInstance: (instanceId: string, hostId?: string) =>
    routeRequest(INTEGRATION_ROUTES.verifyIntegrationInstance, {
      params: { instanceId },
      query: { hostId },
    }),
  humanControlStatus: () =>
    protectedControlRequest<HumanControlStatusResponse>("/api/human-control/status"),
  registerHumanControl: async (label?: string) => {
    assertBrowserWebAuthnAvailable();
    const begin = await protectedControlRequest<HumanControlRegistrationOptionsResponse>(
      "/api/human-control/registration/options",
      { method: "POST" },
    );
    const response = await startRegistration({ optionsJSON: begin.options as never });
    return protectedControlRequest("/api/human-control/registration/complete", {
      method: "POST",
      body: JSON.stringify({ challengeId: begin.challengeId, response, label }),
    });
  },
  fulfillAuthorization: async (
    authorizationRequestId: string,
    requirements: FulfillIntegrationAuthorizationRequest["requirements"],
    credentialBackendProfileId = "device-default",
  ) => {
    assertBrowserWebAuthnAvailable();
    const payloadSalt = randomHex(32);
    const payloadDigest = await secretPayloadDigest(
      payloadSalt,
      requirements,
      credentialBackendProfileId,
    );
    const begin = await protectedControlRequest<HumanControlPresenceOptionsResponse>(
      "/api/human-control/presence/options",
      {
        method: "POST",
        body: JSON.stringify({
          action: "fulfill_secret",
          authorizationRequestId,
          payloadDigest,
          payloadSalt,
        }),
      },
    );
    const response = await startAuthentication({ optionsJSON: begin.options as never });
    return protectedControlRequest<FulfillIntegrationAuthorizationResponse>(
      `/api/human-control/authorization-requests/${encodeURIComponent(authorizationRequestId)}/fulfill`,
      {
        method: "POST",
        body: JSON.stringify({
          challengeId: begin.challengeId,
          presenceResponse: response,
          actionDigest: begin.actionDigest,
          payloadSalt,
          credentialBackendProfileId,
          requirements,
        } satisfies FulfillIntegrationAuthorizationRequest),
      },
    );
  },
  approveAmbientAuthorization: async (authorizationRequestId: string) => {
    assertBrowserWebAuthnAvailable();
    const payloadSalt = randomHex(32);
    const payloadDigest = await secretPayloadDigest(payloadSalt, {});
    const begin = await protectedControlRequest<HumanControlPresenceOptionsResponse>(
      "/api/human-control/presence/options",
      {
        method: "POST",
        body: JSON.stringify({
          action: "approve_ambient",
          authorizationRequestId,
          payloadDigest,
          payloadSalt,
        }),
      },
    );
    const response = await startAuthentication({ optionsJSON: begin.options as never });
    return protectedControlRequest<FulfillIntegrationAuthorizationResponse>(
      `/api/human-control/authorization-requests/${encodeURIComponent(authorizationRequestId)}/approve-ambient`,
      {
        method: "POST",
        body: JSON.stringify({
          challengeId: begin.challengeId,
          presenceResponse: response,
          actionDigest: begin.actionDigest,
          payloadDigest,
          payloadSalt,
        } satisfies ApproveAmbientIntegrationAuthorizationRequest),
      },
    );
  },
  approveBindingReuse: async (setupPlanId: string, bindingIds: string[]) => {
    assertBrowserWebAuthnAvailable();
    const selectedBindingIds = [...bindingIds].sort();
    const payloadSalt = randomHex(32);
    const payloadDigest = await genericPayloadDigest(payloadSalt, {
      bindingIds: selectedBindingIds,
      setupPlanId,
    });
    const begin = await protectedControlRequest<HumanControlPresenceOptionsResponse>(
      "/api/human-control/presence/options",
      {
        method: "POST",
        body: JSON.stringify({
          action: "reuse_binding",
          authorizationRequestId: setupPlanId,
          payloadDigest,
          payloadSalt,
        }),
      },
    );
    const presenceResponse = await startAuthentication({ optionsJSON: begin.options as never });
    return protectedControlRequest<IntegrationBindingReuseResponse>(
      `/api/human-control/integration-setup-plans/${encodeURIComponent(setupPlanId)}/reuse-binding`,
      {
        method: "POST",
        body: JSON.stringify({
          challengeId: begin.challengeId,
          presenceResponse,
          actionDigest: begin.actionDigest,
          payloadDigest,
          payloadSalt,
          bindingIds: selectedBindingIds,
        } satisfies ApproveIntegrationBindingReuseRequest),
      },
    );
  },
  beginOAuth: async (authorizationRequestId: string) => {
    assertBrowserWebAuthnAvailable();
    const review = await protectedControlRequest<IntegrationOAuthReviewPayload>(
      `/api/human-control/authorization-requests/${encodeURIComponent(authorizationRequestId)}/oauth/review`,
    );
    const payloadSalt = randomHex(32);
    const payloadDigest = await genericPayloadDigest(payloadSalt, review);
    const begin = await protectedControlRequest<HumanControlPresenceOptionsResponse>(
      "/api/human-control/presence/options",
      {
        method: "POST",
        body: JSON.stringify({
          action: "complete_oauth",
          authorizationRequestId,
          payloadDigest,
          payloadSalt,
        }),
      },
    );
    const presenceResponse = await startAuthentication({ optionsJSON: begin.options as never });
    return protectedControlRequest<BeginIntegrationOAuthResponse>(
      `/api/human-control/authorization-requests/${encodeURIComponent(authorizationRequestId)}/oauth/begin`,
      {
        method: "POST",
        body: JSON.stringify({
          challengeId: begin.challengeId,
          presenceResponse,
          actionDigest: begin.actionDigest,
          payloadDigest,
          payloadSalt,
        }),
      },
    );
  },
  installManagedCli: async (review: ManagedCliInstallationReview) => {
    assertBrowserWebAuthnAvailable();
    const payloadSalt = randomHex(32);
    const payloadDigest = await genericPayloadDigest(payloadSalt, review);
    const begin = await protectedControlRequest<HumanControlPresenceOptionsResponse>(
      "/api/human-control/presence/options",
      {
        method: "POST",
        body: JSON.stringify({
          action: "install_software",
          authorizationRequestId: review.request.id,
          payloadDigest,
          payloadSalt,
        }),
      },
    );
    const presenceResponse = await startAuthentication({ optionsJSON: begin.options as never });
    return protectedControlRequest<ManagedCliInstallationRequestRecord>(
      `/api/human-control/managed-cli-installations/${encodeURIComponent(review.request.id)}/install`,
      {
        method: "POST",
        body: JSON.stringify({
          challengeId: begin.challengeId,
          presenceResponse,
          actionDigest: begin.actionDigest,
          payloadDigest,
          payloadSalt,
        }),
      },
    );
  },
  denyManagedCliInstallation: (requestId: string) =>
    protectedControlRequest<ManagedCliInstallationRequestRecord>(
      `/api/human-control/managed-cli-installations/${encodeURIComponent(requestId)}/deny`,
      { method: "POST" },
    ),
  approveProviderWriteGrant: async (request: ProviderWriteGrantRequestRecord) => {
    assertBrowserWebAuthnAvailable();
    const payloadSalt = randomHex(32);
    const payloadDigest = await genericPayloadDigest(payloadSalt, {
      requestId: request.id,
      connectionId: request.connectionId,
      capability: request.capability,
      resourceScope: request.resourceScope,
      expiresAt: request.expiresAt,
    });
    const begin = await protectedControlRequest<HumanControlPresenceOptionsResponse>(
      "/api/human-control/presence/options",
      {
        method: "POST",
        body: JSON.stringify({
          action: "issue_write_grant",
          authorizationRequestId: request.id,
          payloadDigest,
          payloadSalt,
        }),
      },
    );
    const presenceResponse = await startAuthentication({ optionsJSON: begin.options as never });
    return protectedControlRequest<ApproveProviderWriteGrantResponse>(
      `/api/human-control/provider-write-grant-requests/${encodeURIComponent(request.id)}/approve`,
      {
        method: "POST",
        body: JSON.stringify({
          challengeId: begin.challengeId,
          presenceResponse,
          actionDigest: begin.actionDigest,
          payloadDigest,
          payloadSalt,
        } satisfies ApproveProviderWriteGrantRequest),
      },
    );
  },
  credentialBackendProfiles: () =>
    protectedControlRequest<{ profiles: CredentialBackendProfileRecord[] }>(
      "/api/credential-backends/profiles",
    ).then((response) => response.profiles),
  proposeCredentialBackend: (request: ProposeCredentialBackendProfileRequest) =>
    protectedControlRequest<CredentialBackendSetupReview>("/api/credential-backends/proposals", {
      method: "POST",
      body: JSON.stringify(request),
    }),
  credentialBackendSetupReview: (requestId: string) =>
    protectedControlRequest<CredentialBackendSetupReview>(
      `/api/credential-backends/setup-requests/${encodeURIComponent(requestId)}/review`,
    ),
  fulfillCredentialBackend: async (
    setup: CredentialBackendSetupReview,
    fields: FulfillCredentialBackendSetupRequest["fields"],
  ) => {
    assertBrowserWebAuthnAvailable();
    const payloadSalt = randomHex(32);
    const payloadDigest = await credentialBackendPayloadDigest(
      payloadSalt,
      setup.request.id,
      setup.profile,
      fields,
    );
    const begin = await protectedControlRequest<HumanControlPresenceOptionsResponse>(
      "/api/human-control/presence/options",
      {
        method: "POST",
        body: JSON.stringify({
          action: "configure_credential_backend",
          authorizationRequestId: setup.request.id,
          payloadDigest,
          payloadSalt,
        }),
      },
    );
    const presenceResponse = await startAuthentication({ optionsJSON: begin.options as never });
    return protectedControlRequest<CredentialBackendSetupReview>(
      `/api/human-control/credential-backend-setup-requests/${encodeURIComponent(setup.request.id)}/fulfill`,
      {
        method: "POST",
        body: JSON.stringify({
          fields,
          challengeId: begin.challengeId,
          presenceResponse,
          actionDigest: begin.actionDigest,
          payloadDigest,
          payloadSalt,
        } satisfies FulfillCredentialBackendSetupRequest),
      },
    );
  },
  revokeCredentialBackend: async (profile: CredentialBackendProfileRecord) => {
    assertBrowserWebAuthnAvailable();
    const payloadSalt = randomHex(32);
    const payloadDigest = await credentialBackendRevokeDigest(payloadSalt, profile);
    const begin = await protectedControlRequest<HumanControlPresenceOptionsResponse>(
      "/api/human-control/presence/options",
      {
        method: "POST",
        body: JSON.stringify({
          action: "revoke_credential_backend",
          authorizationRequestId: profile.id,
          payloadDigest,
          payloadSalt,
        }),
      },
    );
    const presenceResponse = await startAuthentication({ optionsJSON: begin.options as never });
    return protectedControlRequest<CredentialBackendProfileRecord>(
      `/api/human-control/credential-backend-profiles/${encodeURIComponent(profile.id)}/revoke`,
      {
        method: "POST",
        body: JSON.stringify({
          challengeId: begin.challengeId,
          presenceResponse,
          actionDigest: begin.actionDigest,
          payloadDigest,
          payloadSalt,
        } satisfies RevokeCredentialBackendRequest),
      },
    );
  },
};

function assertBrowserWebAuthnAvailable() {
  if (isDesktop()) {
    void platform.openApproval(window.location.href).catch(() => undefined);
    throw new Error("Complete this protected action in the browser. Your workspace refreshes when you return.");
  }
  if (browserWebAuthnAvailable(window.PublicKeyCredential)) return;
  throw new Error(
    "Touch ID is unavailable in this browser. Open this local Agent Canvas URL in Safari or Chrome on the credential host.",
  );
}

export async function protectedControlRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${controlDaemonOrigin()}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`${response.status} ${response.statusText}${detail ? `: ${detail}` : ""}`);
  }
  return (await response.json()) as T;
}

function randomHex(bytes: number) {
  const value = new Uint8Array(bytes);
  crypto.getRandomValues(value);
  return [...value].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function secretPayloadDigest(
  salt: string,
  requirements: FulfillIntegrationAuthorizationRequest["requirements"],
  credentialBackendProfileId = "device-default",
) {
  const canonical = canonicalIntegrationCredentialRequirements(requirements);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      `${salt}\0${JSON.stringify({ credentialBackendProfileId, requirements: canonical })}`,
    ),
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function genericPayloadDigest(salt: string, payload: Record<string, unknown>) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${salt}\0${JSON.stringify(canonical(payload))}`),
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function credentialBackendPayloadDigest(
  salt: string,
  requestId: string,
  profile: CredentialBackendProfileRecord,
  fields: FulfillCredentialBackendSetupRequest["fields"],
) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      `${salt}${JSON.stringify({
        requestId,
        profile: {
          id: profile.id,
          kind: profile.kind,
          hostId: profile.hostId,
          apiUrl: profile.apiUrl,
          projectId: profile.projectId,
          environment: profile.environment,
          secretPath: profile.secretPath,
        },
        fields: { clientId: fields.clientId, clientSecret: fields.clientSecret },
      })}`,
    ),
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function credentialBackendRevokeDigest(
  salt: string,
  profile: CredentialBackendProfileRecord,
) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      `${salt}${JSON.stringify({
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
      })}`,
    ),
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, canonical(child)]),
  );
}
