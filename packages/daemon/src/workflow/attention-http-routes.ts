import type { IncomingMessage, ServerResponse } from "node:http";
import { WORKFLOW_EXECUTION_ROUTES } from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import { workflowAttentionListQuerySchema } from "@agent-canvas/shared/schemas/workflow-attention";
import { httpError, sendJson } from "../http";
import type { WorkflowAttentionReadModel } from "./attention-read-model";

export type WorkflowAttentionRouteActions = Pick<WorkflowAttentionReadModel, "list">;

const WORKFLOW_ATTENTION_QUERY_KEYS = ["workflowId", "runId", "reason"] as const;

function validatedQueryParams(url: URL) {
  const allowed = new Set<string>(WORKFLOW_ATTENTION_QUERY_KEYS);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key))
      throw httpError(400, `Unsupported workflow attention query key: ${key}.`);
  }
  for (const key of WORKFLOW_ATTENTION_QUERY_KEYS) {
    if (url.searchParams.getAll(key).length > 1) {
      throw httpError(400, `Workflow attention query key ${key} may appear only once.`);
    }
  }
  return {
    workflowId: url.searchParams.get("workflowId") ?? undefined,
    runId: url.searchParams.get("runId") ?? undefined,
    reason: url.searchParams.get("reason") ?? undefined,
  };
}

export function isWorkflowAttentionRequestPath(pathname: string) {
  return pathname === WORKFLOW_EXECUTION_ROUTES.listAttention.path;
}

export async function handleWorkflowAttentionHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: WorkflowAttentionRouteActions;
}) {
  if (!isWorkflowAttentionRequestPath(url.pathname)) return false;
  const pathname = `/${url.pathname.split("/").filter(Boolean).map(decodeURIComponent).join("/")}`;
  if (!matchApiRoute(WORKFLOW_EXECUTION_ROUTES.listAttention, request.method ?? "GET", pathname)) {
    throw httpError(404, `No workflow attention route for ${request.method} ${url.pathname}.`);
  }
  let query;
  try {
    query = workflowAttentionListQuerySchema.parse(validatedQueryParams(url));
  } catch (error) {
    throw httpError(
      400,
      `Query parameters failed validation: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  sendJson(response, actions.list(query));
  return true;
}
