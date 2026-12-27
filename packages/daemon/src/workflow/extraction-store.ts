import { createHash } from "node:crypto";
import {
  canonicalWorkflowJson,
  emptyWorkflowLayout,
  workflowExecutableDigest,
  WORKFLOW_EXTRACTION_AGENT_OPERATIONS,
  WORKFLOW_DOCUMENT_SCHEMA_VERSIONS,
  type ReserveWorkflowExtractionRequest,
  type ListWorkflowExtractionsQuery,
  type SubmitWorkflowExtractionDraftRequest,
  type SubmitWorkflowExtractionDraftResponse,
  type WorkflowActor,
  type WorkflowDraft,
  type WorkflowEvaluationCase,
  type WorkflowExecutableDocument,
  type WorkflowExtractionDirectives,
  type WorkflowExtractionJob,
  type WorkflowExtractionProvenance,
  type WorkflowExtractionSourcePlan,
  type WorkflowImprovementSourceSelection,
  type WorkflowImprovementSourceSnapshot,
  type WorkflowRecord,
} from "@agent-canvas/shared";
import {
  workflowExecutableDocumentSchema,
  workflowLayoutSchema,
} from "@agent-canvas/shared/schemas/workflow-authoring";
import { workflowEvaluationExpectationSchema } from "@agent-canvas/shared/schemas/workflow-improvement";
import { getSessionLaunch } from "../sessions/launch-store";
import { now as systemNow, stableId } from "../system/ids";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type WorkflowExtractionDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
};

export type WorkflowExtractionStoreErrorCode =
  | "extraction_invalid"
  | "extraction_unknown"
  | "extraction_conflict"
  | "extraction_forbidden"
  | "extraction_stale"
  | "source_unknown"
  | "target_conflict";

export class WorkflowExtractionStoreError extends Error {
  constructor(
    readonly code: WorkflowExtractionStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkflowExtractionStoreError";
  }
}

export type ReserveWorkflowExtractionInput = ReserveWorkflowExtractionRequest & {
  requestedBy: WorkflowActor;
};

export type BindWorkflowExtractionSessionInput = {
  extractionId: string;
  expectedGeneration: number;
  launchOperationId: string;
  orchestrationCapabilityId: string;
};

export type AttachWorkflowExtractionSnapshotInput = {
  extractionId: string;
  expectedGeneration: number;
  snapshotId: string;
  snapshotDigest: string;
  actor: WorkflowActor;
};

export type SubmitWorkflowExtractionInput = SubmitWorkflowExtractionDraftRequest & {
  extractionId: string;
  actor: WorkflowActor;
};

function digest(value: unknown) {
  return `sha256:${createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex")}`;
}

function boundedText(value: unknown, name: string, maximum: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > maximum) {
    throw new WorkflowExtractionStoreError(
      "extraction_invalid",
      `${name} must be a non-empty string of at most ${maximum} characters.`,
    );
  }
  return value.trim();
}

function assertActor(actor: WorkflowActor) {
  if (!actor || !["human", "agent", "system"].includes(actor.kind)) {
    throw new WorkflowExtractionStoreError(
      "extraction_invalid",
      "Workflow extraction actor is invalid.",
    );
  }
  boundedText(actor.id, "actor.id", 200);
}

function selectionKey(selection: WorkflowImprovementSourceSelection) {
  return selection.kind === "session"
    ? `session:${boundedText(selection.sessionId, "sessionId", 200)}`
    : `workflow_run:${boundedText(selection.runId, "runId", 200)}`;
}

function sourceReferenceKey(source: WorkflowImprovementSourceSnapshot["sources"][number]) {
  if (source.kind === "session" || source.kind === "event") {
    return `session:${source.sessionId}`;
  }
  return `workflow_run:${source.runId}`;
}

export function canonicalWorkflowExtractionSourcePlan(
  plan: WorkflowExtractionSourcePlan,
): WorkflowExtractionSourcePlan {
  if (!plan || !Array.isArray(plan.included) || !Array.isArray(plan.excluded)) {
    throw new WorkflowExtractionStoreError(
      "extraction_invalid",
      "Workflow extraction source plan is required.",
    );
  }
  if (plan.included.length < 1 || plan.included.length > 5 || plan.excluded.length > 20) {
    throw new WorkflowExtractionStoreError(
      "extraction_invalid",
      "Workflow extraction needs 1-5 included roots and at most 20 excluded roots.",
    );
  }
  const normalize = (selection: WorkflowImprovementSourceSelection) => {
    if (selection.kind === "session") {
      return {
        kind: "session" as const,
        sessionId: boundedText(selection.sessionId, "sessionId", 200),
      };
    }
    if (selection.kind === "workflow_run") {
      return {
        kind: "workflow_run" as const,
        runId: boundedText(selection.runId, "runId", 200),
      };
    }
    throw new WorkflowExtractionStoreError(
      "extraction_invalid",
      "Workflow extraction source kind is unsupported.",
    );
  };
  const included = plan.included.map(normalize);
  const excluded = plan.excluded.map(normalize);
  const includedKeys = included.map(selectionKey);
  const excludedKeys = excluded.map(selectionKey);
  if (
    new Set(includedKeys).size !== includedKeys.length ||
    new Set(excludedKeys).size !== excludedKeys.length ||
    excludedKeys.some((key) => includedKeys.includes(key))
  ) {
    throw new WorkflowExtractionStoreError(
      "extraction_invalid",
      "Included and excluded source roots must be unique and disjoint.",
    );
  }
  return { included, excluded };
}

export function canonicalWorkflowExtractionDirectives(
  directives: WorkflowExtractionDirectives,
): WorkflowExtractionDirectives {
  if (!directives || !Array.isArray(directives.retain) || !Array.isArray(directives.omit)) {
    throw new WorkflowExtractionStoreError(
      "extraction_invalid",
      "Workflow extraction directives are required.",
    );
  }
  if (directives.retain.length > 20 || directives.omit.length > 20) {
    throw new WorkflowExtractionStoreError(
      "extraction_invalid",
      "Workflow extraction retain and omit directives are limited to 20 entries each.",
    );
  }
  const normalize = (value: string, name: string) => boundedText(value, name, 2_000);
  const retain = directives.retain.map((value) => normalize(value, "retain directive"));
  const omit = directives.omit.map((value) => normalize(value, "omit directive"));
  if (new Set(retain).size !== retain.length || new Set(omit).size !== omit.length) {
    throw new WorkflowExtractionStoreError(
      "extraction_invalid",
      "Workflow extraction directives must be unique within each list.",
    );
  }
  return { retain, omit };
}

function parseJson<T>(value: unknown): T {
  if (typeof value !== "string") {
    throw new WorkflowExtractionStoreError(
      "extraction_invalid",
      "Stored workflow extraction JSON is malformed.",
    );
  }
  return JSON.parse(value) as T;
}

function parseCanonicalJson<T>(value: unknown, label: string): T {
  const parsed = parseJson<T>(value);
  if (canonicalWorkflowJson(parsed) !== value) {
    throw new WorkflowExtractionStoreError(
      "extraction_conflict",
      `Stored workflow extraction ${label} is not canonical.`,
    );
  }
  return parsed;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function extractionFromRow(row: Record<string, unknown>): WorkflowExtractionJob {
  return {
    id: String(row.id),
    idempotencyKey: String(row.idempotency_key),
    requestDigest: String(row.request_digest),
    targetWorkflowId: String(row.target_workflow_id),
    authoringContextId: String(row.authoring_context_id),
    launchIdempotencyKey: String(row.launch_idempotency_key),
    state: String(row.state) as WorkflowExtractionJob["state"],
    generation: Number(row.generation),
    sourcePlan: parseJson(row.source_plan_json),
    directives: parseJson(row.directives_json),
    requestedBy: parseJson(row.requested_by_json),
    ...(optionalText(row.authoring_session_id)
      ? { authoringSessionId: String(row.authoring_session_id) }
      : {}),
    ...(optionalText(row.launch_operation_id)
      ? { launchOperationId: String(row.launch_operation_id) }
      : {}),
    ...(optionalText(row.orchestration_capability_id)
      ? { orchestrationCapabilityId: String(row.orchestration_capability_id) }
      : {}),
    ...(optionalText(row.source_snapshot_id)
      ? { sourceSnapshotId: String(row.source_snapshot_id) }
      : {}),
    ...(optionalText(row.source_snapshot_digest)
      ? { sourceSnapshotDigest: String(row.source_snapshot_digest) }
      : {}),
    ...(optionalText(row.submission_idempotency_key)
      ? { submissionIdempotencyKey: String(row.submission_idempotency_key) }
      : {}),
    ...(optionalText(row.submission_digest)
      ? { submissionDigest: String(row.submission_digest) }
      : {}),
    ...(optionalText(row.initial_executable_digest)
      ? { initialExecutableDigest: String(row.initial_executable_digest) }
      : {}),
    ...(optionalText(row.last_error) ? { lastError: String(row.last_error) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(optionalText(row.completed_at) ? { completedAt: String(row.completed_at) } : {}),
  };
}

function provenanceFromRow(row: Record<string, unknown>): WorkflowExtractionProvenance {
  const initialExecutable = parseCanonicalJson<WorkflowExecutableDocument>(
    row.initial_executable_json,
    "initial executable",
  );
  const executableResult = workflowExecutableDocumentSchema.safeParse(initialExecutable);
  if (
    !executableResult.success ||
    workflowExecutableDigest(executableResult.data) !== row.initial_executable_digest
  ) {
    throw new WorkflowExtractionStoreError(
      "extraction_conflict",
      "Stored workflow extraction initial executable does not match its verified digest.",
    );
  }
  return {
    extractionId: String(row.extraction_id),
    workflowId: String(row.workflow_id),
    sourceSnapshotId: String(row.source_snapshot_id),
    sourceSnapshotDigest: String(row.source_snapshot_digest),
    sourcePlan: parseJson(row.source_plan_json),
    directives: parseJson(row.directives_json),
    initialExecutable: executableResult.data,
    initialExecutableDigest: String(row.initial_executable_digest),
    evaluationCases: parseJson(row.evaluation_cases_json),
    rationale: String(row.rationale),
    createdBy: parseJson(row.created_by_json),
    createdAt: String(row.created_at),
    provenanceState: String(row.provenance_state) as "computed" | "restored",
  };
}

function workflowFromRow(row: Record<string, unknown>): WorkflowRecord {
  return {
    id: String(row.id),
    title: String(row.title),
    ...(optionalText(row.description) ? { description: String(row.description) } : {}),
    ...(row.active_version === null || row.active_version === undefined
      ? {}
      : { activeVersion: Number(row.active_version) }),
    createdBy: parseJson(row.created_by_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function draftFromRow(row: Record<string, unknown>): WorkflowDraft {
  return {
    workflowId: String(row.workflow_id),
    revision: Number(row.revision),
    layoutRevision: Number(row.layout_revision),
    executable: parseJson(row.executable_json),
    layout: parseJson(row.layout_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function evaluationCaseFromRow(row: Record<string, unknown>): WorkflowEvaluationCase {
  return {
    id: String(row.id),
    workflowId: String(row.workflow_id),
    revision: Number(row.revision),
    title: String(row.title),
    inputs: parseJson(row.inputs_json),
    expected: parseJson(row.expected_json),
    sourceSnapshotIds: parseJson(row.source_snapshot_ids_json),
    createdBy: parseJson(row.created_by_json),
    createdAt: String(row.created_at),
    provenanceState: String(row.provenance_state) as WorkflowEvaluationCase["provenanceState"],
  };
}

export function createWorkflowExtractionStore({
  db,
  now = systemNow,
  newId = (prefix: string) => `${prefix}-${stableId(`${prefix}:${now()}:${Math.random()}`)}`,
}: {
  db: WorkflowExtractionDatabase;
  now?: () => string;
  newId?: (prefix: string) => string;
}) {
  const transact = <T>(work: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw error;
    }
  };

  const get = (extractionId: string): WorkflowExtractionJob | undefined => {
    const row = db
      .prepare("SELECT * FROM workflow_extraction_jobs WHERE id = ?")
      .get(extractionId) as Record<string, unknown> | undefined;
    return row ? extractionFromRow(row) : undefined;
  };

  const list = (query: ListWorkflowExtractionsQuery = {}): WorkflowExtractionJob[] => {
    const limit = query.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new WorkflowExtractionStoreError(
        "extraction_invalid",
        "Workflow extraction list limit must be an integer from 1 to 100.",
      );
    }
    const rows = query.authoringContextId
      ? db
          .prepare(
            `SELECT * FROM workflow_extraction_jobs
             WHERE authoring_context_id = ?
             ORDER BY updated_at DESC, id DESC
             LIMIT ?`,
          )
          .all(boundedText(query.authoringContextId, "authoringContextId", 200), limit)
      : db
          .prepare(
            `SELECT * FROM workflow_extraction_jobs
             ORDER BY updated_at DESC, id DESC
             LIMIT ?`,
          )
          .all(limit);
    return rows.map((row) => extractionFromRow(row as Record<string, unknown>));
  };

  const getProvenance = (workflowId: string): WorkflowExtractionProvenance | undefined => {
    const row = db
      .prepare("SELECT * FROM workflow_extraction_provenance WHERE workflow_id = ?")
      .get(workflowId) as Record<string, unknown> | undefined;
    return row ? provenanceFromRow(row) : undefined;
  };

  const getByAuthoringSession = (sessionId: string): WorkflowExtractionJob | undefined => {
    const row = db
      .prepare("SELECT * FROM workflow_extraction_jobs WHERE authoring_session_id = ?")
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? extractionFromRow(row) : undefined;
  };

  const requireExtraction = (extractionId: string) => {
    const extraction = get(extractionId);
    if (!extraction) {
      throw new WorkflowExtractionStoreError(
        "extraction_unknown",
        `Unknown workflow extraction: ${extractionId}`,
      );
    }
    return extraction;
  };

  const requireGeneration = (extraction: WorkflowExtractionJob, expectedGeneration: number) => {
    if (!Number.isInteger(expectedGeneration) || expectedGeneration < 0) {
      throw new WorkflowExtractionStoreError(
        "extraction_invalid",
        "Workflow extraction generation must be a non-negative integer.",
      );
    }
    if (extraction.generation !== expectedGeneration) {
      throw new WorkflowExtractionStoreError(
        "extraction_stale",
        `Workflow extraction generation conflict: expected ${expectedGeneration}, current ${extraction.generation}.`,
      );
    }
  };

  const reserve = (input: ReserveWorkflowExtractionInput): WorkflowExtractionJob => {
    assertActor(input.requestedBy);
    const idempotencyKey = boundedText(input.idempotencyKey, "idempotencyKey", 200);
    const targetWorkflowId = boundedText(input.targetWorkflowId, "targetWorkflowId", 200);
    const authoringContextId = boundedText(input.authoringContextId, "authoringContextId", 200);
    const sourcePlan = canonicalWorkflowExtractionSourcePlan(input.sourcePlan);
    const directives = canonicalWorkflowExtractionDirectives(input.directives);
    const requestDigest = digest({
      targetWorkflowId,
      authoringContextId,
      sourcePlan,
      directives,
      actor: input.requestedBy,
    });
    return transact(() => {
      const existing = db
        .prepare("SELECT * FROM workflow_extraction_jobs WHERE idempotency_key = ?")
        .get(idempotencyKey) as Record<string, unknown> | undefined;
      if (existing) {
        const extraction = extractionFromRow(existing);
        if (extraction.requestDigest !== requestDigest) {
          throw new WorkflowExtractionStoreError(
            "extraction_conflict",
            "Workflow extraction idempotency key was used for a different request.",
          );
        }
        return extraction;
      }
      if (db.prepare("SELECT id FROM workflow_records WHERE id = ?").get(targetWorkflowId)) {
        throw new WorkflowExtractionStoreError(
          "target_conflict",
          `Workflow target already exists: ${targetWorkflowId}`,
        );
      }
      if (!db.prepare("SELECT id FROM filesystem_contexts WHERE id = ?").get(authoringContextId)) {
        throw new WorkflowExtractionStoreError(
          "extraction_unknown",
          `Authoring context ${authoringContextId} does not exist.`,
        );
      }
      const occupying = db
        .prepare(
          "SELECT id FROM workflow_extraction_jobs WHERE target_workflow_id = ? AND state IN ('reserved', 'submitted')",
        )
        .get(targetWorkflowId) as { id: string } | undefined;
      if (occupying) {
        throw new WorkflowExtractionStoreError(
          "target_conflict",
          `Workflow target is already reserved by extraction ${occupying.id}.`,
        );
      }
      const at = now();
      const id = newId("workflow-extraction");
      const launchIdempotencyKey = `workflow-extraction:${id}`;
      db.prepare(
        `INSERT INTO workflow_extraction_jobs (
           id, idempotency_key, request_digest, target_workflow_id,
           authoring_context_id, launch_idempotency_key, state, generation,
           source_plan_json, directives_json, requested_by_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'reserved', 0, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        idempotencyKey,
        requestDigest,
        targetWorkflowId,
        authoringContextId,
        launchIdempotencyKey,
        canonicalWorkflowJson(sourcePlan),
        canonicalWorkflowJson(directives),
        canonicalWorkflowJson(input.requestedBy),
        at,
        at,
      );
      return requireExtraction(id);
    });
  };

  const validateAuthoringLaunch = (
    extraction: WorkflowExtractionJob,
    launchOperationId: string,
    orchestrationCapabilityId: string,
  ): string => {
    let launch;
    try {
      launch = getSessionLaunch(db, launchOperationId);
    } catch {
      throw new WorkflowExtractionStoreError(
        "extraction_conflict",
        "Workflow extraction launch receipt is malformed.",
      );
    }
    const purpose = launch?.request.workflowExtraction;
    const readyLaunch =
      launch?.phase === "ready" &&
      Boolean(launch.sessionId) &&
      launch.sessionId === launch.reservedSessionId;
    const preProviderLaunch = launch?.phase === "starting_runtime" && !launch.sessionId;
    if (
      !launch ||
      launch.idempotencyKey !== extraction.launchIdempotencyKey ||
      (!readyLaunch && !preProviderLaunch) ||
      launch.cancelRequested ||
      launch.request.contextId !== extraction.authoringContextId ||
      purpose?.extractionId !== extraction.id ||
      purpose.targetWorkflowId !== extraction.targetWorkflowId ||
      purpose.reservationGeneration !== 0
    ) {
      throw new WorkflowExtractionStoreError(
        "extraction_forbidden",
        "Authoring session launch is not the ready daemon-owned receipt for this extraction.",
      );
    }
    const launchSessionId = launch.sessionId ?? launch.reservedSessionId;
    const session = db
      .prepare("SELECT id, host_id, context_id, status FROM sessions WHERE id = ?")
      .get(launchSessionId) as
      | { id: string; host_id: string; context_id: string; status: string }
      | undefined;
    const context = db
      .prepare("SELECT host_id FROM filesystem_contexts WHERE id = ?")
      .get(extraction.authoringContextId) as { host_id: string } | undefined;
    if (
      !session ||
      !context ||
      session.context_id !== extraction.authoringContextId ||
      session.host_id !== launch.hostId ||
      session.host_id !== context.host_id ||
      !["created", "queued", "starting", "running", "needs_attention"].includes(session.status)
    ) {
      throw new WorkflowExtractionStoreError(
        "extraction_forbidden",
        "Workflow extraction authoring session has the wrong context, host, or lifecycle state.",
      );
    }
    const capability = db
      .prepare(
        `SELECT id, session_id, host_id, operations_json, state, expires_at, revoked_at
         FROM agent_session_orchestration_capabilities WHERE id = ?`,
      )
      .get(orchestrationCapabilityId) as
      | {
          id: string;
          session_id: string;
          host_id: string;
          operations_json: string;
          state: string;
          expires_at: string;
          revoked_at: string | null;
        }
      | undefined;
    let operations: unknown;
    try {
      operations = capability
        ? parseCanonicalJson<unknown>(capability.operations_json, "capability operations")
        : undefined;
    } catch (error) {
      if (error instanceof WorkflowExtractionStoreError) throw error;
      operations = undefined;
    }
    const expectedOperations = [...WORKFLOW_EXTRACTION_AGENT_OPERATIONS];
    const expiresAt = capability ? Date.parse(capability.expires_at) : Number.NaN;
    const currentTime = Date.parse(now());
    if (
      !capability ||
      capability.session_id !== session.id ||
      capability.host_id !== session.host_id ||
      capability.state !== "active" ||
      capability.revoked_at !== null ||
      !Number.isFinite(expiresAt) ||
      !Number.isFinite(currentTime) ||
      expiresAt <= currentTime ||
      expiresAt - currentTime > 8 * 60 * 60 * 1_000 ||
      !Array.isArray(operations) ||
      operations.length !== expectedOperations.length ||
      expectedOperations.some((operation) => !operations.includes(operation))
    ) {
      throw new WorkflowExtractionStoreError(
        "extraction_forbidden",
        "Authoring session does not hold the active extraction-only capability.",
      );
    }
    return session.id;
  };

  const assertAuthoringAuthority = (
    extractionId: string,
    actor: WorkflowActor,
    options: { allowSubmitted?: boolean } = {},
  ): WorkflowExtractionJob => {
    assertActor(actor);
    const extraction = requireExtraction(extractionId);
    if (
      (extraction.state !== "reserved" &&
        !(options.allowSubmitted && extraction.state === "submitted")) ||
      actor.kind !== "agent" ||
      extraction.authoringSessionId !== actor.id ||
      !extraction.launchOperationId ||
      !extraction.orchestrationCapabilityId
    ) {
      throw new WorkflowExtractionStoreError(
        "extraction_forbidden",
        "Only the live bound extraction authoring session may use this authority.",
      );
    }
    const sessionId = validateAuthoringLaunch(
      extraction,
      extraction.launchOperationId,
      extraction.orchestrationCapabilityId,
    );
    if (sessionId !== actor.id) {
      throw new WorkflowExtractionStoreError(
        "extraction_forbidden",
        "Extraction authority does not belong to this authoring session.",
      );
    }
    return extraction;
  };

  const bindAuthoringSession = (input: BindWorkflowExtractionSessionInput): WorkflowExtractionJob =>
    transact(() => {
      const extraction = requireExtraction(input.extractionId);
      const launchOperationId = boundedText(input.launchOperationId, "launchOperationId", 200);
      const orchestrationCapabilityId = boundedText(
        input.orchestrationCapabilityId,
        "orchestrationCapabilityId",
        200,
      );
      if (
        extraction.launchOperationId === launchOperationId &&
        extraction.orchestrationCapabilityId === orchestrationCapabilityId &&
        extraction.authoringSessionId
      ) {
        return extraction;
      }
      if (extraction.state !== "reserved" || extraction.authoringSessionId) {
        throw new WorkflowExtractionStoreError(
          "extraction_conflict",
          `Workflow extraction ${extraction.id} cannot bind another authoring session.`,
        );
      }
      requireGeneration(extraction, input.expectedGeneration);
      const sessionId = validateAuthoringLaunch(
        extraction,
        launchOperationId,
        orchestrationCapabilityId,
      );
      const occupying = db
        .prepare(
          "SELECT id FROM workflow_extraction_jobs WHERE authoring_session_id = ? AND id != ?",
        )
        .get(sessionId, extraction.id) as { id: string } | undefined;
      if (occupying) {
        throw new WorkflowExtractionStoreError(
          "extraction_conflict",
          `Authoring session is already bound to workflow extraction ${occupying.id}.`,
        );
      }
      const at = now();
      db.prepare(
        `UPDATE workflow_extraction_jobs
         SET authoring_session_id = ?, launch_operation_id = ?, orchestration_capability_id = ?,
             generation = generation + 1, updated_at = ?
         WHERE id = ? AND state = 'reserved' AND generation = ?`,
      ).run(
        sessionId,
        launchOperationId,
        orchestrationCapabilityId,
        at,
        extraction.id,
        extraction.generation,
      );
      return requireExtraction(extraction.id);
    });

  const attachSourceSnapshot = (
    input: AttachWorkflowExtractionSnapshotInput,
  ): WorkflowExtractionJob =>
    transact(() => {
      assertActor(input.actor);
      const extraction = requireExtraction(input.extractionId);
      const snapshotId = boundedText(input.snapshotId, "snapshotId", 200);
      const snapshotDigest = boundedText(input.snapshotDigest, "snapshotDigest", 200);
      if (input.actor.kind !== "agent" || extraction.authoringSessionId !== input.actor.id) {
        throw new WorkflowExtractionStoreError(
          "extraction_forbidden",
          "Only the bound authoring session may attach extraction source context.",
        );
      }
      if (extraction.state !== "reserved") {
        throw new WorkflowExtractionStoreError(
          "extraction_forbidden",
          "Only the bound authoring session may attach extraction source context.",
        );
      }
      assertAuthoringAuthority(extraction.id, input.actor);
      if (
        extraction.sourceSnapshotId === snapshotId &&
        extraction.sourceSnapshotDigest === snapshotDigest
      ) {
        return extraction;
      }
      requireGeneration(extraction, input.expectedGeneration);
      const snapshot = db
        .prepare(
          `SELECT id, digest, sources_json, facts_json, summary, created_by_json, provenance_state
           FROM workflow_improvement_source_snapshots WHERE id = ?`,
        )
        .get(snapshotId) as
        | {
            id: string;
            digest: string;
            sources_json: string;
            facts_json: string;
            summary: string;
            created_by_json: string;
            provenance_state: string;
          }
        | undefined;
      if (
        !snapshot ||
        snapshot.digest !== snapshotDigest ||
        snapshot.provenance_state !== "resolved"
      ) {
        throw new WorkflowExtractionStoreError(
          snapshot ? "extraction_conflict" : "source_unknown",
          `Source snapshot ${snapshotId} is unavailable or does not match its resolved digest.`,
        );
      }
      let sources: WorkflowImprovementSourceSnapshot["sources"];
      let facts: WorkflowImprovementSourceSnapshot["facts"];
      let createdBy: WorkflowActor;
      try {
        sources = parseCanonicalJson(snapshot.sources_json, "snapshot sources");
        facts = parseCanonicalJson(snapshot.facts_json, "snapshot facts");
        createdBy = parseCanonicalJson(snapshot.created_by_json, "snapshot creator");
      } catch (error) {
        if (error instanceof WorkflowExtractionStoreError) throw error;
        throw new WorkflowExtractionStoreError(
          "extraction_conflict",
          `Source snapshot ${snapshotId} contains malformed canonical evidence.`,
        );
      }
      if (
        !Array.isArray(sources) ||
        !Array.isArray(facts) ||
        typeof snapshot.summary !== "string" ||
        digest({ sources, facts, summary: snapshot.summary, createdBy }) !== snapshot.digest
      ) {
        throw new WorkflowExtractionStoreError(
          "extraction_conflict",
          `Source snapshot ${snapshotId} content does not match its digest.`,
        );
      }
      const expectedRoots = new Set(extraction.sourcePlan.included.map(selectionKey));
      const actualRoots = new Set(sources.map(sourceReferenceKey));
      if (
        expectedRoots.size !== actualRoots.size ||
        [...expectedRoots].some((key) => !actualRoots.has(key)) ||
        [...actualRoots].some((key) => !expectedRoots.has(key))
      ) {
        throw new WorkflowExtractionStoreError(
          "extraction_conflict",
          `Source snapshot ${snapshotId} does not match the extraction's included roots.`,
        );
      }
      if (canonicalWorkflowJson(createdBy) !== canonicalWorkflowJson(input.actor)) {
        throw new WorkflowExtractionStoreError(
          "extraction_forbidden",
          `Source snapshot ${snapshotId} was not resolved by this authoring session.`,
        );
      }
      const at = now();
      db.prepare(
        `UPDATE workflow_extraction_jobs
         SET source_snapshot_id = ?, source_snapshot_digest = ?,
             generation = generation + 1, updated_at = ?
         WHERE id = ? AND state = 'reserved' AND generation = ?`,
      ).run(snapshotId, snapshotDigest, at, extraction.id, extraction.generation);
      return requireExtraction(extraction.id);
    });

  const submissionResult = (
    extraction: WorkflowExtractionJob,
    replayed: boolean,
  ): SubmitWorkflowExtractionDraftResponse => {
    const workflowRow = db
      .prepare("SELECT * FROM workflow_records WHERE id = ?")
      .get(extraction.targetWorkflowId) as Record<string, unknown> | undefined;
    const draftRow = db
      .prepare("SELECT * FROM workflow_drafts WHERE workflow_id = ?")
      .get(extraction.targetWorkflowId) as Record<string, unknown> | undefined;
    const provenance = getProvenance(extraction.targetWorkflowId);
    if (!workflowRow || !draftRow || !provenance) {
      throw new WorkflowExtractionStoreError(
        "extraction_conflict",
        `Submitted workflow extraction ${extraction.id} is incomplete.`,
      );
    }
    const evaluationCases = provenance.evaluationCases.map(({ id, revision }) => {
      const row = db
        .prepare("SELECT * FROM workflow_evaluation_cases WHERE id = ? AND revision = ?")
        .get(id, revision) as Record<string, unknown> | undefined;
      if (!row) {
        throw new WorkflowExtractionStoreError(
          "extraction_conflict",
          `Workflow extraction evaluation case ${id}@${revision} is missing.`,
        );
      }
      return evaluationCaseFromRow(row);
    });
    return {
      extraction,
      workflow: workflowFromRow(workflowRow),
      draft: draftFromRow(draftRow),
      provenance,
      evaluationCases,
      replayed,
    };
  };

  const submit = (input: SubmitWorkflowExtractionInput): SubmitWorkflowExtractionDraftResponse => {
    assertActor(input.actor);
    const submissionIdempotencyKey = boundedText(input.idempotencyKey, "idempotencyKey", 200);
    const rationale = boundedText(input.rationale, "rationale", 20_000);
    const executableResult = workflowExecutableDocumentSchema.safeParse(input.executable);
    if (
      !executableResult.success ||
      !WORKFLOW_DOCUMENT_SCHEMA_VERSIONS.includes(input.executable.documentSchemaVersion)
    ) {
      throw new WorkflowExtractionStoreError(
        "extraction_invalid",
        "Extracted workflow executable is invalid or unsupported.",
      );
    }
    const executable = executableResult.data;
    const layoutResult = workflowLayoutSchema.safeParse(input.layout ?? emptyWorkflowLayout());
    if (!layoutResult.success) {
      throw new WorkflowExtractionStoreError(
        "extraction_invalid",
        "Extracted workflow layout is invalid.",
      );
    }
    const layout = layoutResult.data;
    if (
      !Array.isArray(input.evaluationCases) ||
      input.evaluationCases.length < 1 ||
      input.evaluationCases.length > 50
    ) {
      throw new WorkflowExtractionStoreError(
        "extraction_invalid",
        "An extracted workflow needs at least one evaluation case.",
      );
    }
    const caseIds = input.evaluationCases.map((item) => boundedText(item.id, "case.id", 200));
    if (new Set(caseIds).size !== caseIds.length) {
      throw new WorkflowExtractionStoreError(
        "extraction_invalid",
        "Workflow extraction evaluation case ids must be unique.",
      );
    }
    const evaluationCases = input.evaluationCases.map((item) => {
      const expectation = workflowEvaluationExpectationSchema.safeParse(item.expected);
      if (item.revision !== 1 || !expectation.success) {
        throw new WorkflowExtractionStoreError(
          "extraction_invalid",
          "Workflow extraction evaluation cases must start at revision 1 and use the registered assertion evaluator.",
        );
      }
      return {
        ...item,
        id: boundedText(item.id, "case.id", 200),
        title: boundedText(item.title, "case.title", 500),
        expected: expectation.data,
      };
    });
    const submissionDigest = digest({
      extractionId: input.extractionId,
      expectedGeneration: input.expectedGeneration,
      executable,
      layout,
      rationale,
      evaluationCases,
      actor: input.actor,
    });

    return transact(() => {
      const extraction = requireExtraction(input.extractionId);
      if (extraction.state === "submitted") {
        if (
          extraction.submissionIdempotencyKey === submissionIdempotencyKey &&
          extraction.submissionDigest === submissionDigest &&
          input.actor.kind === "agent" &&
          extraction.authoringSessionId === input.actor.id
        ) {
          return submissionResult(extraction, true);
        }
        throw new WorkflowExtractionStoreError(
          "extraction_conflict",
          `Workflow extraction ${extraction.id} was already submitted with different bytes.`,
        );
      }
      if (
        extraction.state !== "reserved" ||
        input.actor.kind !== "agent" ||
        extraction.authoringSessionId !== input.actor.id
      ) {
        throw new WorkflowExtractionStoreError(
          "extraction_forbidden",
          "Only the bound authoring session may submit this workflow extraction.",
        );
      }
      requireGeneration(extraction, input.expectedGeneration);
      assertAuthoringAuthority(extraction.id, input.actor);
      if (!extraction.sourceSnapshotId || !extraction.sourceSnapshotDigest) {
        throw new WorkflowExtractionStoreError(
          "extraction_conflict",
          "Workflow extraction source context has not been resolved.",
        );
      }
      if (
        db.prepare("SELECT id FROM workflow_records WHERE id = ?").get(extraction.targetWorkflowId)
      ) {
        throw new WorkflowExtractionStoreError(
          "target_conflict",
          `Workflow target already exists: ${extraction.targetWorkflowId}`,
        );
      }
      for (const evaluationCase of evaluationCases) {
        if (
          db.prepare("SELECT id FROM workflow_evaluation_cases WHERE id = ?").get(evaluationCase.id)
        ) {
          throw new WorkflowExtractionStoreError(
            "extraction_conflict",
            `Workflow evaluation case already exists: ${evaluationCase.id}`,
          );
        }
      }
      const at = now();
      const executableDigest = workflowExecutableDigest(executable);
      db.prepare(
        `INSERT INTO workflow_records
         (id, title, description, active_version, created_by_json, created_at, updated_at)
         VALUES (?, ?, ?, NULL, ?, ?, ?)`,
      ).run(
        extraction.targetWorkflowId,
        executable.title,
        executable.description ?? null,
        canonicalWorkflowJson(input.actor),
        at,
        at,
      );
      db.prepare(
        `INSERT INTO workflow_drafts
         (workflow_id, schema_version, revision, layout_revision, executable_json, layout_json,
          created_at, updated_at)
         VALUES (?, ?, 0, 0, ?, ?, ?, ?)`,
      ).run(
        extraction.targetWorkflowId,
        executable.documentSchemaVersion,
        canonicalWorkflowJson(executable),
        canonicalWorkflowJson(layout),
        at,
        at,
      );
      for (const evaluationCase of evaluationCases) {
        db.prepare(
          `INSERT INTO workflow_evaluation_cases
           (id, workflow_id, revision, title, inputs_json, expected_json,
            source_snapshot_ids_json, created_by_json, created_at, provenance_state)
           VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 'validated')`,
        ).run(
          evaluationCase.id,
          extraction.targetWorkflowId,
          evaluationCase.title,
          canonicalWorkflowJson(evaluationCase.inputs),
          canonicalWorkflowJson(evaluationCase.expected),
          canonicalWorkflowJson([extraction.sourceSnapshotId]),
          canonicalWorkflowJson(input.actor),
          at,
        );
      }
      const caseRefs = evaluationCases.map(({ id, revision }) => ({ id, revision }));
      db.prepare(
        `INSERT INTO workflow_extraction_provenance (
           extraction_id, workflow_id, source_snapshot_id, source_snapshot_digest,
           source_plan_json, directives_json, initial_executable_json,
           initial_executable_digest, evaluation_cases_json, rationale,
           created_by_json, created_at, provenance_state
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'computed')`,
      ).run(
        extraction.id,
        extraction.targetWorkflowId,
        extraction.sourceSnapshotId,
        extraction.sourceSnapshotDigest,
        canonicalWorkflowJson(extraction.sourcePlan),
        canonicalWorkflowJson(extraction.directives),
        canonicalWorkflowJson(executable),
        executableDigest,
        canonicalWorkflowJson(caseRefs),
        rationale,
        canonicalWorkflowJson(input.actor),
        at,
      );
      db.prepare(
        `UPDATE workflow_extraction_jobs
         SET state = 'submitted', generation = generation + 1,
             submission_idempotency_key = ?, submission_digest = ?,
             initial_executable_digest = ?, updated_at = ?, completed_at = ?
         WHERE id = ? AND state = 'reserved' AND generation = ?`,
      ).run(
        submissionIdempotencyKey,
        submissionDigest,
        executableDigest,
        at,
        at,
        extraction.id,
        extraction.generation,
      );
      return submissionResult(requireExtraction(extraction.id), false);
    });
  };

  return {
    list,
    reserve,
    bindAuthoringSession,
    assertAuthoringAuthority,
    attachSourceSnapshot,
    submit,
    get,
    getByAuthoringSession,
    getProvenance,
  };
}

export type WorkflowExtractionStore = ReturnType<typeof createWorkflowExtractionStore>;
