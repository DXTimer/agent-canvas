/**
 * Trust-boundary schemas for `daemon/src/auth/human-control-http-routes.ts`
 * (issue #9 item 5(b) / U14).
 *
 * Every route on this surface is gated by `requireProtectedControlRequest`:
 * loopback-only, plus an approved browser `Origin`. Browser and daemon are
 * the same deploy unit, so all ten schemas are STRICT — an unrecognized
 * field here is a caller bug, not a rolling-upgrade compatibility concern.
 *
 * `presenceResponse` is the raw WebAuthn assertion object handed back to
 * `humanControl.verifyPresence`, which parses it structurally on the
 * cryptographic path; re-modeling that here would duplicate a verifier this
 * boundary cannot improve on, so it stays `z.unknown()` like the shared
 * response type already declares it.
 */
import { z } from "zod";
import { CONTEXT_WORK_PRIVILEGED_ACTIONS } from "../context-enabled-work";
import type {
  ApproveAmbientIntegrationAuthorizationRequest,
  ApproveIntegrationBindingReuseRequest,
  ApproveManagedCliInstallationRequest,
  ApproveProviderWriteGrantRequest,
  BeginIntegrationOAuthRequest,
  CompleteHumanControlRegistrationRequest,
  FulfillCredentialBackendSetupRequest,
  FulfillIntegrationAuthorizationRequest,
  HumanControlPresenceOptionsRequest,
  RevokeCredentialBackendRequest,
} from "../index";

export const completeHumanControlRegistrationRequestSchema: z.ZodType<CompleteHumanControlRegistrationRequest> =
  z.strictObject({
    challengeId: z.string(),
    response: z.unknown(),
    label: z.string().optional(),
  });

export const humanControlPresenceOptionsRequestSchema: z.ZodType<HumanControlPresenceOptionsRequest> =
  z.strictObject({
    action: z.enum(CONTEXT_WORK_PRIVILEGED_ACTIONS),
    authorizationRequestId: z.string(),
    payloadDigest: z.string(),
    payloadSalt: z.string(),
  });

export const beginIntegrationOAuthRequestSchema: z.ZodType<BeginIntegrationOAuthRequest> =
  z.strictObject({
    challengeId: z.string(),
    presenceResponse: z.unknown(),
    actionDigest: z.string(),
    payloadDigest: z.string(),
    payloadSalt: z.string(),
  });

export const fulfillIntegrationAuthorizationRequestSchema: z.ZodType<FulfillIntegrationAuthorizationRequest> =
  z.strictObject({
    challengeId: z.string(),
    presenceResponse: z.unknown(),
    actionDigest: z.string(),
    payloadSalt: z.string(),
    credentialBackendProfileId: z.string().optional(),
    requirements: z.record(
      z.string(),
      z.record(
        z.string(),
        z.union([
          z.string(),
          z.strictObject({
            secretReference: z.strictObject({
              connection: z.string().min(1).max(1024),
              projectId: z.string().min(1).max(1024),
              environment: z.string().min(1).max(1024),
              path: z.string().min(1).max(1024),
              key: z.string().min(1).max(1024),
            }),
          }),
        ]),
      ),
    ),
  });

export const approveAmbientIntegrationAuthorizationRequestSchema: z.ZodType<ApproveAmbientIntegrationAuthorizationRequest> =
  z.strictObject({
    challengeId: z.string(),
    presenceResponse: z.unknown(),
    actionDigest: z.string(),
    payloadDigest: z.string(),
    payloadSalt: z.string(),
  });

export const approveIntegrationBindingReuseRequestSchema: z.ZodType<ApproveIntegrationBindingReuseRequest> =
  z.strictObject({
    challengeId: z.string(),
    presenceResponse: z.unknown(),
    actionDigest: z.string(),
    payloadDigest: z.string(),
    payloadSalt: z.string(),
    bindingIds: z.array(z.string()),
  });

export const approveManagedCliInstallationRequestSchema: z.ZodType<ApproveManagedCliInstallationRequest> =
  z.strictObject({
    challengeId: z.string(),
    presenceResponse: z.unknown(),
    actionDigest: z.string(),
    payloadDigest: z.string(),
    payloadSalt: z.string(),
  });

export const approveProviderWriteGrantRequestSchema: z.ZodType<ApproveProviderWriteGrantRequest> =
  z.strictObject({
    challengeId: z.string(),
    presenceResponse: z.unknown(),
    actionDigest: z.string(),
    payloadDigest: z.string(),
    payloadSalt: z.string(),
  });

export const fulfillCredentialBackendSetupRequestSchema: z.ZodType<FulfillCredentialBackendSetupRequest> =
  z.strictObject({
    fields: z.strictObject({
      clientId: z.string(),
      clientSecret: z.string(),
    }),
    challengeId: z.string(),
    presenceResponse: z.unknown(),
    actionDigest: z.string(),
    payloadDigest: z.string(),
    payloadSalt: z.string(),
  });

export const revokeCredentialBackendRequestSchema: z.ZodType<RevokeCredentialBackendRequest> =
  z.strictObject({
    challengeId: z.string(),
    presenceResponse: z.unknown(),
    actionDigest: z.string(),
    payloadDigest: z.string(),
    payloadSalt: z.string(),
  });
