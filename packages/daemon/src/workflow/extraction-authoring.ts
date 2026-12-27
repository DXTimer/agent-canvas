import {
  WORKFLOW_EXTRACTION_AGENT_OPERATIONS,
  canonicalWorkflowJson,
  type AgentSessionOrchestrationOperation,
  type SessionLaunchOperation,
  type SessionRecord,
  type StartSessionRequest,
  type StartWorkflowExtractionAuthoringRequest,
  type StartWorkflowExtractionAuthoringResponse,
  type WorkflowExtractionJob,
} from "@agent-canvas/shared";
import { httpError } from "../http";
import { getSessionLaunchByIdempotencyKey } from "../sessions/launch-store";
import type { WorkflowExtractionActions } from "./extraction-actions";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type WorkflowExtractionAuthoringDatabase = {
  prepare(sql: string): Statement;
};

export type WorkflowExtractionSessionLaunchManager = {
  enqueueWorkflowExtraction(
    idempotencyKey: string,
    request: StartSessionRequest,
  ): SessionLaunchOperation;
  retry(id: string): SessionLaunchOperation;
  get(id: string): SessionLaunchOperation;
};

const ACTIVE_LAUNCH_PHASES = new Set([
  "resolving_context",
  "naming_session",
  "provisioning_worktree",
  "starting_runtime",
]);

function extractionLaunchRequest(
  extraction: WorkflowExtractionJob,
  request: StartWorkflowExtractionAuthoringRequest,
  hostId: string,
): StartSessionRequest {
  return {
    hostId,
    contextId: extraction.authoringContextId,
    runtimeAdapter: request.runtimeAdapter,
    ...(request.providerInstanceId ? { providerInstanceId: request.providerInstanceId } : {}),
    title: `Extract workflow: ${extraction.targetWorkflowId}`,
    prompt: [
      `Author workflow extraction ${extraction.id} for target ${extraction.targetWorkflowId}.`,
      "Use only the Agent Canvas workflow-extraction context and submit tools.",
      "Resolve the bounded source context, follow the retained/omitted directives returned there, and submit one inactive draft with at least one exact evaluation case.",
      "Do not activate the workflow or use generic workflow creation or mutation tools.",
    ].join(" "),
    mode: "real",
    contextMode: "pinned",
    workflowExtraction: {
      extractionId: extraction.id,
      targetWorkflowId: extraction.targetWorkflowId,
      reservationGeneration: 0,
    },
  };
}

function exactExtractionCapabilityId(
  db: WorkflowExtractionAuthoringDatabase,
  sessionId: string,
  timestamp: string,
) {
  const expected = [...WORKFLOW_EXTRACTION_AGENT_OPERATIONS];
  const rows = db
    .prepare(
      `SELECT id, operations_json, expires_at
       FROM agent_session_orchestration_capabilities
       WHERE session_id = ? AND state = 'active' AND revoked_at IS NULL
       ORDER BY created_at ASC, id ASC`,
    )
    .all(sessionId) as Array<{ id: string; operations_json: string; expires_at: string }>;
  for (const row of rows) {
    let operations: unknown;
    try {
      operations = JSON.parse(row.operations_json);
    } catch {
      continue;
    }
    const expiresAt = Date.parse(row.expires_at);
    const currentTime = Date.parse(timestamp);
    if (
      Number.isFinite(expiresAt) &&
      Number.isFinite(currentTime) &&
      expiresAt > currentTime &&
      expiresAt - currentTime <= 8 * 60 * 60 * 1_000 &&
      Array.isArray(operations) &&
      operations.length === expected.length &&
      expected.every((operation) => operations.includes(operation)) &&
      canonicalWorkflowJson(operations) === row.operations_json
    ) {
      return row.id;
    }
  }
  return undefined;
}

export function createWorkflowExtractionAuthoring({
  db,
  actions,
  sessionLaunches,
  now,
}: {
  db: WorkflowExtractionAuthoringDatabase;
  actions: WorkflowExtractionActions;
  sessionLaunches: WorkflowExtractionSessionLaunchManager;
  now: () => string;
}) {
  const start = (
    extractionId: string,
    request: StartWorkflowExtractionAuthoringRequest,
  ): StartWorkflowExtractionAuthoringResponse => {
    let extraction = actions.get(extractionId).extraction;
    if (extraction.state !== "reserved") {
      throw httpError(409, `Workflow extraction ${extraction.id} is not awaiting authoring.`);
    }
    if (!extraction.authoringSessionId && extraction.generation !== request.expectedGeneration) {
      throw httpError(
        409,
        `Workflow extraction generation conflict: expected ${request.expectedGeneration}, current ${extraction.generation}.`,
      );
    }
    const context = db
      .prepare("SELECT host_id FROM filesystem_contexts WHERE id = ?")
      .get(extraction.authoringContextId) as { host_id: string } | undefined;
    if (!context) {
      throw httpError(404, `Authoring context ${extraction.authoringContextId} does not exist.`);
    }
    const launchRequest = extractionLaunchRequest(extraction, request, context.host_id);
    let launch = sessionLaunches.enqueueWorkflowExtraction(
      extraction.launchIdempotencyKey,
      launchRequest,
    );
    if (extraction.authoringSessionId) {
      if (
        launch.id !== extraction.launchOperationId ||
        launch.reservedSessionId !== extraction.authoringSessionId ||
        (launch.sessionId !== undefined && launch.sessionId !== extraction.authoringSessionId)
      ) {
        throw httpError(409, "Bound workflow extraction launch identity is inconsistent.");
      }
      actions.assertAuthoringBinding(extraction.id, {
        kind: "agent",
        id: extraction.authoringSessionId,
      });
      if (launch.phase === "failed" || launch.phase === "canceled") {
        throw httpError(409, launch.error ?? "Workflow extraction authoring launch failed.");
      }
      return {
        extraction,
        launch,
        authoringState: launch.phase === "ready" ? "ready" : "launching",
      };
    }
    if (launch.phase === "failed" || launch.phase === "canceled") {
      launch = sessionLaunches.retry(launch.id);
    }
    if (launch.phase !== "ready" || !launch.sessionId) {
      return { extraction, launch, authoringState: "launching" };
    }
    const capabilityId = exactExtractionCapabilityId(db, launch.sessionId, now());
    if (!capabilityId) {
      throw httpError(
        409,
        "Ready workflow extraction session has no active extraction-only capability.",
      );
    }
    extraction = actions.bindAuthoringSession(extraction.id, {
      expectedGeneration: extraction.generation,
      launchOperationId: launch.id,
      orchestrationCapabilityId: capabilityId,
    });
    return { extraction, launch, authoringState: "ready" };
  };

  return { start };
}

export function bindWorkflowExtractionBeforeProviderStart({
  db,
  actions,
  session,
  request,
  orchestrationCapabilityId,
}: {
  db: WorkflowExtractionAuthoringDatabase;
  actions: WorkflowExtractionActions;
  session: SessionRecord;
  request: StartSessionRequest;
  orchestrationCapabilityId?: string;
}) {
  const purpose = request.workflowExtraction;
  if (!purpose) return;
  if (!orchestrationCapabilityId) {
    throw new Error("Workflow extraction launch has no extraction-only capability.");
  }
  const launch = getSessionLaunchByIdempotencyKey(
    db,
    `workflow-extraction:${purpose.extractionId}`,
  );
  if (!launch || launch.reservedSessionId !== session.id) {
    throw new Error("Workflow extraction launch has no exact reserved session receipt.");
  }
  actions.bindAuthoringSession(purpose.extractionId, {
    expectedGeneration: purpose.reservationGeneration,
    launchOperationId: launch.id,
    orchestrationCapabilityId,
  });
}

export function extractionCapabilityOperationsForLaunch(
  db: WorkflowExtractionAuthoringDatabase,
  session: SessionRecord,
  request: StartSessionRequest,
): AgentSessionOrchestrationOperation[] | undefined {
  const purpose = request.workflowExtraction;
  if (!purpose) return undefined;
  const job = db
    .prepare("SELECT * FROM workflow_extraction_jobs WHERE id = ?")
    .get(purpose.extractionId) as Record<string, unknown> | undefined;
  if (!job) {
    throw new Error("Workflow extraction launch has no durable reservation.");
  }
  const launchIdempotencyKey = String(job.launch_idempotency_key);
  const launch = getSessionLaunchByIdempotencyKey(db, launchIdempotencyKey);
  const context = db
    .prepare("SELECT host_id FROM filesystem_contexts WHERE id = ?")
    .get(String(job.authoring_context_id)) as { host_id: string } | undefined;
  const persistedRequest = launch?.request;
  const receivedRequest = { ...request };
  delete receivedRequest.reservedSessionId;
  if (
    job.state !== "reserved" ||
    Number(job.generation) !== 0 ||
    job.authoring_session_id !== null ||
    job.target_workflow_id !== purpose.targetWorkflowId ||
    job.authoring_context_id !== session.contextId ||
    context?.host_id !== session.hostId ||
    session.contextId !== request.contextId ||
    request.reservedSessionId !== session.id ||
    launch?.idempotencyKey !== `workflow-extraction:${purpose.extractionId}` ||
    launch.reservedSessionId !== session.id ||
    launch.hostId !== session.hostId ||
    !ACTIVE_LAUNCH_PHASES.has(launch.phase) ||
    persistedRequest?.workflowExtraction?.extractionId !== purpose.extractionId ||
    persistedRequest.workflowExtraction.targetWorkflowId !== purpose.targetWorkflowId ||
    persistedRequest.workflowExtraction.reservationGeneration !== 0 ||
    canonicalWorkflowJson(persistedRequest) !== canonicalWorkflowJson(receivedRequest)
  ) {
    throw new Error(
      "Workflow extraction capability requires the exact active daemon launch reservation.",
    );
  }
  return [...WORKFLOW_EXTRACTION_AGENT_OPERATIONS];
}

export function workflowExtractionIdForAuthoringSession(
  db: WorkflowExtractionAuthoringDatabase,
  sessionId: string,
): string | undefined {
  const installed = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workflow_extraction_jobs'",
    )
    .get();
  if (!installed) return undefined;
  const row = db
    .prepare(
      `SELECT id FROM workflow_extraction_jobs
       WHERE authoring_session_id = ? AND state IN ('reserved', 'submitted')`,
    )
    .get(sessionId) as { id: string } | undefined;
  return row?.id;
}

export type WorkflowExtractionAuthoring = ReturnType<typeof createWorkflowExtractionAuthoring>;
