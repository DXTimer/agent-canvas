import type { IncomingMessage, ServerResponse } from "node:http";
import { forgetRequestBody, httpError, readValidatedJson, sendJson } from "../http";
import {
  approveAmbientIntegrationAuthorizationRequestSchema,
  approveIntegrationBindingReuseRequestSchema,
  approveManagedCliInstallationRequestSchema,
  approveProviderWriteGrantRequestSchema,
  beginIntegrationOAuthRequestSchema,
  completeHumanControlRegistrationRequestSchema,
  fulfillCredentialBackendSetupRequestSchema,
  fulfillIntegrationAuthorizationRequestSchema,
  humanControlPresenceOptionsRequestSchema,
  revokeCredentialBackendRequestSchema,
} from "@agent-canvas/shared/schemas/human-control";
import type { createIntegrationFulfillment } from "../integrations/fulfillment";
import {
  bindingReusePayloadDigest,
  type createIntegrationBindingReuse,
} from "../integrations/binding-reuse";
import type { createIntegrationOAuth } from "../integrations/oauth";
import type { createManagedCliInstallations } from "../integrations/managed-cli-installations";
import type { createExternalDataOperations } from "../external-data/operations";
import type { createCredentialBackendProfiles } from "../integrations/credential-backend-profiles";
import { HUMAN_CONTROL_ROUTES, matchApiRoute } from "@agent-canvas/shared/api-routes";
import { isLoopbackRequest } from "./signed-mutations";
import type { createHumanControl } from "./human-control";
import type { createSecretAccessActions } from "../secrets/secret-access-actions";
import { SECRET_ACCESS_ROUTES } from "@agent-canvas/shared/api-routes";
import { approveSecretAccessSchema } from "@agent-canvas/shared/schemas/secret-access";
import { PROJECT_ENVIRONMENT_ROUTES } from "@agent-canvas/shared/api-routes";
import type { createProjectEnvironmentActions } from "../secrets/project-environment-actions";

type HumanControl = ReturnType<typeof createHumanControl>;

export async function handleHumanControlHttpRoute({
  request,
  response,
  url,
  humanControl,
  fulfillment,
  bindingReuse,
  oauth,
  installations,
  writeGrants,
  credentialBackends,
  secretAccess,
  projectEnvironments,
  allowedOrigins,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  humanControl: HumanControl;
  fulfillment: ReturnType<typeof createIntegrationFulfillment>;
  bindingReuse?: ReturnType<typeof createIntegrationBindingReuse>;
  oauth?: ReturnType<typeof createIntegrationOAuth>;
  installations?: ReturnType<typeof createManagedCliInstallations>;
  writeGrants?: Pick<ReturnType<typeof createExternalDataOperations>, "approveWriteGrantRequest">;
  credentialBackends?: Pick<
    ReturnType<typeof createCredentialBackendProfiles>,
    "fulfill" | "revoke"
  >;
  secretAccess?: Pick<ReturnType<typeof createSecretAccessActions>, "approve">;
  projectEnvironments?: Pick<ReturnType<typeof createProjectEnvironmentActions>, "approve">;
  allowedOrigins: string[];
}) {
  if (!url.pathname.startsWith("/api/human-control")) return false;
  const method = request.method ?? "";

  const origin = requireProtectedControlRequest(request, allowedOrigins);
  const headers = controlCorsHeaders(origin);
  try {
    const environmentMatch = matchApiRoute(
      PROJECT_ENVIRONMENT_ROUTES.approve,
      method,
      url.pathname,
    );
    if (environmentMatch) {
      if (request.headers["x-agent-canvas-host-id"])
        throw httpError(403, "Fleet peers cannot approve project publications.");
      if (!projectEnvironments)
        throw httpError(503, "Project environment publication is unavailable.");
      try {
        response.setHeader("cache-control", "no-store");
        sendJson(
          response,
          await projectEnvironments.approve(
            origin,
            decodeURIComponent(environmentMatch.requestId),
            await readValidatedJson(request, approveSecretAccessSchema, 128 * 1024),
          ),
          200,
          headers,
        );
      } finally {
        forgetRequestBody(request);
      }
      return true;
    }
    const secretAccessMatch = matchApiRoute(SECRET_ACCESS_ROUTES.approve, method, url.pathname);
    if (secretAccessMatch) {
      if (request.headers["x-agent-canvas-host-id"])
        throw httpError(403, "Fleet peers cannot approve operator secret access.");
      if (!secretAccess) throw httpError(503, "Secret access management is unavailable.");
      try {
        sendJson(
          response,
          await secretAccess.approve(
            origin,
            decodeURIComponent(secretAccessMatch.requestId),
            await readValidatedJson(request, approveSecretAccessSchema, 128 * 1024),
          ),
          200,
          headers,
        );
      } finally {
        forgetRequestBody(request);
      }
      return true;
    }
    if (matchApiRoute(HUMAN_CONTROL_ROUTES.status, method, url.pathname)) {
      sendJson(
        response,
        { ...humanControl.status(), credentialBroker: fulfillment.brokerStatus() },
        200,
        headers,
      );
      return true;
    }
    if (matchApiRoute(HUMAN_CONTROL_ROUTES.registrationOptions, method, url.pathname)) {
      sendJson(response, await humanControl.beginRegistration(origin), 201, headers);
      return true;
    }
    if (matchApiRoute(HUMAN_CONTROL_ROUTES.completeRegistration, method, url.pathname)) {
      sendJson(
        response,
        await humanControl.completeRegistration(
          origin,
          await readValidatedJson(request, completeHumanControlRegistrationRequestSchema),
        ),
        201,
        headers,
      );
      return true;
    }
    if (matchApiRoute(HUMAN_CONTROL_ROUTES.presenceOptions, method, url.pathname)) {
      sendJson(
        response,
        await humanControl.beginPresence(
          origin,
          await readValidatedJson(request, humanControlPresenceOptionsRequestSchema),
        ),
        201,
        headers,
      );
      return true;
    }
    const fulfillMatch = matchApiRoute(
      HUMAN_CONTROL_ROUTES.fulfillAuthorization,
      method,
      url.pathname,
    );
    const ambientApprovalMatch = matchApiRoute(
      HUMAN_CONTROL_ROUTES.approveAmbientAuthorization,
      method,
      url.pathname,
    );
    const oauthMatch = matchApiRoute(
      HUMAN_CONTROL_ROUTES.beginAuthorizationOAuth,
      method,
      url.pathname,
    );
    const oauthReviewMatch = matchApiRoute(
      HUMAN_CONTROL_ROUTES.reviewAuthorizationOAuth,
      method,
      url.pathname,
    );
    if (oauthReviewMatch) {
      if (!oauth) throw httpError(503, "OAuth authorization is unavailable.");
      sendJson(
        response,
        oauth.review(decodeURIComponent(oauthReviewMatch.requestId)),
        200,
        headers,
      );
      return true;
    }
    if (oauthMatch) {
      if (!oauth) throw httpError(503, "OAuth authorization is unavailable.");
      sendJson(
        response,
        await oauth.begin(
          origin,
          decodeURIComponent(oauthMatch.requestId),
          await readValidatedJson(request, beginIntegrationOAuthRequestSchema),
        ),
        201,
        headers,
      );
      return true;
    }
    if (fulfillMatch) {
      try {
        sendJson(
          response,
          await fulfillment.fulfill(
            origin,
            decodeURIComponent(fulfillMatch.requestId),
            await readValidatedJson(
              request,
              fulfillIntegrationAuthorizationRequestSchema,
              512 * 1024,
            ),
          ),
          201,
          headers,
        );
      } finally {
        forgetRequestBody(request);
      }
      return true;
    }
    if (ambientApprovalMatch) {
      sendJson(
        response,
        await fulfillment.approveAmbient(
          origin,
          decodeURIComponent(ambientApprovalMatch.requestId),
          await readValidatedJson(
            request,
            approveAmbientIntegrationAuthorizationRequestSchema,
            256 * 1024,
          ),
        ),
        201,
        headers,
      );
      return true;
    }
    const bindingReuseMatch = matchApiRoute(
      HUMAN_CONTROL_ROUTES.reuseSetupPlanBinding,
      method,
      url.pathname,
    );
    if (bindingReuseMatch) {
      if (!bindingReuse) throw httpError(503, "Integration binding reuse is unavailable.");
      const setupPlanId = decodeURIComponent(bindingReuseMatch.setupPlanId);
      const input = await readValidatedJson(
        request,
        approveIntegrationBindingReuseRequestSchema,
        256 * 1024,
      );
      const expectedPayloadDigest = bindingReusePayloadDigest(
        input.payloadSalt,
        setupPlanId,
        input.bindingIds,
      );
      if (expectedPayloadDigest !== input.payloadDigest) {
        throw httpError(400, "Binding reuse payload digest does not match the selection.");
      }
      const approval = await humanControl.verifyPresence(origin, {
        challengeId: input.challengeId,
        response: input.presenceResponse,
        action: "reuse_binding",
        authorizationRequestId: setupPlanId,
        actionDigest: input.actionDigest,
        payloadDigest: input.payloadDigest,
        payloadSalt: input.payloadSalt,
      });
      if (
        approval.action !== "reuse_binding" ||
        approval.targetHostId !== bindingReuse.review(setupPlanId).targetHostId
      ) {
        throw httpError(400, "Human-control approval does not match binding reuse.");
      }
      sendJson(
        response,
        bindingReuse.approve(setupPlanId, input.bindingIds, approval.credentialId),
        201,
        headers,
      );
      return true;
    }
    // The former single regex alternated on `(install|deny)` and dispatched off
    // capture group 2. Splitting it into two routes keeps an unrecognized
    // trailing segment falling through to the 404 branch below, which a
    // wildcard `:action` param would have swallowed.
    const denyInstallationMatch = matchApiRoute(
      HUMAN_CONTROL_ROUTES.denyManagedCli,
      method,
      url.pathname,
    );
    if (denyInstallationMatch) {
      if (!installations) throw httpError(503, "Managed CLI installation is unavailable.");
      sendJson(
        response,
        installations.deny(decodeURIComponent(denyInstallationMatch.installationId)),
        200,
        headers,
      );
      return true;
    }
    const installationMatch = matchApiRoute(
      HUMAN_CONTROL_ROUTES.installManagedCli,
      method,
      url.pathname,
    );
    if (installationMatch) {
      if (!installations) throw httpError(503, "Managed CLI installation is unavailable.");
      const id = decodeURIComponent(installationMatch.installationId);
      const input = await readValidatedJson(
        request,
        approveManagedCliInstallationRequestSchema,
        256 * 1024,
      );
      sendJson(response, await installations.install(origin, id, input), 201, headers);
      return true;
    }
    const writeGrantMatch = matchApiRoute(
      HUMAN_CONTROL_ROUTES.approveProviderWriteGrant,
      method,
      url.pathname,
    );
    if (writeGrantMatch) {
      if (!writeGrants) throw httpError(503, "Provider write grant approval is unavailable.");
      sendJson(
        response,
        await writeGrants.approveWriteGrantRequest(
          origin,
          decodeURIComponent(writeGrantMatch.requestId),
          await readValidatedJson(request, approveProviderWriteGrantRequestSchema, 256 * 1024),
        ),
        201,
        headers,
      );
      return true;
    }
    const credentialBackendMatch = matchApiRoute(
      HUMAN_CONTROL_ROUTES.fulfillCredentialBackendSetup,
      method,
      url.pathname,
    );
    if (credentialBackendMatch) {
      if (!credentialBackends) {
        throw httpError(503, "Credential backend setup is unavailable.");
      }
      try {
        sendJson(
          response,
          await credentialBackends.fulfill(
            origin,
            decodeURIComponent(credentialBackendMatch.requestId),
            await readValidatedJson(
              request,
              fulfillCredentialBackendSetupRequestSchema,
              256 * 1024,
            ),
          ),
          201,
          headers,
        );
      } finally {
        forgetRequestBody(request);
      }
      return true;
    }
    const credentialBackendRevokeMatch = matchApiRoute(
      HUMAN_CONTROL_ROUTES.revokeCredentialBackendProfile,
      method,
      url.pathname,
    );
    if (credentialBackendRevokeMatch) {
      if (!credentialBackends) {
        throw httpError(503, "Credential backend setup is unavailable.");
      }
      try {
        sendJson(
          response,
          await credentialBackends.revoke(
            origin,
            decodeURIComponent(credentialBackendRevokeMatch.profileId),
            await readValidatedJson(request, revokeCredentialBackendRequestSchema, 256 * 1024),
          ),
          200,
          headers,
        );
      } finally {
        forgetRequestBody(request);
      }
      return true;
    }
    sendJson(response, { error: "Not found" }, 404, headers);
    return true;
  } catch (error) {
    const status =
      typeof error === "object" && error && "status" in error ? Number(error.status) : 400;
    sendJson(
      response,
      { error: error instanceof Error ? error.message : String(error) },
      status,
      headers,
    );
    return true;
  }
}

export function requireProtectedControlRequest(request: IncomingMessage, allowedOrigins: string[]) {
  if (!isLoopbackRequest(request)) {
    throw httpError(403, "Human-control actions are available only on the local host.");
  }
  let origin = String(request.headers.origin ?? "");
  // Same-origin browser GETs omit Origin. Only accept their Referer when the
  // browser confirms same-origin and its authority matches this local server.
  // Writes and explicit (including opaque) Origin values never use this path.
  if (
    request.headers.origin === undefined &&
    request.method === "GET" &&
    request.headers["sec-fetch-site"] === "same-origin"
  ) {
    try {
      const referer = new URL(String(request.headers.referer ?? ""));
      if (
        referer.protocol === "http:" &&
        referer.host === request.headers.host &&
        !referer.username &&
        !referer.password
      )
        origin = referer.origin;
    } catch {
      // A missing or malformed Referer remains denied.
    }
  }
  if (!origin || !allowedOrigins.includes(origin)) {
    throw httpError(403, "Human-control actions require an approved browser origin.");
  }
  return origin;
}

export function controlCorsHeaders(origin: string) {
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type",
    vary: "Origin",
  };
}
