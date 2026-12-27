import type { IntegrationAuthorizationProfile } from "./integrations";

export type IntegrationAuthorizationRequirementRecord = {
  id: string;
  setupPlanId: string;
  authorizationProfileId: string;
  method: IntegrationAuthorizationProfile["method"];
  risk: IntegrationAuthorizationProfile["risk"];
  fields: IntegrationAuthorizationProfile["fields"];
  scopes: string[];
  hostId: string;
  createdAt: string;
};

export type IntegrationAuthorizationRequestRecord = {
  id: string;
  setupPlanId: string;
  requirementIds: string[];
  requestSurface: "control_form" | "agent_mcp_api" | "human_cli";
  state: "awaiting_user" | "fulfilled" | "cancelled" | "expired";
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  cancelledAt?: string;
};

export type IntegrationAuthorizationBindingRecord = {
  id: string;
  integrationInstanceId: string;
  requirementId: string;
  authorizationProfileId: string;
  hostId: string;
  state: "pending_verification" | "active" | "invalid" | "needs_reauthentication" | "revoked";
  capabilities: string[];
  scopes: string[];
  subject: Record<string, string>;
  issuedAt?: string;
  expiresAt?: string;
  lastVerifiedAt?: string;
  lastRefreshAt?: string;
  reauthenticationReason?: string;
  createdAt: string;
  updatedAt: string;
};

export type IntegrationBindingReuseCandidate = {
  integrationInstanceId: string;
  bindingIds: string[];
  authorizationProfileIds: string[];
  subject: Record<string, string>;
  sourceSetupPlanIds: string[];
};

export type IntegrationBindingReuseReview = {
  setupPlanId: string;
  provider: string;
  integrationLabel: string;
  targetHostId: string;
  routeId: string;
  runtimeAdapters: Array<"claude" | "codex">;
  capabilityProfileIds: string[];
  authorizationProfileIds: string[];
  candidates: IntegrationBindingReuseCandidate[];
};

export type ApproveIntegrationBindingReuseRequest = {
  challengeId: string;
  presenceResponse: unknown;
  actionDigest: string;
  payloadDigest: string;
  payloadSalt: string;
  bindingIds: string[];
};

export type IntegrationBindingReuseResponse = {
  review: IntegrationBindingReuseReview;
  instance: import("./integrations").IntegrationInstanceRecord;
  bindings: IntegrationAuthorizationBindingRecord[];
};

export type FulfillIntegrationAuthorizationRequest = {
  challengeId: string;
  presenceResponse: unknown;
  actionDigest: string;
  payloadSalt: string;
  credentialBackendProfileId?: string;
  requirements: import("./integration-credential-inputs").IntegrationCredentialRequirements;
};

export type FulfillIntegrationAuthorizationResponse = {
  request: IntegrationAuthorizationRequestRecord;
  instance: import("./integrations").IntegrationInstanceRecord;
  bindings: IntegrationAuthorizationBindingRecord[];
};

export type ApproveAmbientIntegrationAuthorizationRequest = {
  challengeId: string;
  presenceResponse: unknown;
  actionDigest: string;
  payloadDigest: string;
  payloadSalt: string;
};

export type CreateIntegrationAuthorizationRequest = {
  setupPlanId: string;
  hostId?: string;
  /** SHA-256 digest of a requester-held handle that may cancel this request. */
  cancelHandleDigest?: string;
};

export type IntegrationAuthorizationRequestResponse = {
  request: IntegrationAuthorizationRequestRecord;
  requirements: IntegrationAuthorizationRequirementRecord[];
  /** True only when the supplied cancellation handle owns this request. */
  cancelHandleAccepted?: boolean;
};

export type CancelIntegrationAuthorizationRequest = {
  cancelHandle: string;
  hostId?: string;
};

export type BeginIntegrationOAuthRequest = {
  challengeId: string;
  presenceResponse: unknown;
  actionDigest: string;
  payloadDigest: string;
  payloadSalt: string;
};

export type IntegrationOAuthFlowRecord = {
  id: string;
  authorizationRequestId: string;
  requirementId: string;
  setupPlanId: string;
  hostId: string;
  state: "awaiting_provider" | "exchanging" | "completed" | "failed" | "expired" | "cancelled";
  authorizationUrl: string;
  redirectUri: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  error?: string;
};

export type BeginIntegrationOAuthResponse = {
  flow: IntegrationOAuthFlowRecord;
  authorizationUrl: string;
};

export type IntegrationOAuthReviewPayload = {
  authorizationRequestId: string;
  setupPlanId: string;
  requirementId: string;
  definitionId: string;
  definitionVersion: number;
  clientId: string;
  redirectUri: string;
  scopes: string[];
};
