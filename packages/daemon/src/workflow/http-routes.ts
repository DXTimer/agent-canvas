/**
 * The narrow manual-control surface for the durable workflow kernel.
 *
 * Everything here is inspection plus two mutations: opening a PR-readiness run
 * and delivering one normalized signal. Effect claim/complete/fail, external
 * execution, timers, and adapters are deliberately absent — the outbox is
 * readable so an operator can see what a run owes, and nothing on this surface
 * can cause an effect to run.
 *
 * This handler owns the whole `/api/workflows` namespace: an unmatched path in
 * it answers 404 here rather than falling through to unrelated subsystems.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  WORKFLOW_EFFECT_STATUSES,
  publishWorkflowHandlerRequestSchema,
  copyWorkflowHandlerRequestSchema,
  workflowScriptCheckCommandSchema,
  type WorkflowEffectStatus,
  type WorkflowRunListQuery,
} from "@agent-canvas/shared";
import { defineRoute, matchApiRoute } from "@agent-canvas/shared/api-routes";
import { WORKFLOW_ROUTES } from "@agent-canvas/shared/api-routes";
import { httpError, readBoundedRawBody, readValidatedJson, sendJson } from "../http";
import {
  activateStandaloneWorkflowRequestSchema,
  createStandaloneWorkflowRequestSchema,
  deliverWorkflowSignalRequestSchema,
  mutateStandaloneWorkflowDraftRequestSchema,
  rollbackStandaloneWorkflowRequestSchema,
  startWorkflowRunRequestSchema,
  undoStandaloneWorkflowDraftRequestSchema,
} from "@agent-canvas/shared/schemas/workflow";
import { startSelectedWorkflowAuthoringRequestSchema } from "@agent-canvas/shared/schemas/workflow-selected-authoring";
import {
  createWorkflowAuthoringProposalRequestSchema,
  updateWorkflowAuthoringProposalRequestSchema,
  saveWorkflowAuthoringProposalRequestSchema,
  launchWorkflowAuthoringProposalRequestSchema,
} from "@agent-canvas/shared/schemas/workflow-authoring-proposal";
import type { createWorkflowAuthoringProposalStore } from "./authoring-proposals";
import {
  WORKFLOW_PRIMITIVE_AUTHORING_OPERATIONS,
  type createWorkflowPrimitiveAuthoringAccess,
} from "./primitive-authoring-access";
import type { SessionLaunchResponse } from "@agent-canvas/shared";
import { z } from "zod";
import type {
  StartSelectedWorkflowAuthoringRequest,
  StartSelectedWorkflowAuthoringResponse,
} from "@agent-canvas/shared";
import type { WorkflowActions } from "./actions";
import {
  dispatchWorkflowAgentEffectRequestSchema,
  type WorkflowAgentRuntime,
} from "./agent-runtime";

export const WORKFLOW_AGENT_RUNTIME_ROUTES = {
  dispatchAgentEffect: defineRoute<{ runId: string; effectId: string }, void, unknown, unknown>(
    "POST",
    "/api/workflows/runs/:runId/agent-effects/:effectId/dispatch",
  ),
  listAgentExecutions: defineRoute<{ runId: string }, void, void, unknown>(
    "GET",
    "/api/workflows/runs/:runId/agent-executions",
  ),
} as const;

type WorkflowHttpActions = WorkflowActions &
  Partial<Pick<WorkflowAgentRuntime, "dispatchAgentEffect" | "listExecutions">> & {
    authoringProposals?: ReturnType<typeof createWorkflowAuthoringProposalStore>;
    authoringPrimitives?: ReturnType<typeof createWorkflowPrimitiveAuthoringAccess>;
    proposalScriptChecks?: (
      proposalId: string,
      command: import("@agent-canvas/shared").WorkflowScriptCheckCommand,
    ) => Promise<unknown>;
    preflightAuthoringProvider?: (providerInstanceId: string) => {
      contextId: string;
      hostId: string;
      runtimeAdapter: string;
    };
    launchAuthoringProposal?: (
      id: string,
      idempotencyKey: string,
    ) => Promise<SessionLaunchResponse>;
    startSelectedWorkflowAuthoring?: (
      workflowId: string,
      request: StartSelectedWorkflowAuthoringRequest,
    ) => Promise<StartSelectedWorkflowAuthoringResponse>;
  };

/**
 * Workflow bodies are a start request or one normalized signal — kilobytes, not
 * megabytes. The generic 64MB daemon ceiling exists for backup bundles and
 * binary uploads; applying it here would let a caller stream tens of megabytes
 * into a JSON parse before anything rejected it.
 */
export const WORKFLOW_REQUEST_BODY_LIMIT_BYTES = 64 * 1024;

export function isWorkflowRequestPath(pathname: string): boolean {
  return pathname === "/api/workflows" || pathname.startsWith("/api/workflows/");
}

function carriesBody(method: string | undefined): boolean {
  return method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
}

/**
 * Bound a workflow request body BEFORE anything else reads it.
 *
 * Signed-request verification canonicalizes the body to check the signature, and
 * it reads with the generic 64MB daemon ceiling. Because request bodies are
 * cached per request, a limit applied only inside the route handler would arrive
 * too late: the oversized body would already have been read and buffered, and
 * the 413 would be a verdict on an allocation that had already happened. Reading
 * here first caches the body at the workflow limit, so an oversized declared
 * length or an oversized stream is refused before any large allocation — and the
 * verifier still sees, and signs against, the exact same cached bytes.
 *
 * Keep exact bytes for signed peer requests. The signature verifier requires
 * the raw cache; a UTF-8 decode here would make a later signed POST fail even
 * when its signature is valid. The bounded reader still drains oversized input.
 */
export async function enforceWorkflowRequestBodyLimit(request: IncomingMessage, url: URL) {
  if (!isWorkflowRequestPath(url.pathname)) return;
  if (!carriesBody(request.method)) return;
  await readBoundedRawBody(request, WORKFLOW_REQUEST_BODY_LIMIT_BYTES);
}

function booleanParam(url: URL, name: string): boolean | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw httpError(400, `Query parameter ${name} must be "true" or "false".`);
}

function runListQuery(url: URL): WorkflowRunListQuery {
  const workstreamId = url.searchParams.get("workstreamId") ?? undefined;
  const subjectId = url.searchParams.get("subjectId") ?? undefined;
  const subjectKind = url.searchParams.get("subjectKind") ?? undefined;
  const active = booleanParam(url, "active");
  if (subjectKind && subjectKind !== "pull_request") {
    throw httpError(400, 'Query parameter subjectKind must be "pull_request".');
  }
  if (subjectKind && !subjectId) {
    throw httpError(400, "Query parameter subjectKind requires subjectId.");
  }
  return {
    ...(workstreamId ? { workstreamId } : {}),
    ...(subjectId ? { subject: { kind: "pull_request" as const, pullRequestId: subjectId } } : {}),
    ...(active === undefined ? {} : { active }),
  };
}

function effectStatusParam(url: URL): WorkflowEffectStatus | undefined {
  const raw = url.searchParams.get("status");
  if (raw === null) return undefined;
  if (!WORKFLOW_EFFECT_STATUSES.includes(raw as WorkflowEffectStatus)) {
    throw httpError(
      400,
      `Query parameter status must be one of: ${WORKFLOW_EFFECT_STATUSES.join(", ")}.`,
    );
  }
  return raw as WorkflowEffectStatus;
}

export async function handleWorkflowHttpRoute({
  request,
  response,
  url,
  actions,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  actions: WorkflowHttpActions;
}) {
  if (!isWorkflowRequestPath(url.pathname)) {
    return false;
  }
  const method = request.method ?? "GET";
  // Decode every segment BEFORE any comparison — including the static
  // literal segments — exactly like the segment router this replaces
  // (`.slice(2).map(decodeURIComponent)`), then re-join into a decoded
  // pathname so `matchApiRoute`'s raw segment comparison sees the same
  // already-decoded strings the old literal checks did. `:param` values
  // matchApiRoute returns are therefore already decoded here too, matching
  // the original's direct (un-re-decoded) use of `segments[n]`.
  const segments = url.pathname.split("/").filter(Boolean).slice(2).map(decodeURIComponent);
  const decodedPathname = segments.length
    ? `/api/workflows/${segments.join("/")}`
    : "/api/workflows";
  const actor = workflowRequestActor(request);
  const checkCommand = matchApiRoute(WORKFLOW_ROUTES.scriptChecks, method, decodedPathname);
  if (checkCommand) {
    const body = await readValidatedJson(
      request,
      workflowScriptCheckCommandSchema,
      WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(response, await actions.scriptChecks(checkCommand.workflowId, body));
    return true;
  }
  const proposalCheckCommand = matchApiRoute(
    WORKFLOW_ROUTES.proposalScriptChecks,
    method,
    decodedPathname,
  );
  if (proposalCheckCommand) {
    if (!actions.proposalScriptChecks) throw httpError(503, "Isolated checks are unavailable.");
    const body = await readValidatedJson(
      request,
      workflowScriptCheckCommandSchema,
      WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(response, await actions.proposalScriptChecks(proposalCheckCommand.proposalId, body));
    return true;
  }
  const copyHandler = matchApiRoute(WORKFLOW_ROUTES.copyHandler, method, decodedPathname);
  if (copyHandler) {
    const body = await readValidatedJson(
      request,
      copyWorkflowHandlerRequestSchema,
      WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(response, actions.copyHandler(copyHandler.workflowId, body, actor));
    return true;
  }
  if (matchApiRoute(WORKFLOW_ROUTES.listHandlerLibrary, method, decodedPathname)) {
    sendJson(response, actions.listHandlerLibrary());
    return true;
  }
  const publishHandler = matchApiRoute(WORKFLOW_ROUTES.publishHandler, method, decodedPathname);
  if (publishHandler) {
    const body = await readValidatedJson(
      request,
      publishWorkflowHandlerRequestSchema,
      WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(response, actions.publishHandler(publishHandler.workflowId, body, actor));
    return true;
  }

  if (actions.authoringProposals) {
    const preflight = matchApiRoute(
      WORKFLOW_ROUTES.preflightAuthoringProvider,
      method,
      decodedPathname,
    );
    if (preflight && actions.preflightAuthoringProvider) {
      sendJson(response, actions.preflightAuthoringProvider(preflight.providerInstanceId));
      return true;
    }
    const proposals = actions.authoringProposals;
    if (matchApiRoute(WORKFLOW_ROUTES.listAuthoringProposals, method, decodedPathname)) {
      sendJson(response, { proposals: proposals.list() });
      return true;
    }
    if (matchApiRoute(WORKFLOW_ROUTES.createAuthoringProposal, method, decodedPathname)) {
      const body = await readValidatedJson(
        request,
        createWorkflowAuthoringProposalRequestSchema,
        WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
      );
      sendJson(response, { proposal: proposals.create(body) }, 201);
      return true;
    }
    const getProposal = matchApiRoute(
      WORKFLOW_ROUTES.getAuthoringProposal,
      method,
      decodedPathname,
    );
    if (getProposal) {
      sendJson(response, { proposal: proposals.get(getProposal.proposalId) });
      return true;
    }
    const updateProposal = matchApiRoute(
      WORKFLOW_ROUTES.updateAuthoringProposal,
      method,
      decodedPathname,
    );
    if (updateProposal) {
      const body = await readValidatedJson(
        request,
        updateWorkflowAuthoringProposalRequestSchema,
        WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
      );
      sendJson(response, { proposal: proposals.update(updateProposal.proposalId, body) });
      return true;
    }
    const relayUpdate = matchApiRoute(
      WORKFLOW_ROUTES.relayAuthoringProposalUpdate,
      method,
      decodedPathname,
    );
    if (relayUpdate) {
      const body = await readValidatedJson(
        request,
        updateWorkflowAuthoringProposalRequestSchema.extend({
          agentSessionId: z.string().min(1).max(256),
        }),
        WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
      );
      const proposal = proposals.get(relayUpdate.proposalId);
      const peer = request.headers["x-agent-canvas-host-id"];
      if (
        typeof peer !== "string" ||
        peer !== proposal.hostId ||
        body.agentSessionId !== proposal.sessionId
      ) {
        throw httpError(403, "Authoring session is not bound to this proposal and host.");
      }
      const { agentSessionId: _agentSessionId, ...update } = body;
      sendJson(response, { proposal: proposals.update(relayUpdate.proposalId, update) });
      return true;
    }
    const relayPrimitive = matchApiRoute(
      WORKFLOW_ROUTES.relayAuthoringPrimitive,
      method,
      decodedPathname,
    );
    if (relayPrimitive && actions.authoringPrimitives) {
      const body = await readValidatedJson(
        request,
        z
          .object({
            agentSessionId: z.string().min(1).max(256),
            operation: z.enum(WORKFLOW_PRIMITIVE_AUTHORING_OPERATIONS),
            request: z.record(z.string(), z.unknown()),
          })
          .strict(),
        WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
      );
      const proposal = proposals.get(relayPrimitive.proposalId);
      const peer = request.headers["x-agent-canvas-host-id"];
      if (
        typeof peer !== "string" ||
        peer !== proposal.hostId ||
        body.agentSessionId !== proposal.sessionId
      )
        throw httpError(403, "Authoring session is not bound to this proposal and host.");
      sendJson(
        response,
        await actions.authoringPrimitives(proposal.id, body.operation, body.request),
      );
      return true;
    }
    const saveProposal = matchApiRoute(
      WORKFLOW_ROUTES.saveAuthoringProposal,
      method,
      decodedPathname,
    );
    if (saveProposal) {
      const body = await readValidatedJson(
        request,
        saveWorkflowAuthoringProposalRequestSchema,
        WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
      );
      sendJson(response, {
        proposal: proposals.save(saveProposal.proposalId, body.expectedRevision, actor),
      });
      return true;
    }
    const rebaseProposal = matchApiRoute(
      WORKFLOW_ROUTES.rebaseAuthoringProposal,
      method,
      decodedPathname,
    );
    if (rebaseProposal) {
      const body = await readValidatedJson(
        request,
        saveWorkflowAuthoringProposalRequestSchema,
        WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
      );
      sendJson(response, {
        proposal: proposals.rebase(rebaseProposal.proposalId, body.expectedRevision),
      });
      return true;
    }
    const launchProposal = matchApiRoute(
      WORKFLOW_ROUTES.launchAuthoringProposal,
      method,
      decodedPathname,
    );
    if (launchProposal && actions.launchAuthoringProposal) {
      const body = await readValidatedJson(
        request,
        launchWorkflowAuthoringProposalRequestSchema,
        WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
      );
      sendJson(
        response,
        await actions.launchAuthoringProposal(launchProposal.proposalId, body.idempotencyKey),
      );
      return true;
    }
  }

  if (matchApiRoute(WORKFLOW_ROUTES.listStandaloneWorkflows, method, decodedPathname)) {
    sendJson(response, actions.listStandaloneWorkflows());
    return true;
  }
  if (matchApiRoute(WORKFLOW_ROUTES.createStandaloneWorkflow, method, decodedPathname)) {
    const body = await readValidatedJson(
      request,
      createStandaloneWorkflowRequestSchema,
      WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(response, actions.createStandaloneWorkflow(body, actor), 201);
    return true;
  }

  const draftParams = matchApiRoute(
    WORKFLOW_ROUTES.getStandaloneWorkflowDraft,
    method,
    decodedPathname,
  );
  if (draftParams) {
    sendJson(response, actions.getStandaloneWorkflowDraft(draftParams.workflowId));
    return true;
  }
  const mutateDraftParams = matchApiRoute(
    WORKFLOW_ROUTES.mutateStandaloneWorkflowDraft,
    method,
    decodedPathname,
  );
  if (mutateDraftParams) {
    const body = await readValidatedJson(
      request,
      mutateStandaloneWorkflowDraftRequestSchema,
      WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(
      response,
      actions.mutateStandaloneWorkflowDraft(mutateDraftParams.workflowId, body, actor),
    );
    return true;
  }
  const draftMutationsParams = matchApiRoute(
    WORKFLOW_ROUTES.listStandaloneWorkflowDraftMutations,
    method,
    decodedPathname,
  );
  if (draftMutationsParams) {
    sendJson(
      response,
      actions.listStandaloneWorkflowDraftMutations(draftMutationsParams.workflowId),
    );
    return true;
  }
  const selectedAuthoringParams = matchApiRoute(
    WORKFLOW_ROUTES.startSelectedStandaloneWorkflowAuthoring,
    method,
    decodedPathname,
  );
  if (selectedAuthoringParams) {
    if (!actions.startSelectedWorkflowAuthoring) {
      throw httpError(503, "Workflow authoring session launch is not ready.");
    }
    const body = await readValidatedJson(
      request,
      startSelectedWorkflowAuthoringRequestSchema,
      WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(
      response,
      await actions.startSelectedWorkflowAuthoring(selectedAuthoringParams.workflowId, body),
      201,
    );
    return true;
  }
  const undoParams = matchApiRoute(
    WORKFLOW_ROUTES.undoStandaloneWorkflowDraft,
    method,
    decodedPathname,
  );
  if (undoParams) {
    const body = await readValidatedJson(
      request,
      undoStandaloneWorkflowDraftRequestSchema,
      WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(response, actions.undoStandaloneWorkflowDraft(undoParams.workflowId, body, actor));
    return true;
  }
  const activateParams = matchApiRoute(
    WORKFLOW_ROUTES.activateStandaloneWorkflow,
    method,
    decodedPathname,
  );
  if (activateParams) {
    const body = await readValidatedJson(
      request,
      activateStandaloneWorkflowRequestSchema,
      WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(
      response,
      await actions.activateStandaloneWorkflow(activateParams.workflowId, body, actor),
    );
    return true;
  }
  const versionsParams = matchApiRoute(
    WORKFLOW_ROUTES.listStandaloneWorkflowVersions,
    method,
    decodedPathname,
  );
  if (versionsParams) {
    sendJson(response, actions.listStandaloneWorkflowVersions(versionsParams.workflowId));
    return true;
  }
  const versionParams = matchApiRoute(
    WORKFLOW_ROUTES.getStandaloneWorkflowVersion,
    method,
    decodedPathname,
  );
  if (versionParams) {
    sendJson(
      response,
      actions.getStandaloneWorkflowVersion(versionParams.workflowId, Number(versionParams.version)),
    );
    return true;
  }
  const rollbackParams = matchApiRoute(
    WORKFLOW_ROUTES.rollbackStandaloneWorkflow,
    method,
    decodedPathname,
  );
  if (rollbackParams) {
    const body = await readValidatedJson(
      request,
      rollbackStandaloneWorkflowRequestSchema,
      WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(response, actions.rollbackStandaloneWorkflow(rollbackParams.workflowId, body, actor));
    return true;
  }

  if (matchApiRoute(WORKFLOW_ROUTES.listWorkflowDefinitions, method, decodedPathname)) {
    sendJson(response, actions.listDefinitions(url.searchParams.get("procedureId") ?? undefined));
    return true;
  }

  const definitionParams = matchApiRoute(
    WORKFLOW_ROUTES.getWorkflowDefinition,
    method,
    decodedPathname,
  );
  if (definitionParams) {
    const version = Number(definitionParams.version);
    if (!Number.isInteger(version)) throw httpError(400, "Procedure version must be an integer.");
    sendJson(response, actions.getDefinition(definitionParams.procedureId, version));
    return true;
  }

  if (matchApiRoute(WORKFLOW_ROUTES.listWorkflowWorkstreams, method, decodedPathname)) {
    sendJson(response, actions.listWorkstreams());
    return true;
  }

  const workstreamParams = matchApiRoute(
    WORKFLOW_ROUTES.getWorkflowWorkstream,
    method,
    decodedPathname,
  );
  if (workstreamParams) {
    sendJson(response, actions.getWorkstream(workstreamParams.workstreamId));
    return true;
  }

  if (matchApiRoute(WORKFLOW_ROUTES.listWorkflowRuns, method, decodedPathname)) {
    sendJson(response, actions.listRuns(runListQuery(url)));
    return true;
  }
  if (matchApiRoute(WORKFLOW_ROUTES.startWorkflowRun, method, decodedPathname)) {
    const body = await readValidatedJson(
      request,
      startWorkflowRunRequestSchema,
      WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(response, actions.startPrReadinessRun(body), 201);
    return true;
  }

  const getRunParams = matchApiRoute(WORKFLOW_ROUTES.getWorkflowRun, method, decodedPathname);
  if (getRunParams) {
    sendJson(response, actions.getRun(getRunParams.runId));
    return true;
  }

  const signalsParams = matchApiRoute(WORKFLOW_ROUTES.listWorkflowSignals, method, decodedPathname);
  if (signalsParams) {
    sendJson(response, actions.listSignals(signalsParams.runId));
    return true;
  }
  const deliverSignalParams = matchApiRoute(
    WORKFLOW_ROUTES.deliverWorkflowSignal,
    method,
    decodedPathname,
  );
  if (deliverSignalParams) {
    const body = await readValidatedJson(
      request,
      deliverWorkflowSignalRequestSchema,
      WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
    );
    const result = actions.deliverSignal(deliverSignalParams.runId, body.signal);
    // A duplicate or otherwise inert delivery is a stable, successful answer,
    // not an error: the caller learns the fact was already known.
    sendJson(response, result, result.applied ? 201 : 200);
    return true;
  }

  const effectsParams = matchApiRoute(WORKFLOW_ROUTES.listWorkflowEffects, method, decodedPathname);
  if (effectsParams) {
    sendJson(response, actions.listEffects(effectsParams.runId, effectStatusParam(url)));
    return true;
  }

  const dispatchParams = matchApiRoute(
    WORKFLOW_AGENT_RUNTIME_ROUTES.dispatchAgentEffect,
    method,
    decodedPathname,
  );
  if (dispatchParams) {
    if (!actions.dispatchAgentEffect) throw httpError(503, "Workflow agent runtime is not ready.");
    const body = await readValidatedJson(
      request,
      dispatchWorkflowAgentEffectRequestSchema,
      WORKFLOW_REQUEST_BODY_LIMIT_BYTES,
    );
    sendJson(
      response,
      await actions.dispatchAgentEffect(dispatchParams.runId, dispatchParams.effectId, body),
      202,
    );
    return true;
  }

  const executionParams = matchApiRoute(
    WORKFLOW_AGENT_RUNTIME_ROUTES.listAgentExecutions,
    method,
    decodedPathname,
  );
  if (executionParams) {
    if (!actions.listExecutions) throw httpError(503, "Workflow agent runtime is not ready.");
    actions.getRun(executionParams.runId);
    sendJson(response, { executions: actions.listExecutions(executionParams.runId) });
    return true;
  }
  const replayParams = matchApiRoute(WORKFLOW_ROUTES.replayWorkflowRun, method, decodedPathname);
  if (replayParams) {
    sendJson(response, actions.replayRun(replayParams.runId));
    return true;
  }

  // Keep the generic identity route after every legacy/static child path so
  // `/definitions`, `/runs`, and `/workstreams` are not interpreted as ids.
  const workflowParams = matchApiRoute(
    WORKFLOW_ROUTES.getStandaloneWorkflow,
    method,
    decodedPathname,
  );
  if (workflowParams) {
    sendJson(response, actions.getStandaloneWorkflow(workflowParams.workflowId));
    return true;
  }

  throw httpError(404, `No workflow route for ${method} ${url.pathname}.`);
}

function workflowRequestActor(request: IncomingMessage) {
  const signedHost = request.headers["x-agent-canvas-host-id"];
  return {
    kind: "human" as const,
    id:
      typeof signedHost === "string" && signedHost.trim()
        ? `control:${signedHost}`
        : "control:local-loopback",
  };
}
