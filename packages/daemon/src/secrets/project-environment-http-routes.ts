import type { IncomingMessage, ServerResponse } from "node:http";
import {
  PROJECT_ENVIRONMENT_ROUTES as routes,
  matchApiRoute,
  type ApiRoute,
} from "@agent-canvas/shared/api-routes";
import {
  environmentSaveSchema,
  environmentSelectionSchema,
  environmentRenderSchema,
  environmentRevealSchema,
  environmentMutationSchema,
  environmentEnableSchema,
} from "@agent-canvas/shared/schemas/project-environments";
import {
  controlCorsHeaders,
  requireProtectedControlRequest,
} from "../auth/human-control-http-routes";
import { forgetRequestBody, httpError, readValidatedJson, sendJson } from "../http";
import type { createProjectEnvironmentActions } from "./project-environment-actions";

export async function handleProjectEnvironmentHttpRoute({
  request,
  response,
  url,
  actions,
  allowedOrigins,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: ReturnType<typeof createProjectEnvironmentActions>;
  allowedOrigins: string[];
}) {
  if (
    !url.pathname.startsWith("/api/project-environments") &&
    !url.pathname.startsWith("/api/project-environment-mutations")
  )
    return false;
  if (request.headers["x-agent-canvas-host-id"])
    throw httpError(
      403,
      "Prepare environments on their consuming host; values are not relayed between hosts.",
    );
  const method = request.method ?? "GET";
  const headers =
    method === "GET"
      ? {}
      : controlCorsHeaders(requireProtectedControlRequest(request, allowedOrigins));
  response.setHeader("cache-control", "no-store");
  const match = (route: (typeof routes)[keyof typeof routes]): Record<string, string> | null =>
    matchApiRoute(
      route as ApiRoute<Record<string, string>, unknown, unknown, unknown>,
      method,
      url.pathname,
    );
  const reply = (value: unknown) => sendJson(response, value, 200, headers);
  try {
    if (match(routes.list)) {
      reply(actions.list(url.searchParams.get("projectId") ?? ""));
      return true;
    }
    let found = match(routes.review);
    if (found) {
      reply(actions.review(decodeURIComponent(found.requestId)));
      return true;
    }
    found = match(routes.document);
    if (found) {
      reply(await actions.document(decodeURIComponent(found.checkoutId)));
      return true;
    }
    found = match(routes.save);
    if (found) {
      reply(
        await actions.save(
          decodeURIComponent(found.checkoutId),
          await readValidatedJson(request, environmentSaveSchema, 1024 * 1024),
        ),
      );
      return true;
    }
    found = match(routes.enable);
    if (found) {
      reply(
        await actions.enable(
          decodeURIComponent(found.checkoutId),
          await readValidatedJson(request, environmentEnableSchema, 4096),
        ),
      );
      return true;
    }
    for (const route of [routes.inspect, routes.refresh]) {
      found = match(route);
      if (found) {
        const input = await readValidatedJson(request, environmentSelectionSchema, 4096);
        reply(
          await (route === routes.refresh ? actions.refresh : actions.inspect)(
            decodeURIComponent(found.checkoutId),
            input,
          ),
        );
        return true;
      }
    }
    found = match(routes.render);
    if (found) {
      reply(
        await actions.render(
          decodeURIComponent(found.checkoutId),
          await readValidatedJson(request, environmentRenderSchema, 4096),
        ),
      );
      return true;
    }
    found = match(routes.reveal);
    if (found) {
      reply(
        await actions.reveal(
          decodeURIComponent(found.checkoutId),
          await readValidatedJson(request, environmentRevealSchema, 4096),
        ),
      );
      return true;
    }
    found = match(routes.propose);
    if (found) {
      reply(
        await actions.propose(
          decodeURIComponent(found.checkoutId),
          await readValidatedJson(request, environmentMutationSchema, 128 * 1024),
        ),
      );
      return true;
    }
    throw httpError(404, "Unknown project environment action.");
  } finally {
    forgetRequestBody(request);
  }
}
