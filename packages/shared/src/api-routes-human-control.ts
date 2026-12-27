/**
 * Route table for the `human-control` browser-handoff surface and the
 * `credential-backends` routes that sit beside it (Issue #9 item 5(a), the
 * tail the wave-5 batches did not cover).
 *
 * These endpoints are NOT called through `control/src/data`'s `jsonRequest`
 * client — the human-control surface is driven by the protected browser
 * handoff, which talks to the daemon directly with its own origin/CORS
 * handling. The table therefore exists for daemon-side `matchApiRoute`
 * dispatch and path-drift detection, not to feed `apiPath` call sites.
 *
 * Request bodies are already validated by zod at these routes (item 5(b)), so
 * the `TRequest` slots here stay `unknown` on purpose: the schema in
 * `schemas/human-control.ts` is the authority on body shape, and duplicating
 * it as a structural type would create a second contract that can drift from
 * the one actually enforced at runtime.
 *
 * Two entries deserve a note:
 * - `installManagedCli` / `denyManagedCli` are separate routes rather than one
 *   `/:action` route. The handler previously matched
 *   `/(install|deny)$/` as a single regex, so an unrecognized action fell
 *   through to the 404 branch. A `:action` param would match ANY trailing
 *   segment and quietly change that; two static routes preserve it exactly.
 * - Every `:*Id` param is returned RAW by `matchApiRoute` (still
 *   percent-encoded). The handlers keep their existing `decodeURIComponent`
 *   calls, which is what preserves today's decoding behavior.
 */

import { defineRoute } from "./api-routes";

export const HUMAN_CONTROL_ROUTES = {
  status: defineRoute<void, void, void, unknown>("GET", "/api/human-control/status"),
  registrationOptions: defineRoute<void, void, void, unknown>(
    "POST",
    "/api/human-control/registration/options",
  ),
  completeRegistration: defineRoute<void, void, unknown, unknown>(
    "POST",
    "/api/human-control/registration/complete",
  ),
  presenceOptions: defineRoute<void, void, unknown, unknown>(
    "POST",
    "/api/human-control/presence/options",
  ),
  reviewAuthorizationOAuth: defineRoute<{ requestId: string }, void, void, unknown>(
    "GET",
    "/api/human-control/authorization-requests/:requestId/oauth/review",
  ),
  beginAuthorizationOAuth: defineRoute<{ requestId: string }, void, unknown, unknown>(
    "POST",
    "/api/human-control/authorization-requests/:requestId/oauth/begin",
  ),
  fulfillAuthorization: defineRoute<{ requestId: string }, void, unknown, unknown>(
    "POST",
    "/api/human-control/authorization-requests/:requestId/fulfill",
  ),
  approveAmbientAuthorization: defineRoute<{ requestId: string }, void, unknown, unknown>(
    "POST",
    "/api/human-control/authorization-requests/:requestId/approve-ambient",
  ),
  reuseSetupPlanBinding: defineRoute<{ setupPlanId: string }, void, unknown, unknown>(
    "POST",
    "/api/human-control/integration-setup-plans/:setupPlanId/reuse-binding",
  ),
  installManagedCli: defineRoute<{ installationId: string }, void, unknown, unknown>(
    "POST",
    "/api/human-control/managed-cli-installations/:installationId/install",
  ),
  denyManagedCli: defineRoute<{ installationId: string }, void, void, unknown>(
    "POST",
    "/api/human-control/managed-cli-installations/:installationId/deny",
  ),
  approveProviderWriteGrant: defineRoute<{ requestId: string }, void, unknown, unknown>(
    "POST",
    "/api/human-control/provider-write-grant-requests/:requestId/approve",
  ),
  fulfillCredentialBackendSetup: defineRoute<{ requestId: string }, void, unknown, unknown>(
    "POST",
    "/api/human-control/credential-backend-setup-requests/:requestId/fulfill",
  ),
  revokeCredentialBackendProfile: defineRoute<{ profileId: string }, void, unknown, unknown>(
    "POST",
    "/api/human-control/credential-backend-profiles/:profileId/revoke",
  ),
} as const;

export const CREDENTIAL_BACKEND_ROUTES = {
  listProfiles: defineRoute<void, void, void, unknown>("GET", "/api/credential-backends/profiles"),
  proposeProfile: defineRoute<void, void, unknown, unknown>(
    "POST",
    "/api/credential-backends/proposals",
  ),
  reviewSetupRequest: defineRoute<{ requestId: string }, void, void, unknown>(
    "GET",
    "/api/credential-backends/setup-requests/:requestId/review",
  ),
} as const;
