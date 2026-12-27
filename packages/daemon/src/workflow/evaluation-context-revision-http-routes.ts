import type { IncomingMessage, ServerResponse } from "node:http";
import { WORKFLOW_IMPROVEMENT_ROUTES } from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import { workflowEvaluationContextRevisionQuerySchema } from "@agent-canvas/shared/schemas/workflow-improvement";
import { httpError, sendJson } from "../http";
import type { WorkflowEvaluationContextRevisionActions } from "./evaluation-context-revision-actions";

const QUERY_KEYS = ["hostId", "contextId"] as const;

function validatedQueryParams(url: URL) {
  const allowed = new Set<string>(QUERY_KEYS);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key)) {
      throw httpError(400, `Unsupported evaluation context revision query key: ${key}.`);
    }
  }
  for (const key of QUERY_KEYS) {
    if (url.searchParams.getAll(key).length !== 1) {
      throw httpError(
        400,
        `Evaluation context revision query key ${key} must appear exactly once.`,
      );
    }
  }
  return {
    hostId: url.searchParams.get("hostId"),
    contextId: url.searchParams.get("contextId"),
  };
}

export function isWorkflowEvaluationContextRevisionRequestPath(pathname: string) {
  return pathname === WORKFLOW_IMPROVEMENT_ROUTES.evaluationContextRevision.path;
}

export async function handleWorkflowEvaluationContextRevisionHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: WorkflowEvaluationContextRevisionActions;
}) {
  if (!isWorkflowEvaluationContextRevisionRequestPath(url.pathname)) return false;
  if (
    !matchApiRoute(
      WORKFLOW_IMPROVEMENT_ROUTES.evaluationContextRevision,
      request.method ?? "GET",
      url.pathname,
    )
  ) {
    throw httpError(
      404,
      `No evaluation context revision route for ${request.method} ${url.pathname}.`,
    );
  }
  let query;
  try {
    query = workflowEvaluationContextRevisionQuerySchema.parse(validatedQueryParams(url));
  } catch (error) {
    if (error && typeof error === "object" && "status" in error) throw error;
    throw httpError(
      400,
      `Query parameters failed validation: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  sendJson(response, await actions.read(query));
  return true;
}
