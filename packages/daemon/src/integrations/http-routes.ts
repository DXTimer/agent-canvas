import type { IncomingMessage, ServerResponse } from "node:http";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import { oauthCallbackQuerySchema } from "@agent-canvas/shared/schemas/integrations-oauth";
import { INTEGRATION_ROUTES } from "@agent-canvas/shared/api-routes";
import { httpError, readRouteJson, sendHtml, sendJson } from "../http";
import type { createIntegrationCatalog } from "./catalog";
import type { createIntegrationAuthorizations } from "./authorizations";
import type { createIntegrationFulfillment } from "./fulfillment";
import type { createIntegrationRouteVerification } from "./route-verification";
import type { createIntegrationOAuth } from "./oauth";
import type { createFleetIntegrations } from "./fleet";
import type { createManagedCliInstallations } from "./managed-cli-installations";
import type { createIntegrationBindingReuse } from "./binding-reuse";
import type { createContextCapabilityGrants } from "./capability-grants";
import { isLoopbackRequest } from "../auth/signed-mutations";

type Catalog = ReturnType<typeof createIntegrationCatalog>;

/** Called after the daemon HTTP server authenticates the request. */
export async function handleIntegrationHttpRoute({
  request,
  response,
  url,
  catalog,
  authorizations,
  fulfillment,
  routeVerification,
  oauth,
  fleet,
  installations,
  bindingReuse,
  capabilityGrants,
  expectedHost,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  catalog: Catalog;
  authorizations: ReturnType<typeof createIntegrationAuthorizations>;
  fulfillment: ReturnType<typeof createIntegrationFulfillment>;
  routeVerification: ReturnType<typeof createIntegrationRouteVerification>;
  oauth?: ReturnType<typeof createIntegrationOAuth>;
  fleet?: ReturnType<typeof createFleetIntegrations>;
  installations?: ReturnType<typeof createManagedCliInstallations>;
  bindingReuse?: ReturnType<typeof createIntegrationBindingReuse>;
  capabilityGrants?: ReturnType<typeof createContextCapabilityGrants>;
  expectedHost?: string;
}) {
  if (!url.pathname.startsWith("/api/integration")) return false;
  if (matchApiRoute(INTEGRATION_ROUTES.oauthCallback, request.method ?? "", url.pathname)) {
    if (!oauth || !expectedHost) throw httpError(503, "OAuth authorization is unavailable.");
    if (!isLoopbackRequest(request) || request.headers.host !== expectedHost) {
      throw httpError(403, "OAuth callback requires the exact loopback daemon endpoint.");
    }
    try {
      // Trust boundary: `state`/`code` come from the third-party provider
      // redirecting the user's browser here. Parsed inside this try so a
      // malformed callback still renders the same failure page it always has,
      // rather than escaping as a JSON httpError. Built from named get() calls,
      // never Object.fromEntries, which would reinterpret repeated keys.
      const callback = oauthCallbackQuerySchema.parse({
        state: url.searchParams.get("state") ?? "",
        code: url.searchParams.get("code") ?? "",
      });
      await oauth.complete(callback.state, callback.code);
      sendHtml(
        response,
        "<!doctype html><meta charset=utf-8><title>Agent Canvas authorization complete</title><p>Authorization complete. This window can close.</p><script>setTimeout(()=>window.close(),300)</script>",
      );
    } catch {
      sendHtml(
        response,
        "<!doctype html><title>Agent Canvas authorization failed</title><p>Authorization failed. Return to Agent Canvas and start a new flow.</p>",
        400,
      );
    }
    return true;
  }
  if (matchApiRoute(INTEGRATION_ROUTES.integrationCatalog, request.method ?? "", url.pathname)) {
    sendJson(
      response,
      await (fleet?.snapshot(url.searchParams.get("hostId") ?? undefined) ?? catalog.snapshot()),
    );
    return true;
  }
  if (
    matchApiRoute(INTEGRATION_ROUTES.listIntegrationDefinitions, request.method ?? "", url.pathname)
  ) {
    sendJson(response, catalog.listDefinitions());
    return true;
  }
  const definitionMatch = matchApiRoute(
    INTEGRATION_ROUTES.getIntegrationDefinition,
    request.method ?? "",
    url.pathname,
  );
  if (definitionMatch) {
    const definition = catalog.getDefinition(decodeURIComponent(definitionMatch.definitionId));
    if (!definition) throw httpError(404, "Unknown integration definition.");
    sendJson(response, definition);
    return true;
  }
  if (
    matchApiRoute(INTEGRATION_ROUTES.listIntegrationInstances, request.method ?? "", url.pathname)
  ) {
    sendJson(response, catalog.listInstances());
    return true;
  }
  if (
    matchApiRoute(
      INTEGRATION_ROUTES.listIntegrationAuthorizationBindings,
      request.method ?? "",
      url.pathname,
    )
  ) {
    sendJson(
      response,
      await (fleet?.listBindings(
        url.searchParams.get("instanceId") ?? undefined,
        url.searchParams.get("hostId") ?? undefined,
      ) ?? fulfillment.listBindings(url.searchParams.get("instanceId") ?? undefined)),
    );
    return true;
  }
  if (
    matchApiRoute(
      INTEGRATION_ROUTES.listIntegrationLiveCapabilities,
      request.method ?? "",
      url.pathname,
    )
  ) {
    const runtimeAdapter = url.searchParams.get("runtimeAdapter");
    if (runtimeAdapter !== "claude-code" && runtimeAdapter !== "codex-cli") {
      throw httpError(400, "A supported runtime adapter is required.");
    }
    sendJson(
      response,
      await (fleet?.listEligibleLiveCapabilities(
        runtimeAdapter,
        url.searchParams.get("hostId") ?? undefined,
      ) ??
        capabilityGrants?.listEligibleForRuntime(runtimeAdapter) ??
        []),
    );
    return true;
  }
  if (
    matchApiRoute(INTEGRATION_ROUTES.createIntegrationInstance, request.method ?? "", url.pathname)
  ) {
    const body = await readRouteJson(INTEGRATION_ROUTES.createIntegrationInstance, request);
    sendJson(
      response,
      asClientRequest(() => catalog.createInstance(body)),
      201,
    );
    return true;
  }
  const instanceMatch = matchApiRoute(
    INTEGRATION_ROUTES.getIntegrationInstance,
    request.method ?? "",
    url.pathname,
  );
  if (instanceMatch) {
    const instance = catalog.getInstance(decodeURIComponent(instanceMatch.instanceId));
    if (!instance) throw httpError(404, "Unknown integration instance.");
    sendJson(response, instance);
    return true;
  }
  const verifyInstanceMatch = matchApiRoute(
    INTEGRATION_ROUTES.verifyIntegrationInstance,
    request.method ?? "",
    url.pathname,
  );
  if (verifyInstanceMatch) {
    sendJson(
      response,
      await asClientRequestAsync(
        () =>
          fleet?.verify(
            decodeURIComponent(verifyInstanceMatch.instanceId),
            url.searchParams.get("hostId") ?? undefined,
          ) ?? routeVerification.verify(decodeURIComponent(verifyInstanceMatch.instanceId)),
      ),
    );
    return true;
  }
  const replaceCredentialMatch = matchApiRoute(
    INTEGRATION_ROUTES.replaceIntegrationInstanceCredential,
    request.method ?? "",
    url.pathname,
  );
  if (replaceCredentialMatch) {
    const instanceId = decodeURIComponent(replaceCredentialMatch.instanceId);
    sendJson(
      response,
      await asClientRequestAsync(
        async () =>
          fleet?.requestCredentialReplacement(
            instanceId,
            url.searchParams.get("hostId") ?? undefined,
          ) ?? fulfillment.requestCredentialReplacement(instanceId),
      ),
      201,
    );
    return true;
  }
  const updateInstanceMatch = matchApiRoute(
    INTEGRATION_ROUTES.updateIntegrationInstance,
    request.method ?? "",
    url.pathname,
  );
  if (updateInstanceMatch) {
    const id = decodeURIComponent(updateInstanceMatch.instanceId);
    if (!catalog.getInstance(id)) throw httpError(404, "Unknown integration instance.");
    const body = await readRouteJson(INTEGRATION_ROUTES.updateIntegrationInstance, request);
    sendJson(
      response,
      asClientRequest(() => catalog.updateInstance(id, body)),
    );
    return true;
  }
  if (
    matchApiRoute(INTEGRATION_ROUTES.listIntegrationSetupPlans, request.method ?? "", url.pathname)
  ) {
    sendJson(
      response,
      await (fleet?.listSetupPlans(url.searchParams.get("hostId") ?? undefined) ??
        catalog.listSetupPlans()),
    );
    return true;
  }
  if (
    matchApiRoute(
      INTEGRATION_ROUTES.listManagedCliInstallations,
      request.method ?? "",
      url.pathname,
    )
  ) {
    sendJson(response, installations?.list() ?? []);
    return true;
  }
  if (
    matchApiRoute(
      INTEGRATION_ROUTES.createManagedCliInstallation,
      request.method ?? "",
      url.pathname,
    )
  ) {
    if (!installations) throw httpError(503, "Managed CLI installation is unavailable.");
    const body = await readRouteJson(INTEGRATION_ROUTES.createManagedCliInstallation, request);
    sendJson(
      response,
      asClientRequest(() => installations.request(body.setupPlanId)),
      201,
    );
    return true;
  }
  const installationReviewMatch = matchApiRoute(
    INTEGRATION_ROUTES.managedCliInstallationReview,
    request.method ?? "",
    url.pathname,
  );
  if (installationReviewMatch) {
    if (!installations) throw httpError(503, "Managed CLI installation is unavailable.");
    sendJson(
      response,
      asClientRequest(() =>
        installations.review(decodeURIComponent(installationReviewMatch.requestId)),
      ),
    );
    return true;
  }
  if (
    matchApiRoute(INTEGRATION_ROUTES.createIntegrationSetupPlan, request.method ?? "", url.pathname)
  ) {
    const body = await readRouteJson(INTEGRATION_ROUTES.createIntegrationSetupPlan, request);
    sendJson(
      response,
      await asClientRequestAsync(
        async () => fleet?.proposeSetup(body) ?? catalog.proposeSetup(body),
      ),
      201,
    );
    return true;
  }
  const setupPlanMatch = matchApiRoute(
    INTEGRATION_ROUTES.getIntegrationSetupPlan,
    request.method ?? "",
    url.pathname,
  );
  if (setupPlanMatch) {
    const plan = await (fleet?.getSetupPlan(
      decodeURIComponent(setupPlanMatch.setupPlanId),
      url.searchParams.get("hostId") ?? undefined,
    ) ?? catalog.getSetupPlan(decodeURIComponent(setupPlanMatch.setupPlanId)));
    if (!plan) throw httpError(404, "Unknown integration setup plan.");
    sendJson(response, plan);
    return true;
  }
  const bindingReuseReviewMatch = matchApiRoute(
    INTEGRATION_ROUTES.integrationSetupPlanBindingReuse,
    request.method ?? "",
    url.pathname,
  );
  if (bindingReuseReviewMatch) {
    if (!bindingReuse) throw httpError(503, "Integration binding reuse is unavailable.");
    sendJson(
      response,
      asClientRequest(() =>
        bindingReuse.review(decodeURIComponent(bindingReuseReviewMatch.setupPlanId)),
      ),
    );
    return true;
  }
  if (
    matchApiRoute(
      INTEGRATION_ROUTES.listIntegrationAuthorizationRequests,
      request.method ?? "",
      url.pathname,
    )
  ) {
    sendJson(
      response,
      await (fleet?.listAuthorizationRequests(url.searchParams.get("hostId") ?? undefined) ??
        authorizations.listRequests()),
    );
    return true;
  }
  if (
    matchApiRoute(
      INTEGRATION_ROUTES.createIntegrationAuthorizationRequest,
      request.method ?? "",
      url.pathname,
    )
  ) {
    const body = await readRouteJson(
      INTEGRATION_ROUTES.createIntegrationAuthorizationRequest,
      request,
    );
    sendJson(
      response,
      await asClientRequestAsync(
        async () =>
          fleet?.requestAuthorization(body.setupPlanId, body.hostId, body.cancelHandleDigest) ??
          authorizations.createRequest(body.setupPlanId, {
            cancelHandleDigest: body.cancelHandleDigest,
          }),
      ),
      201,
    );
    return true;
  }
  const authorizationCancelMatch = matchApiRoute(
    INTEGRATION_ROUTES.cancelIntegrationAuthorizationRequest,
    request.method ?? "",
    url.pathname,
  );
  if (authorizationCancelMatch) {
    const body = await readRouteJson(
      INTEGRATION_ROUTES.cancelIntegrationAuthorizationRequest,
      request,
    );
    const id = decodeURIComponent(authorizationCancelMatch.requestId);
    sendJson(
      response,
      await asClientRequestAsync(
        async () =>
          fleet?.cancelAuthorizationRequest(id, body.cancelHandle, body.hostId) ??
          authorizations.cancelRequest(id, body.cancelHandle),
      ),
    );
    return true;
  }
  const authorizationRequestMatch = matchApiRoute(
    INTEGRATION_ROUTES.getIntegrationAuthorizationRequest,
    request.method ?? "",
    url.pathname,
  );
  if (authorizationRequestMatch) {
    const record = await (fleet?.getAuthorizationRequest(
      decodeURIComponent(authorizationRequestMatch.requestId),
      url.searchParams.get("hostId") ?? undefined,
    ) ?? authorizations.getRequest(decodeURIComponent(authorizationRequestMatch.requestId)));
    if (!record) throw httpError(404, "Unknown integration authorization request.");
    sendJson(response, record);
    return true;
  }
  if (
    matchApiRoute(
      INTEGRATION_ROUTES.listIntegrationAuthorizationRequirements,
      request.method ?? "",
      url.pathname,
    )
  ) {
    sendJson(
      response,
      await (fleet?.listRequirements(
        url.searchParams.get("setupPlanId") ?? undefined,
        url.searchParams.get("hostId") ?? undefined,
      ) ?? authorizations.listRequirements(url.searchParams.get("setupPlanId") ?? undefined)),
    );
    return true;
  }
  return false;
}

function asClientRequest<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (typeof error === "object" && error && "status" in error) throw error;
    throw httpError(400, error instanceof Error ? error.message : String(error));
  }
}

async function asClientRequestAsync<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (typeof error === "object" && error && "status" in error) throw error;
    throw httpError(400, error instanceof Error ? error.message : String(error));
  }
}
