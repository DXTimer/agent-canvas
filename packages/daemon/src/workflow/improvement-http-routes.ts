import type { IncomingMessage, ServerResponse } from "node:http";
import type { WorkflowActor } from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import {
  applyWorkflowImprovementProposalRequestSchema,
  resolveWorkflowImprovementSourcesRequestSchema,
  submitWorkflowImprovementProposalRequestSchema,
} from "@agent-canvas/shared/schemas/workflow-improvement";
import { WORKFLOW_IMPROVEMENT_ROUTES } from "@agent-canvas/shared";
import { httpError, readBoundedBody, readValidatedJson, sendJson } from "../http";
import type { WorkflowImprovementActions } from "./improvement-actions";

export const WORKFLOW_IMPROVEMENT_REQUEST_BODY_LIMIT_BYTES = 128 * 1024;

export function isWorkflowImprovementRequestPath(pathname: string) {
  return pathname.startsWith("/api/workflows/") && pathname.includes("/improvement-");
}

export async function enforceWorkflowImprovementRequestBodyLimit(
  request: IncomingMessage,
  url: URL,
) {
  if (!isWorkflowImprovementRequestPath(url.pathname)) return;
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method ?? "")) return;
  await readBoundedBody(request, WORKFLOW_IMPROVEMENT_REQUEST_BODY_LIMIT_BYTES);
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

export async function handleWorkflowImprovementHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: WorkflowImprovementActions;
}) {
  if (!isWorkflowImprovementRequestPath(url.pathname)) return false;
  const method = request.method ?? "GET";
  const decodedPathname = `/${url.pathname
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent)
    .join("/")}`;

  const resolve = matchApiRoute(
    WORKFLOW_IMPROVEMENT_ROUTES.resolveSources,
    method,
    decodedPathname,
  );
  if (resolve) {
    const body = await readValidatedJson(
      request,
      resolveWorkflowImprovementSourcesRequestSchema,
      WORKFLOW_IMPROVEMENT_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(
      response,
      actions.resolveSources(resolve.workflowId, body, actorFromVerifiedRequest(request)),
      201,
    );
    return true;
  }
  const list = matchApiRoute(WORKFLOW_IMPROVEMENT_ROUTES.listProposals, method, decodedPathname);
  if (list) {
    sendJson(response, actions.listProposals(list.workflowId));
    return true;
  }
  const get = matchApiRoute(WORKFLOW_IMPROVEMENT_ROUTES.getProposal, method, decodedPathname);
  if (get) {
    sendJson(response, actions.getProposal(get.workflowId, get.proposalId));
    return true;
  }
  const submit = matchApiRoute(WORKFLOW_IMPROVEMENT_ROUTES.submitProposal, method, decodedPathname);
  if (submit) {
    const body = await readValidatedJson(
      request,
      submitWorkflowImprovementProposalRequestSchema,
      WORKFLOW_IMPROVEMENT_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(
      response,
      actions.submitProposal(submit.workflowId, body, actorFromVerifiedRequest(request)),
      201,
    );
    return true;
  }
  const apply = matchApiRoute(WORKFLOW_IMPROVEMENT_ROUTES.applyProposal, method, decodedPathname);
  if (apply) {
    const body = await readValidatedJson(
      request,
      applyWorkflowImprovementProposalRequestSchema,
      WORKFLOW_IMPROVEMENT_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(
      response,
      actions.applyProposal(
        apply.workflowId,
        apply.proposalId,
        body,
        actorFromVerifiedRequest(request),
      ),
    );
    return true;
  }
  throw httpError(404, `No workflow improvement route for ${method} ${url.pathname}.`);
}
