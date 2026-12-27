import type { IncomingMessage, ServerResponse } from "node:http";
import { WORKFLOW_EXTRACTION_ROUTES, type WorkflowActor } from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import {
  listWorkflowExtractionsQuerySchema,
  reserveWorkflowExtractionRequestSchema,
  startWorkflowExtractionAuthoringRequestSchema,
} from "@agent-canvas/shared/schemas/workflow-extraction";
import { httpError, readBoundedBody, readValidatedJson, sendJson } from "../http";
import type { WorkflowExtractionActions } from "./extraction-actions";
import type { WorkflowExtractionAuthoring } from "./extraction-authoring";

export const WORKFLOW_EXTRACTION_REQUEST_BODY_LIMIT_BYTES = 64 * 1024;

export function isWorkflowExtractionRequestPath(pathname: string) {
  return (
    pathname === "/api/workflow-extractions" || pathname.startsWith("/api/workflow-extractions/")
  );
}

export async function enforceWorkflowExtractionRequestBodyLimit(
  request: IncomingMessage,
  url: URL,
) {
  if (!isWorkflowExtractionRequestPath(url.pathname) || request.method !== "POST") return;
  await readBoundedBody(request, WORKFLOW_EXTRACTION_REQUEST_BODY_LIMIT_BYTES);
}

function actorFromVerifiedRequest(request: IncomingMessage): WorkflowActor {
  const signedHostId = request.headers["x-agent-canvas-host-id"];
  if (typeof signedHostId === "string" && signedHostId.trim()) {
    return { kind: "system", id: `host:${signedHostId.trim()}` };
  }
  const localActorId = request.headers["x-agent-canvas-actor-id"];
  return {
    kind: "human",
    id:
      typeof localActorId === "string" && localActorId.trim()
        ? localActorId.trim()
        : "local-control",
  };
}

export async function handleWorkflowExtractionHttpRoute({
  request,
  response,
  url,
  actions,
  authoring,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: WorkflowExtractionActions;
  authoring: WorkflowExtractionAuthoring;
}) {
  const method = request.method ?? "GET";
  const decodedPathname = `/${url.pathname
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent)
    .join("/")}`;
  if (matchApiRoute(WORKFLOW_EXTRACTION_ROUTES.list, method, decodedPathname)) {
    const knownQueryKeys = new Set(["authoringContextId", "limit"]);
    const unknownQueryKey = [...url.searchParams.keys()].find((key) => !knownQueryKeys.has(key));
    const repeatedQueryKey = [...knownQueryKeys].find(
      (key) => url.searchParams.getAll(key).length > 1,
    );
    if (unknownQueryKey || repeatedQueryKey) {
      throw httpError(
        400,
        unknownQueryKey
          ? `Unknown workflow extraction query parameter: ${unknownQueryKey}`
          : `Workflow extraction query parameter may appear only once: ${repeatedQueryKey}`,
      );
    }
    let query;
    try {
      query = listWorkflowExtractionsQuerySchema.parse({
        authoringContextId: url.searchParams.get("authoringContextId") ?? undefined,
        limit: url.searchParams.get("limit") ?? undefined,
      });
    } catch (error) {
      throw httpError(
        400,
        `Query parameters failed validation: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    sendJson(response, actions.list(query));
    return true;
  }
  if (matchApiRoute(WORKFLOW_EXTRACTION_ROUTES.reserve, method, decodedPathname)) {
    const body = await readValidatedJson(
      request,
      reserveWorkflowExtractionRequestSchema,
      WORKFLOW_EXTRACTION_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(response, actions.reserve(body, actorFromVerifiedRequest(request)), 201);
    return true;
  }
  const get = matchApiRoute(WORKFLOW_EXTRACTION_ROUTES.get, method, decodedPathname);
  if (get) {
    sendJson(response, actions.get(get.extractionId));
    return true;
  }
  const start = matchApiRoute(WORKFLOW_EXTRACTION_ROUTES.startAuthoring, method, decodedPathname);
  if (start) {
    const body = await readValidatedJson(
      request,
      startWorkflowExtractionAuthoringRequestSchema,
      WORKFLOW_EXTRACTION_REQUEST_BODY_LIMIT_BYTES,
    );
    const result = authoring.start(start.extractionId, body);
    sendJson(response, result, result.authoringState === "ready" ? 200 : 202);
    return true;
  }
  return false;
}
