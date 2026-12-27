import type { IncomingMessage, ServerResponse } from "node:http";
import { WORKFLOW_EXECUTION_ROUTES, type WorkflowActor } from "@agent-canvas/shared";
import { matchApiRoute } from "@agent-canvas/shared/api-routes";
import {
  cancelWorkflowExecutionRequestSchema,
  createWorkflowExecutionProfileRequestSchema,
  recoverWorkflowExecutionRequestSchema,
  startWorkflowExecutionRequestSchema,
  workflowDecisionResponseRequestSchema,
} from "@agent-canvas/shared/schemas/workflow-execution";
import { httpError, readBoundedBody, readValidatedJson, sendJson } from "../http";
import type { WorkflowExecutionActions } from "./execution-actions";
import type { WorkflowPrimitiveHttpActions } from "./primitives-http-routes";
import { WorkflowPrimitiveError } from "./primitives-store";

export const WORKFLOW_EXECUTION_REQUEST_BODY_LIMIT_BYTES = 64 * 1024;

export function isWorkflowExecutionRequestPath(pathname: string) {
  return (
    pathname === "/api/workflow-execution-profiles" ||
    pathname === "/api/workflow-runs" ||
    pathname.startsWith("/api/workflow-runs/")
  );
}

export async function enforceWorkflowExecutionRequestBodyLimit(request: IncomingMessage, url: URL) {
  if (!isWorkflowExecutionRequestPath(url.pathname)) return;
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method ?? "")) return;
  await readBoundedBody(request, WORKFLOW_EXECUTION_REQUEST_BODY_LIMIT_BYTES);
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

export async function handleWorkflowExecutionHttpRoute({
  request,
  response,
  url,
  actions,
  primitives,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: WorkflowExecutionActions;
  primitives?: WorkflowPrimitiveHttpActions;
}) {
  if (!isWorkflowExecutionRequestPath(url.pathname)) return false;
  const method = request.method ?? "GET";
  const decodedPathname = `/${url.pathname
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent)
    .join("/")}`;

  if (matchApiRoute(WORKFLOW_EXECUTION_ROUTES.listProfiles, method, decodedPathname)) {
    sendJson(response, actions.listProfiles());
    return true;
  }
  if (matchApiRoute(WORKFLOW_EXECUTION_ROUTES.createProfile, method, decodedPathname)) {
    const body = await readValidatedJson(
      request,
      createWorkflowExecutionProfileRequestSchema,
      WORKFLOW_EXECUTION_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(response, actions.createProfile(body, actorFromVerifiedRequest(request)), 201);
    return true;
  }

  if (matchApiRoute(WORKFLOW_EXECUTION_ROUTES.listRuns, method, decodedPathname)) {
    sendJson(
      response,
      actions.listRuns({
        workflowId: url.searchParams.get("workflowId") ?? undefined,
        status: url.searchParams.get("status") ?? undefined,
      }),
    );
    return true;
  }
  if (matchApiRoute(WORKFLOW_EXECUTION_ROUTES.startRun, method, decodedPathname)) {
    const body = await readValidatedJson(
      request,
      startWorkflowExecutionRequestSchema,
      WORKFLOW_EXECUTION_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(response, await actions.startRun(body, actorFromVerifiedRequest(request)), 201);
    return true;
  }
  if (matchApiRoute(WORKFLOW_EXECUTION_ROUTES.latestRuns, method, decodedPathname)) {
    sendJson(response, actions.latestRuns());
    return true;
  }
  const getRun = matchApiRoute(WORKFLOW_EXECUTION_ROUTES.getRun, method, decodedPathname);
  if (getRun) {
    sendJson(response, actions.getRun(getRun.runId));
    return true;
  }
  const cancel = matchApiRoute(WORKFLOW_EXECUTION_ROUTES.cancelRun, method, decodedPathname);
  if (cancel) {
    const body = await readValidatedJson(
      request,
      cancelWorkflowExecutionRequestSchema,
      WORKFLOW_EXECUTION_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(
      response,
      await actions.cancelRun(cancel.runId, body.reason, actorFromVerifiedRequest(request)),
    );
    return true;
  }
  const recover = matchApiRoute(WORKFLOW_EXECUTION_ROUTES.recoverStep, method, decodedPathname);
  if (recover) {
    const body = await readValidatedJson(
      request,
      recoverWorkflowExecutionRequestSchema,
      WORKFLOW_EXECUTION_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(
      response,
      await actions.recoverStep(
        recover.runId,
        recover.stepId,
        body,
        actorFromVerifiedRequest(request),
      ),
    );
    return true;
  }
  const recoveryEvents = matchApiRoute(
    WORKFLOW_EXECUTION_ROUTES.listRecoveryEvents,
    method,
    decodedPathname,
  );
  if (recoveryEvents) {
    sendJson(response, actions.listRecoveryEvents(recoveryEvents.runId));
    return true;
  }
  const attempts = matchApiRoute(WORKFLOW_EXECUTION_ROUTES.listAttempts, method, decodedPathname);
  if (attempts) {
    sendJson(response, actions.listAttempts(attempts.runId));
    return true;
  }
  const decisions = matchApiRoute(WORKFLOW_EXECUTION_ROUTES.listDecisions, method, decodedPathname);
  if (decisions) {
    sendJson(response, actions.listDecisions(decisions.runId));
    return true;
  }
  const respond = matchApiRoute(WORKFLOW_EXECUTION_ROUTES.respondDecision, method, decodedPathname);
  if (respond) {
    const body = await readValidatedJson(
      request,
      workflowDecisionResponseRequestSchema,
      WORKFLOW_EXECUTION_REQUEST_BODY_LIMIT_BYTES,
    );
    const approval = primitives?.store.approval(respond.runId);
    if (primitives && approval?.id === respond.decisionId) {
      if (
        body.outcomeId !== "approve" ||
        body.expectedRevision === undefined ||
        !body.snapshotDigest
      )
        throw httpError(
          422,
          "This approval requires outcome approve, expectedRevision, and snapshotDigest.",
        );
      const run = primitives.runs.getRun(respond.runId);
      const loop = run?.versionSnapshot.executable.steps.find((step) => step.kind === "event_loop");
      if (!run || !loop)
        throw httpError(
          409,
          "The release run is not ready for execution. Reconcile its event loop first.",
        );
      try {
        primitives.store.approve(
          respond.runId,
          body.expectedRevision,
          body.snapshotDigest,
          actorFromVerifiedRequest(request),
        );
        primitives.runs.completeEventLoop(respond.runId, loop.id);
      } catch (error) {
        if (error instanceof WorkflowPrimitiveError)
          throw httpError(error.code === "invalid" ? 422 : 409, error.message);
        throw error;
      }
      primitives.wake();
      sendJson(response, actions.getRun(respond.runId));
      return true;
    }
    sendJson(
      response,
      await actions.respondDecision(
        respond.runId,
        respond.decisionId,
        body,
        actorFromVerifiedRequest(request),
      ),
    );
    return true;
  }
  const evidence = matchApiRoute(WORKFLOW_EXECUTION_ROUTES.listEvidence, method, decodedPathname);
  if (evidence) {
    sendJson(response, actions.listEvidence(evidence.runId));
    return true;
  }
  const artifacts = matchApiRoute(WORKFLOW_EXECUTION_ROUTES.listArtifacts, method, decodedPathname);
  if (artifacts) {
    sendJson(response, actions.listArtifacts(artifacts.runId));
    return true;
  }
  throw httpError(404, `No standalone workflow execution route for ${method} ${url.pathname}.`);
}
