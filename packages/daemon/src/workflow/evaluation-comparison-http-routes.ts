import type { IncomingMessage, ServerResponse } from "node:http";
import type { WorkflowActor } from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import { startWorkflowEvaluationComparisonRequestSchema } from "@agent-canvas/shared/schemas/workflow-improvement";
import { WORKFLOW_IMPROVEMENT_ROUTES } from "../../../shared/src/api-routes-workflow-improvement";
import { readValidatedJson, sendJson } from "../http";
import type { WorkflowEvaluationComparisonActions } from "./evaluation-comparison-actions";

export const WORKFLOW_EVALUATION_COMPARISON_REQUEST_BODY_LIMIT_BYTES = 64 * 1024;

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

export async function handleWorkflowEvaluationComparisonHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: WorkflowEvaluationComparisonActions;
}) {
  const method = request.method ?? "GET";
  const decodedPathname = `/${url.pathname
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent)
    .join("/")}`;
  const start = matchApiRoute(
    WORKFLOW_IMPROVEMENT_ROUTES.startEvaluationComparison,
    method,
    decodedPathname,
  );
  if (start) {
    const body = await readValidatedJson(
      request,
      startWorkflowEvaluationComparisonRequestSchema,
      WORKFLOW_EVALUATION_COMPARISON_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(
      response,
      await actions.start(
        start.workflowId,
        start.proposalId,
        body,
        actorFromVerifiedRequest(request),
      ),
      201,
    );
    return true;
  }
  const list = matchApiRoute(
    WORKFLOW_IMPROVEMENT_ROUTES.listEvaluationComparisons,
    method,
    decodedPathname,
  );
  if (list) {
    sendJson(
      response,
      actions.list(list.workflowId, list.proposalId, actorFromVerifiedRequest(request)),
    );
    return true;
  }
  const get = matchApiRoute(
    WORKFLOW_IMPROVEMENT_ROUTES.getEvaluationComparison,
    method,
    decodedPathname,
  );
  if (get) {
    sendJson(
      response,
      await actions.get(
        get.workflowId,
        get.proposalId,
        get.comparisonId,
        actorFromVerifiedRequest(request),
      ),
    );
    return true;
  }
  const reconcile = matchApiRoute(
    WORKFLOW_IMPROVEMENT_ROUTES.reconcileEvaluationComparison,
    method,
    decodedPathname,
  );
  if (reconcile) {
    sendJson(
      response,
      await actions.reconcile(
        reconcile.workflowId,
        reconcile.proposalId,
        reconcile.comparisonId,
        actorFromVerifiedRequest(request),
      ),
    );
    return true;
  }
  return false;
}
