import type { IncomingMessage, ServerResponse } from "node:http";
import { WORK_INSPECTION_ROUTES, matchApiRoute } from "@agent-canvas/shared/api-routes";
import { workInspectQuerySchema, workQuerySchema } from "@agent-canvas/shared/schemas/work";
import {
  controlCorsHeaders,
  requireProtectedControlRequest,
} from "../auth/human-control-http-routes";
import { httpError, sendJson } from "../http";
import type { createWorkInspectionActions } from "./inspection";

export async function handleWorkHttpRoute({
  request,
  response,
  url,
  actions,
  allowedOrigins,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: ReturnType<typeof createWorkInspectionActions>;
  allowedOrigins: string[];
}) {
  if (!url.pathname.startsWith("/api/work/inspection")) return false;
  const origin = requireProtectedControlRequest(request, allowedOrigins);
  if (request.method !== "GET") throw httpError(405, "Work inspection is read-only.");
  for (const key of url.searchParams.keys()) {
    if (url.searchParams.getAll(key).length > 1)
      throw httpError(400, "Repeated query parameters are not supported.");
  }
  const query = Object.fromEntries(url.searchParams);
  if (matchApiRoute(WORK_INSPECTION_ROUTES.humanActions, request.method, url.pathname)) {
    if (request.headers.authorization)
      throw httpError(403, "Agent credentials cannot read human actions.");
    if (url.search) throw httpError(400, "Unexpected human action query parameters.");
    sendJson(response, actions.humanActions(), 200, controlCorsHeaders(origin));
    return true;
  }
  const contextMatch = matchApiRoute(
    WORK_INSPECTION_ROUTES.inspectContext,
    request.method,
    url.pathname,
  );
  if (contextMatch) {
    if (url.search) throw httpError(400, "Unexpected context query parameters.");
    sendJson(
      response,
      actions.context(decodeURIComponent(contextMatch.contextId)),
      200,
      controlCorsHeaders(origin),
    );
    return true;
  }
  if (matchApiRoute(WORK_INSPECTION_ROUTES.listWork, request.method, url.pathname)) {
    const parsed = workQuerySchema.safeParse({
      ...query,
      ...(query.needsAttention === "true" || query.needsAttention === "false"
        ? { needsAttention: query.needsAttention === "true" }
        : {}),
    });
    if (!parsed.success) throw httpError(400, "Invalid work query.");
    sendJson(response, await actions.list(parsed.data), 200, controlCorsHeaders(origin));
    return true;
  }
  const decisions = matchApiRoute(
    WORK_INSPECTION_ROUTES.workDecisions,
    request.method,
    url.pathname,
  );
  if (decisions) {
    if ("id" in query) throw httpError(400, "The work identity belongs in the URL path.");
    const parsed = workInspectQuerySchema.safeParse({
      ...query,
      id: decodeURIComponent(decisions.id),
    });
    if (!parsed.success) throw httpError(400, "Invalid work decisions query.");
    sendJson(response, actions.decisions(parsed.data), 200, controlCorsHeaders(origin));
    return true;
  }
  const match = matchApiRoute(WORK_INSPECTION_ROUTES.inspectWork, request.method, url.pathname);
  if (match) {
    if ("id" in query) throw httpError(400, "The work identity belongs in the URL path.");
    const parsed = workInspectQuerySchema.safeParse({
      ...query,
      id: decodeURIComponent(match.id),
    });
    if (!parsed.success) throw httpError(400, "Invalid work inspection query.");
    sendJson(response, await actions.inspect(parsed.data), 200, controlCorsHeaders(origin));
    return true;
  }
  throw httpError(404, "Work route not found.");
}
