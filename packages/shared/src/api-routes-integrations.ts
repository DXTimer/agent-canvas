/**
 * Route table for the `integrations` subsystem (Issue #9 item 5(a) rollout).
 * Covers every endpoint `daemon/src/integrations/http-routes.ts` handles
 * today: the OAuth callback, the integration catalog/definitions/instances
 * surface, setup plans, managed CLI installations, and authorization
 * requests/requirements/bindings.
 *
 * `oauthCallback` responds with hand-written HTML (`sendHtml`), not JSON —
 * it is never reached through `jsonRequest`/`routeRequest` (the browser
 * navigates there directly as the OAuth provider's redirect target), so its
 * response type is `unknown`. `libraryMcpDefinitionBindingsRetired`-style
 * retirement note does not apply here; every other route's request/response
 * types are the existing `@agent-canvas/shared` types the handler already
 * used.
 *
 * Out of scope for this table (owned by sibling units, per the rollout
 * plan): the `/api/human-control/*` and `/api/credential-backends/*` routes
 * `client-integrations.ts` also calls — those go through a distinct
 * `protectedControlRequest` fetcher, not `jsonRequest`, and are handled by
 * `auth/human-control-http-routes.ts` / a credential-backend route file this
 * unit does not own.
 */

import { defineRoute } from "./api-routes";
import type {
  CancelIntegrationAuthorizationRequest,
  CreateIntegrationAuthorizationRequest,
  CreateIntegrationInstanceRequest,
  CreateManagedCliInstallationRequest,
  IntegrationAuthorizationBindingRecord,
  IntegrationAuthorizationRequestRecord,
  IntegrationAuthorizationRequestResponse,
  IntegrationBindingReuseReview,
  IntegrationCatalogResponse,
  IntegrationDefinitionRecord,
  IntegrationInstanceRecord,
  IntegrationRouteVerificationResponse,
  IntegrationSetupPlanRecord,
  LiveContextCapabilityOption,
  ManagedCliInstallationRequestRecord,
  ManagedCliInstallationReview,
  ProposeIntegrationSetupRequest,
  RuntimeAdapter,
  UpdateIntegrationInstanceRequest,
} from "./index";

export const INTEGRATION_ROUTES = {
  oauthCallback: defineRoute<void, { state?: string; code?: string }, void, unknown>(
    "GET",
    "/api/integrations/oauth/callback",
  ),
  integrationCatalog: defineRoute<void, { hostId?: string }, void, IntegrationCatalogResponse>(
    "GET",
    "/api/integrations",
  ),
  listIntegrationDefinitions: defineRoute<void, void, void, IntegrationDefinitionRecord[]>(
    "GET",
    "/api/integration-definitions",
  ),
  getIntegrationDefinition: defineRoute<
    { definitionId: string },
    void,
    void,
    IntegrationDefinitionRecord
  >("GET", "/api/integration-definitions/:definitionId"),
  listIntegrationInstances: defineRoute<void, void, void, IntegrationInstanceRecord[]>(
    "GET",
    "/api/integration-instances",
  ),
  listIntegrationAuthorizationBindings: defineRoute<
    void,
    { instanceId?: string; hostId?: string },
    void,
    IntegrationAuthorizationBindingRecord[]
  >("GET", "/api/integration-authorization-bindings"),
  listIntegrationLiveCapabilities: defineRoute<
    void,
    { runtimeAdapter: RuntimeAdapter; hostId?: string },
    void,
    LiveContextCapabilityOption[]
  >("GET", "/api/integration-live-capabilities"),
  createIntegrationInstance: defineRoute<
    void,
    void,
    CreateIntegrationInstanceRequest,
    IntegrationInstanceRecord
  >("POST", "/api/integration-instances"),
  getIntegrationInstance: defineRoute<
    { instanceId: string },
    void,
    void,
    IntegrationInstanceRecord
  >("GET", "/api/integration-instances/:instanceId"),
  verifyIntegrationInstance: defineRoute<
    { instanceId: string },
    { hostId?: string },
    void,
    IntegrationRouteVerificationResponse
  >("POST", "/api/integration-instances/:instanceId/verify"),
  replaceIntegrationInstanceCredential: defineRoute<
    { instanceId: string },
    { hostId?: string },
    void,
    IntegrationAuthorizationRequestResponse
  >("POST", "/api/integration-instances/:instanceId/replace-credential"),
  updateIntegrationInstance: defineRoute<
    { instanceId: string },
    void,
    UpdateIntegrationInstanceRequest,
    IntegrationInstanceRecord
  >("PATCH", "/api/integration-instances/:instanceId"),
  listIntegrationSetupPlans: defineRoute<
    void,
    { hostId?: string },
    void,
    IntegrationSetupPlanRecord[]
  >("GET", "/api/integration-setup-plans"),
  listManagedCliInstallations: defineRoute<void, void, void, ManagedCliInstallationRequestRecord[]>(
    "GET",
    "/api/integration-managed-cli-installations",
  ),
  createManagedCliInstallation: defineRoute<
    void,
    void,
    CreateManagedCliInstallationRequest,
    ManagedCliInstallationRequestRecord
  >("POST", "/api/integration-managed-cli-installations"),
  managedCliInstallationReview: defineRoute<
    { requestId: string },
    void,
    void,
    ManagedCliInstallationReview
  >("GET", "/api/integration-managed-cli-installations/:requestId/review"),
  createIntegrationSetupPlan: defineRoute<
    void,
    void,
    ProposeIntegrationSetupRequest,
    IntegrationSetupPlanRecord
  >("POST", "/api/integration-setup-plans"),
  getIntegrationSetupPlan: defineRoute<
    { setupPlanId: string },
    { hostId?: string },
    void,
    IntegrationSetupPlanRecord
  >("GET", "/api/integration-setup-plans/:setupPlanId"),
  integrationSetupPlanBindingReuse: defineRoute<
    { setupPlanId: string },
    void,
    void,
    IntegrationBindingReuseReview
  >("GET", "/api/integration-setup-plans/:setupPlanId/binding-reuse"),
  listIntegrationAuthorizationRequests: defineRoute<
    void,
    { hostId?: string },
    void,
    IntegrationAuthorizationRequestRecord[]
  >("GET", "/api/integration-authorization-requests"),
  createIntegrationAuthorizationRequest: defineRoute<
    void,
    void,
    CreateIntegrationAuthorizationRequest,
    IntegrationAuthorizationRequestResponse
  >("POST", "/api/integration-authorization-requests"),
  cancelIntegrationAuthorizationRequest: defineRoute<
    { requestId: string },
    void,
    CancelIntegrationAuthorizationRequest,
    IntegrationAuthorizationRequestRecord
  >("POST", "/api/integration-authorization-requests/:requestId/cancel"),
  getIntegrationAuthorizationRequest: defineRoute<
    { requestId: string },
    { hostId?: string },
    void,
    IntegrationAuthorizationRequestRecord
  >("GET", "/api/integration-authorization-requests/:requestId"),
  listIntegrationAuthorizationRequirements: defineRoute<
    void,
    { setupPlanId?: string; hostId?: string },
    void,
    IntegrationAuthorizationRequestResponse["requirements"]
  >("GET", "/api/integration-authorization-requirements"),
} as const;
