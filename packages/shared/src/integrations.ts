import type { ContextWorkAccessRoute } from "./context-enabled-work";

export type IntegrationConfigPrimitive = string | number | boolean;

export type IntegrationConfigPropertySchema = {
  type: "string" | "number" | "integer" | "boolean";
  title: string;
  description?: string;
  default?: IntegrationConfigPrimitive;
  enum?: IntegrationConfigPrimitive[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  format?: "uri";
};

export type IntegrationConfigSchema = {
  type: "object";
  properties: Record<string, IntegrationConfigPropertySchema>;
  required: string[];
  additionalProperties: false;
};

export type IntegrationConfigUiHint = {
  control: "text" | "number" | "checkbox" | "select" | "url" | "path";
  placeholder?: string;
  order: number;
  advanced?: boolean;
};

export type IntegrationAuthorizationProfile = {
  id: string;
  label: string;
  method: "none_ambient" | "static_secret" | "oauth_expiring";
  risk: "none" | "task_scoped" | "broad_high_risk";
  fields: Array<{
    id: string;
    label: string;
    secret: true;
  }>;
  scopes: string[];
  description: string;
  oauth?: {
    authorizationUrl: string;
    tokenUrl: string;
    clientIdConfigField: string;
    pkce: "S256";
    tokenEndpointAuth: "none";
  };
};

export type IntegrationCapabilityProfile = {
  id: string;
  label: string;
  description: string;
  operations: Array<"discover" | "read" | "capture" | "write" | "admin">;
  authorizationProfileIds: string[];
};

export type IntegrationRouteDefinition = {
  id: string;
  kind: ContextWorkAccessRoute;
  label: string;
  implementationStatus: "available" | "planned";
  capabilityProfileIds: string[];
  authorizationProfileIds: string[];
  runtimeAdapters: Array<"claude" | "codex">;
  command?: string;
  notes?: string;
};

export type IntegrationDefinitionRecord = {
  id: string;
  providerKey: string;
  label: string;
  description: string;
  version: number;
  source: "built_in" | "custom";
  configSchema: IntegrationConfigSchema;
  uiHints: Record<string, IntegrationConfigUiHint>;
  capabilityProfiles: IntegrationCapabilityProfile[];
  authorizationProfiles: IntegrationAuthorizationProfile[];
  routes: IntegrationRouteDefinition[];
  createdAt: string;
  updatedAt: string;
};

export type IntegrationLegacyResourceRef = {
  kind: "data_connection" | "library_mcp_definition";
  id: string;
};

export type IntegrationInstanceRecord = {
  id: string;
  definitionId: string;
  definitionVersion: number;
  label: string;
  hostId: string;
  config: Record<string, unknown>;
  legacyResourceRefs: IntegrationLegacyResourceRef[];
  status: "configured" | "disabled" | "error";
  createdAt: string;
  updatedAt: string;
};

export type CreateIntegrationInstanceRequest = {
  id?: string;
  definitionId: string;
  label: string;
  hostId?: string;
  config: Record<string, unknown>;
  legacyResourceRefs?: IntegrationLegacyResourceRef[];
};

export type UpdateIntegrationInstanceRequest = {
  label?: string;
  config?: Record<string, unknown>;
  status?: IntegrationInstanceRecord["status"];
};

export type IntegrationSetupPlanRecord = {
  id: string;
  objective: string;
  definitionId: string;
  definitionVersion: number;
  instanceLabel: string;
  hostId: string;
  routeId: string;
  routeKind: ContextWorkAccessRoute;
  runtimeAdapters: Array<"claude" | "codex">;
  activationScope?: "global" | "project";
  projectPath?: string;
  capabilityProfileIds: string[];
  authorizationProfileIds: string[];
  config: Record<string, unknown>;
  requestSurface: "control_form" | "agent_mcp_api" | "human_cli";
  status: "proposed";
  blockers: Array<"route_not_implemented" | "human_authorization_required" | "software_missing">;
  routeInventory?: IntegrationRouteInventory;
  managedCliInstallation?: ManagedCliInstallationPlan;
  createdAt: string;
  updatedAt: string;
};

export type IntegrationRouteInventory = {
  command: string;
  executablePath: string;
  sha256: string;
  version: string;
};

export type ManagedCliInstallationPlan = {
  command: string;
  manager: "homebrew";
  packageName: string;
  requestedVersion: string;
  installerInventory: IntegrationRouteInventory;
  installArgs: string[];
  rollbackArgs: string[];
  executableCandidates: string[];
  expectedVersionPattern: string;
  planDigest: string;
};

export type ManagedCliInstallationRequestRecord = {
  id: string;
  setupPlanId: string;
  hostId: string;
  planDigest: string;
  state: "awaiting_user" | "installing" | "installed" | "denied" | "failed" | "version_drift";
  installedInventory?: IntegrationRouteInventory;
  failureReason?: string;
  requestedAt: string;
  updatedAt: string;
  decidedAt?: string;
  completedAt?: string;
};

export type ManagedCliInstallationReview = {
  request: ManagedCliInstallationRequestRecord;
  integrationLabel: string;
  provider: string;
  plan: ManagedCliInstallationPlan;
};

export type CreateManagedCliInstallationRequest = {
  setupPlanId: string;
};

export type ApproveManagedCliInstallationRequest = {
  challengeId: string;
  presenceResponse: unknown;
  actionDigest: string;
  payloadDigest: string;
  payloadSalt: string;
};

export type ProposeIntegrationSetupRequest = {
  objective: string;
  definitionId: string;
  instanceLabel: string;
  hostId?: string;
  routeId?: string;
  routeKind?: ContextWorkAccessRoute;
  runtimeAdapters?: Array<"claude" | "codex">;
  activationScope?: "global" | "project";
  projectPath?: string;
  capabilityProfileIds: string[];
  config: Record<string, unknown>;
  requestSurface: IntegrationSetupPlanRecord["requestSurface"];
};

export type IntegrationCatalogResponse = {
  hostId: string;
  definitions: IntegrationDefinitionRecord[];
  instances: IntegrationInstanceRecord[];
  setupPlans: IntegrationSetupPlanRecord[];
};

export type IntegrationRouteVerificationResponse = {
  instanceId: string;
  routeId: string;
  routeKind: ContextWorkAccessRoute;
  status: "active";
  bindingIds: string[];
  detail: string;
  verifiedAt: string;
};
