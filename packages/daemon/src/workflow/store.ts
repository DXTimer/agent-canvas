/**
 * The daemon-owned transaction boundary for the durable workflow overseer.
 *
 * The immutable per-run signal journal is the source of truth. Everything else
 * — the run, its step projections, evidence, decisions — is a projection the
 * daemon rebuilds by folding that journal through the pure reducer, and the
 * effect outbox is the executable work owed to the outside world.
 *
 * Every mutation is one `BEGIN IMMEDIATE` transaction: appending a signal,
 * reducing it, rewriting every projection, and enqueueing the effects it owes
 * either all happen or none do. A process replacement therefore loses in-flight
 * work, never durable procedure state, and no agent session has to remember what
 * happened.
 *
 * Out of scope for this layer on purpose: HTTP routes, timers, and actually
 * executing effects. This module hands out leases; it never runs anything.
 */
import {
  compileWorkflowHandlers,
  prepareWorkflowHandlerPublication,
  type PublishWorkflowHandlerRequest,
  type PublishWorkflowHandlerResponse,
  type WorkflowDraftMutation,
  type WorkflowHandlerSourceReference,
  type WorkflowLocalHandlerDefinition,
  validateWorkflowControlReferences,
  type WorkflowControlValidationCatalog,
  canonicalWorkflowJson,
  applyWorkflowDraftMutationBatch,
  validateWorkflowDraft,
  workflowExecutableDigest,
  WORKFLOW_AUTHORED_DOCUMENT_SCHEMA_VERSIONS,
  WorkflowDraftMutationError,
  PR_READINESS_PROCEDURE,
  reduceProcedureRun,
  startProcedureRun,
  WORKFLOW_EFFECT_STATUSES,
  type WorkflowEffectRecord,
  type WorkflowEffectStatus,
  type WorkflowJournaledSignal,
  type WorkflowReplayAudit,
  type DecisionOption,
  type DecisionRequest,
  type Evidence,
  type EvidenceKind,
  type ProcedureDefinition,
  type ProcedureRun,
  type ProcedureRunStatus,
  type StepAttempt,
  type StepRun,
  type StepRunStatus,
  type WorkflowEffect,
  type WorkflowReduction,
  type WorkflowSignal,
  type WorkflowStepKind,
  type WorkflowSubject,
  type ActivateWorkflowDraftInput,
  type CreateWorkflowDraftInput,
  type MutateWorkflowDraftInput,
  type MutateWorkflowDraftResult,
  type RollbackWorkflowInput,
  type UndoWorkflowDraftInput,
  type WorkflowActor,
  type WorkflowAuthoredDraft,
  type WorkflowAuthoredExecutableDocument,
  type WorkflowDraftChange,
  type WorkflowDraftMutationBatchResult,
  type WorkflowDraftMutationRecord,
  type WorkflowExecutableDocument,
  type WorkflowLayout,
  type WorkflowRecord,
  type WorkflowValidationIssue,
  type WorkflowVersion,
  type WorkflowVersionSelection,
  type Workstream,
  type WorkstreamStatus,
  isTerminalProcedureRunStatus,
  workflowSignalKey,
} from "@agent-canvas/shared";
import { workflowAuthoredExecutableDocumentSchema } from "@agent-canvas/shared/schemas/workflow-authoring";
import { now as systemNow, stableId } from "../system/ids";
import { createWorkflowHandlerAuthoringStore } from "./handler-authoring-store";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type WorkflowDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
};

export type WorkflowStoreErrorCode =
  | "definition_conflict"
  | "definition_unknown"
  | "draft_conflict"
  | "draft_exists"
  | "draft_unknown"
  | "draft_validation"
  | "mutation_invalid"
  | "run_unknown"
  | "run_exists"
  | "active_run_conflict"
  | "version_unknown";

export type WorkflowStoreErrorDetails = {
  currentRevision?: number;
  currentLayoutRevision?: number;
  issues?: readonly WorkflowValidationIssue[];
};

export class WorkflowStoreError extends Error {
  readonly code: WorkflowStoreErrorCode;
  readonly details?: WorkflowStoreErrorDetails;

  constructor(code: WorkflowStoreErrorCode, message: string, details?: WorkflowStoreErrorDetails) {
    super(message);
    this.name = "WorkflowStoreError";
    this.code = code;
    this.details = details;
  }
}

export type ProcedureDefinitionRecord = {
  procedureId: string;
  version: number;
  digest: string;
  title: string;
  description?: string;
  definition: ProcedureDefinition;
  createdAt: string;
};

export type ActivateWorkflowDraftResult = {
  workflow: WorkflowRecord;
  version: WorkflowVersion;
};

export type WorkflowRollbackResult = {
  workflow: WorkflowRecord;
  version: WorkflowVersion;
};

// The journal entry, outbox row, and replay audit are the shapes this store
// serves over the daemon's workflow API, so they are declared once in shared and
// aliased here. One shape on both sides of the boundary; no parallel drift.
export type JournaledSignal = WorkflowJournaledSignal;
export const OUTBOX_EFFECT_STATUSES = WORKFLOW_EFFECT_STATUSES;
export type OutboxEffectStatus = WorkflowEffectStatus;
export type OutboxEffectRecord = WorkflowEffectRecord;

export type StartProcedureInput = {
  runId: string;
  /** Used only when no active workstream already governs the subject. */
  workstreamId: string;
  workstreamTitle: string;
  subject: WorkflowSubject;
  headSha: string;
  startedAt?: string;
};

export type StartProcedureResult = {
  workstream: Workstream;
  run: ProcedureRun;
  effects: OutboxEffectRecord[];
};

export type DeliverSignalResult = {
  run: ProcedureRun;
  applied: boolean;
  ignoredReason?: WorkflowReduction["ignoredReason"];
  /** Journal sequence assigned to the signal; absent when it was not applied. */
  sequence?: number;
  /** Effects newly enqueued by this delivery. Already-owed effects are not repeated. */
  effects: OutboxEffectRecord[];
};

export type ClaimEffectsInput = {
  owner: string;
  limit?: number;
  leaseMs?: number;
  runId?: string;
};

export type EffectCompletionOutcome =
  | { outcome: "completed"; effect: OutboxEffectRecord }
  /** The effect was already completed. Repeating the bookkeeping is a no-op. */
  | { outcome: "already_completed"; effect: OutboxEffectRecord }
  /** Leased by someone else, or this caller's lease had already expired. */
  | { outcome: "lease_lost"; effect: OutboxEffectRecord }
  /** No lease to report against: the effect is pending, or terminally failed. */
  | { outcome: "not_leased"; effect: OutboxEffectRecord }
  | { outcome: "unknown" };

export type EffectReleaseOutcome =
  | { outcome: "retry_scheduled"; effect: OutboxEffectRecord }
  | { outcome: "exhausted"; effect: OutboxEffectRecord }
  | { outcome: "already_completed"; effect: OutboxEffectRecord }
  | { outcome: "lease_lost"; effect: OutboxEffectRecord }
  | { outcome: "not_leased"; effect: OutboxEffectRecord }
  | { outcome: "unknown" };

/**
 * `matches` covers the stored projection AND the effects the outbox holds.
 * Outbox divergence counts: a run whose journal owes work the outbox does not
 * hold is not equivalent to the run that produced it, even when the divergence
 * is expected — a portable restore imports history without the effects it once
 * owed, and that is exactly the kind of gap this audit exists to make visible
 * rather than to paper over.
 */
export type ReplayAudit = WorkflowReplayAudit;

/**
 * The stable logical identity of an effect. Two reductions that owe the same
 * logical work — a replay, or a duplicate delivery that slipped past the
 * in-memory ledger — produce the same id, so the outbox collapses them.
 */
export function workflowEffectId(effect: WorkflowEffect): string {
  return stableId(canonicalWorkflowJson(effect));
}

function effectStepId(effect: WorkflowEffect): string | undefined {
  return "stepId" in effect ? effect.stepId : undefined;
}

function text(value: unknown): string {
  return String(value);
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A run occupies the active (subject, procedure) slot until it reaches a terminal status. */
function runActiveFlag(status: ProcedureRunStatus): number {
  return isTerminalProcedureRunStatus(status) ? 0 : 1;
}

/** Assign only the keys that are present, so hydrated records match reducer output. */
function assignDefined<T extends object>(target: T, values: Record<string, unknown>): T {
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) (target as Record<string, unknown>)[key] = value;
  }
  return target;
}

function definitionFromRow(row: Record<string, unknown>): ProcedureDefinitionRecord {
  const record: ProcedureDefinitionRecord = {
    procedureId: text(row.procedure_id),
    version: Number(row.version),
    digest: text(row.digest),
    title: text(row.title),
    definition: JSON.parse(text(row.definition_json)) as ProcedureDefinition,
    createdAt: text(row.created_at),
  };
  return assignDefined(record, { description: optionalText(row.description) });
}

function workflowRecordFromRow(row: Record<string, unknown>): WorkflowRecord {
  const record: WorkflowRecord = {
    id: text(row.id),
    title: text(row.title),
    createdBy: JSON.parse(text(row.created_by_json)) as WorkflowActor,
    createdAt: text(row.created_at),
    updatedAt: text(row.updated_at),
  };
  return assignDefined(record, {
    description: optionalText(row.description),
    activeVersion:
      row.active_version === null || row.active_version === undefined
        ? undefined
        : Number(row.active_version),
  });
}

function workflowDraftFromRow(row: Record<string, unknown>): WorkflowAuthoredDraft {
  return {
    workflowId: text(row.workflow_id),
    revision: Number(row.revision),
    layoutRevision: Number(row.layout_revision),
    executable: JSON.parse(text(row.executable_json)) as WorkflowAuthoredExecutableDocument,
    layout: JSON.parse(text(row.layout_json)) as WorkflowLayout,
    createdAt: text(row.created_at),
    updatedAt: text(row.updated_at),
  };
}

function workflowVersionFromRow(row: Record<string, unknown>): WorkflowVersion {
  const executableSnapshot = text(row.executable_json);
  return {
    workflowId: text(row.workflow_id),
    version: Number(row.version),
    digest: text(row.digest),
    sourceDraftRevision: Number(row.source_draft_revision),
    executable: JSON.parse(executableSnapshot) as WorkflowExecutableDocument,
    executableSnapshot,
    activatedBy: JSON.parse(text(row.activated_by_json)) as WorkflowActor,
    activatedAt: text(row.activated_at),
  };
}

function workflowVersionSelectionFromRow(row: Record<string, unknown>): WorkflowVersionSelection {
  return {
    workflowId: text(row.workflow_id),
    sequence: Number(row.sequence),
    version: Number(row.version),
    reason: text(row.reason) as WorkflowVersionSelection["reason"],
    actor: JSON.parse(text(row.actor_json)) as WorkflowActor,
    selectedAt: text(row.selected_at),
  };
}

function workflowDraftMutationFromRow(row: Record<string, unknown>): WorkflowDraftMutationRecord {
  return {
    workflowId: text(row.workflow_id),
    sequence: Number(row.sequence),
    resultRevision: Number(row.result_revision),
    baseRevision: Number(row.base_revision),
    resultLayoutRevision: Number(row.result_layout_revision),
    baseLayoutRevision: Number(row.base_layout_revision),
    idempotencyKey: text(row.idempotency_key),
    actor: JSON.parse(text(row.actor_json)) as WorkflowActor,
    changes: JSON.parse(text(row.mutations_json)) as WorkflowDraftChange[],
    createdAt: text(row.created_at),
  };
}

function workstreamFromRow(row: Record<string, unknown>, procedureRunIds: string[]): Workstream {
  const record: Workstream = {
    id: text(row.id),
    title: text(row.title),
    subject: { kind: "pull_request", pullRequestId: text(row.subject_id) },
    status: text(row.status) as WorkstreamStatus,
    procedureRunIds,
    createdAt: text(row.created_at),
    updatedAt: text(row.updated_at),
  };
  return assignDefined(record, { closedAt: optionalText(row.closed_at) });
}

function stepFromRow(row: Record<string, unknown>): StepRun {
  const step: StepRun = {
    stepId: text(row.step_id),
    kind: text(row.kind) as WorkflowStepKind,
    status: text(row.status) as StepRunStatus,
    attempts: JSON.parse(text(row.attempts_json)) as StepAttempt[],
    updatedAt: text(row.updated_at),
  };
  return assignDefined(step, {
    eligibleAt: optionalText(row.eligible_at),
    timerId: optionalText(row.timer_id),
    decisionRequestId: optionalText(row.decision_request_id),
  });
}

function evidenceFromRow(row: Record<string, unknown>): Evidence {
  const scopeHeadSha = optionalText(row.scope_head_sha);
  const detail = optionalText(row.detail_json);
  const item: Evidence = {
    id: text(row.id),
    kind: text(row.kind) as EvidenceKind,
    scope:
      text(row.scope_kind) === "head_sha" && scopeHeadSha
        ? { kind: "head_sha", headSha: scopeHeadSha }
        : { kind: "run" },
    state: text(row.state) as Evidence["state"],
    observedAt: text(row.observed_at),
  };
  return assignDefined(item, {
    producedByStepId: optionalText(row.produced_by_step_id),
    producedBySignalKey: optionalText(row.produced_by_signal_key),
    invalidatedAt: optionalText(row.invalidated_at),
    invalidationReason: optionalText(row.invalidation_reason),
    detail: detail ? (JSON.parse(detail) as Record<string, unknown>) : undefined,
  });
}

function decisionFromRow(row: Record<string, unknown>): DecisionRequest {
  const decision: DecisionRequest = {
    id: text(row.id),
    stepId: text(row.step_id),
    question: text(row.question),
    options: JSON.parse(text(row.options_json)) as DecisionOption[],
    status: text(row.status) as DecisionRequest["status"],
    headSha: text(row.head_sha),
    requestedAt: text(row.requested_at),
  };
  return assignDefined(decision, {
    resolvedAt: optionalText(row.resolved_at),
    selectedOptionId: optionalText(row.selected_option_id),
    decidedBy: optionalText(row.decided_by),
    note: optionalText(row.note),
  });
}

function outboxFromRow(row: Record<string, unknown>): OutboxEffectRecord {
  const record: OutboxEffectRecord = {
    id: text(row.id),
    runId: text(row.run_id),
    effect: JSON.parse(text(row.effect_json)) as WorkflowEffect,
    status: text(row.status) as OutboxEffectStatus,
    attempts: Number(row.attempts),
    availableAt: text(row.available_at),
    enqueuedAt: text(row.enqueued_at),
    updatedAt: text(row.updated_at),
  };
  return assignDefined(record, {
    stepId: optionalText(row.step_id),
    leaseOwner: optionalText(row.lease_owner),
    leaseExpiresAt: optionalText(row.lease_expires_at),
    lastError: optionalText(row.last_error),
    completedAt: optionalText(row.completed_at),
  });
}

function signalFromRow(row: Record<string, unknown>): JournaledSignal {
  return {
    runId: text(row.run_id),
    sequence: Number(row.sequence),
    signalKey: text(row.signal_key),
    signal: JSON.parse(text(row.signal_json)) as WorkflowSignal,
    recordedAt: text(row.recorded_at),
  };
}

const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_CLAIM_LIMIT = 25;
const DEFAULT_MAX_EFFECT_ATTEMPTS = 5;

export function createWorkflowStore({
  db,
  now = systemNow,
  maxEffectAttempts = DEFAULT_MAX_EFFECT_ATTEMPTS,
  controlRuntimeSupported = false,
  branchJoinRuntimeSupported = false,
  readControlCatalog = () => ({ eventContracts: [], integrations: [] }),
}: {
  db: WorkflowDatabase;
  now?: () => string;
  maxEffectAttempts?: number;
  /** Enabled only by daemon composition that mounts the complete v3 runtime. */
  controlRuntimeSupported?: boolean;
  branchJoinRuntimeSupported?: boolean;
  readControlCatalog?: () => Omit<WorkflowControlValidationCatalog, "versions">;
}) {
  // One procedure exists today, so the reducer is resolved directly. A second
  // procedure turns this into a registry keyed by procedure id.
  const reduce = reduceProcedureRun;
  const start = startProcedureRun;
  const handlerAuthoring = createWorkflowHandlerAuthoringStore(db);

  const transact = <T>(work: () => T): T => {
    // A caller may wrap a workflow mutation and its own receipt in one transaction.
    db.exec("SAVEPOINT workflow_store_tx");
    try {
      const result = work();
      db.exec("RELEASE SAVEPOINT workflow_store_tx");
      return result;
    } catch (error) {
      db.exec("ROLLBACK TO SAVEPOINT workflow_store_tx");
      db.exec("RELEASE SAVEPOINT workflow_store_tx");
      throw error;
    }
  };

  const readDefinition = (
    procedureId: string,
    version: number,
  ): ProcedureDefinitionRecord | undefined => {
    const row = db
      .prepare(
        `SELECT procedure_id, version, digest, title, description, definition_json, created_at
         FROM workflow_procedure_definitions WHERE procedure_id = ? AND version = ?`,
      )
      .get(procedureId, version) as Record<string, unknown> | undefined;
    return row ? definitionFromRow(row) : undefined;
  };

  /** Every published definition, newest version of each procedure last. */
  const listProcedureDefinitions = (procedureId?: string): ProcedureDefinitionRecord[] => {
    const where = procedureId ? "WHERE procedure_id = ?" : "";
    const params = procedureId ? [procedureId] : [];
    return (
      db
        .prepare(
          `SELECT procedure_id, version, digest, title, description, definition_json, created_at
           FROM workflow_procedure_definitions ${where} ORDER BY procedure_id, version`,
        )
        .all(...params) as Array<Record<string, unknown>>
    ).map(definitionFromRow);
  };

  const requireDefinition = (procedureId: string, version: number, digest: string) => {
    const stored = readDefinition(procedureId, version);
    if (!stored) {
      throw new WorkflowStoreError(
        "definition_unknown",
        `Procedure definition ${procedureId}@${version} is not registered.`,
      );
    }
    if (stored.digest !== digest) {
      throw new WorkflowStoreError(
        "definition_conflict",
        `Procedure definition ${procedureId}@${version} is registered with digest ${stored.digest}, not ${digest}.`,
      );
    }
    return stored;
  };

  /**
   * Publish an immutable definition. Re-registering identical bytes is a no-op;
   * re-registering the same (id, version) with a different digest is a conflict,
   * because runs already reference that exact graph.
   */
  const registerProcedureDefinition = (
    definition: ProcedureDefinition,
    at = now(),
  ): ProcedureDefinitionRecord => {
    const existing = readDefinition(definition.id, definition.version);
    if (existing) {
      if (existing.digest !== definition.digest) {
        throw new WorkflowStoreError(
          "definition_conflict",
          `Procedure definition ${definition.id}@${definition.version} already exists with digest ${existing.digest}; publish a new version instead of editing ${definition.digest}.`,
        );
      }
      return existing;
    }
    db.prepare(
      `INSERT INTO workflow_procedure_definitions
       (procedure_id, version, digest, title, description, definition_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      definition.id,
      definition.version,
      definition.digest,
      definition.title,
      definition.description ?? null,
      canonicalWorkflowJson(definition),
      at,
    );
    return {
      procedureId: definition.id,
      version: definition.version,
      digest: definition.digest,
      title: definition.title,
      ...(definition.description === undefined ? {} : { description: definition.description }),
      definition,
      createdAt: at,
    };
  };

  const readWorkflowRecord = (workflowId: string): WorkflowRecord | undefined => {
    const row = db.prepare("SELECT * FROM workflow_records WHERE id = ?").get(workflowId) as
      | Record<string, unknown>
      | undefined;
    return row ? workflowRecordFromRow(row) : undefined;
  };

  const listWorkflowRecords = (includePrivate = false): WorkflowRecord[] =>
    (
      db
        .prepare(
          includePrivate
            ? "SELECT * FROM workflow_records ORDER BY updated_at DESC, id"
            : "SELECT * FROM workflow_records WHERE id NOT IN (SELECT workflow_id FROM workflow_private_handlers) ORDER BY updated_at DESC, id",
        )
        .all() as Array<Record<string, unknown>>
    ).map(workflowRecordFromRow);

  const readWorkflowDraft = (workflowId: string): WorkflowAuthoredDraft | undefined => {
    const row = db
      .prepare("SELECT * FROM workflow_drafts WHERE workflow_id = ?")
      .get(workflowId) as Record<string, unknown> | undefined;
    return row ? workflowDraftFromRow(row) : undefined;
  };

  const readWorkflowVersion = (
    workflowId: string,
    version: number,
  ): WorkflowVersion | undefined => {
    const row = db
      .prepare("SELECT * FROM workflow_versions WHERE workflow_id = ? AND version = ?")
      .get(workflowId, version) as Record<string, unknown> | undefined;
    return row ? workflowVersionFromRow(row) : undefined;
  };

  const listWorkflowVersions = (workflowId: string): WorkflowVersion[] =>
    (
      db
        .prepare("SELECT * FROM workflow_versions WHERE workflow_id = ? ORDER BY version")
        .all(workflowId) as Array<Record<string, unknown>>
    ).map(workflowVersionFromRow);

  const compileWorkflowDraft = (
    workflowId: string,
    executable: WorkflowAuthoredExecutableDocument,
  ) =>
    compileWorkflowHandlers({
      workflowId,
      executable,
      catalog: {
        versions: listWorkflowRecords(true).flatMap((record) => listWorkflowVersions(record.id)),
        ...readControlCatalog(),
      },
      library: handlerAuthoring.listLibrary(),
    });

  const listWorkflowVersionSelections = (workflowId: string): WorkflowVersionSelection[] =>
    (
      db
        .prepare(
          "SELECT * FROM workflow_version_selections WHERE workflow_id = ? ORDER BY sequence",
        )
        .all(workflowId) as Array<Record<string, unknown>>
    ).map(workflowVersionSelectionFromRow);

  const listWorkflowDraftMutations = (workflowId: string): WorkflowDraftMutationRecord[] =>
    (
      db
        .prepare("SELECT * FROM workflow_draft_mutations WHERE workflow_id = ? ORDER BY sequence")
        .all(workflowId) as Array<Record<string, unknown>>
    ).map(workflowDraftMutationFromRow);

  const requireDraftRevision = (
    workflowId: string,
    expectedRevision: number,
    expectedLayoutRevision: number,
  ) => {
    const draft = readWorkflowDraft(workflowId);
    if (!draft) {
      throw new WorkflowStoreError("draft_unknown", `Unknown workflow draft: ${workflowId}`);
    }
    if (draft.revision !== expectedRevision || draft.layoutRevision !== expectedLayoutRevision) {
      throw new WorkflowStoreError(
        "draft_conflict",
        `Workflow draft revision conflict: expected executable/layout ${expectedRevision}/${expectedLayoutRevision}, current ${draft.revision}/${draft.layoutRevision}.`,
        {
          currentRevision: draft.revision,
          currentLayoutRevision: draft.layoutRevision,
        },
      );
    }
    return draft;
  };

  const createWorkflowDraft = (input: CreateWorkflowDraftInput, at = now()) => {
    assertWorkflowId(input.workflowId);
    assertWorkflowActor(input.actor);
    if (
      !WORKFLOW_AUTHORED_DOCUMENT_SCHEMA_VERSIONS.includes(input.executable.documentSchemaVersion)
    ) {
      throw new WorkflowStoreError(
        "draft_validation",
        `Unsupported workflow document schema version: ${String(input.executable.documentSchemaVersion)}`,
      );
    }
    const layout = input.layout ?? { steps: [], groups: [] };
    return transact(() => {
      if (readWorkflowRecord(input.workflowId)) {
        throw new WorkflowStoreError(
          "draft_exists",
          `Workflow already exists: ${input.workflowId}`,
        );
      }
      db.prepare(
        `INSERT INTO workflow_records
         (id, title, description, active_version, created_by_json, created_at, updated_at)
         VALUES (?, ?, ?, NULL, ?, ?, ?)`,
      ).run(
        input.workflowId,
        input.executable.title,
        input.executable.description ?? null,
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
        input.workflowId,
        input.executable.documentSchemaVersion,
        canonicalWorkflowJson(input.executable),
        canonicalWorkflowJson(layout),
        at,
        at,
      );
      return {
        workflow: readWorkflowRecord(input.workflowId) as WorkflowRecord,
        draft: readWorkflowDraft(input.workflowId) as WorkflowAuthoredDraft,
      };
    });
  };

  const mutateWorkflowDraft = (
    input: MutateWorkflowDraftInput,
    at = now(),
  ): MutateWorkflowDraftResult => {
    assertMutationEnvelope(input);
    const requestJson = canonicalWorkflowJson(input);
    return transact(() => {
      const replay = readDraftMutationReplay(input.workflowId, input.idempotencyKey, requestJson);
      if (replay) return replay;
      const before = requireDraftRevision(
        input.workflowId,
        input.expectedRevision,
        input.expectedLayoutRevision,
      );
      let batch: WorkflowDraftMutationBatchResult;
      try {
        batch = applyWorkflowDraftMutationBatch(before, input.mutations, {
          actor: input.actor,
          at,
        });
      } catch (error) {
        if (error instanceof WorkflowDraftMutationError) {
          throw new WorkflowStoreError("mutation_invalid", error.message);
        }
        throw error;
      }
      const { changes, ...content } = batch;
      if (content.executable.documentSchemaVersion === 4) {
        const structural = workflowAuthoredExecutableDocumentSchema.safeParse(content.executable);
        if (!structural.success) {
          throw new WorkflowStoreError(
            "mutation_invalid",
            `Schema-v4 mutation produced an invalid authored document: ${structural.error.issues
              .map((issue) => issue.message)
              .join(" ")}`,
          );
        }
        const issues = validateWorkflowDraft(content).filter(
          (issue) => issue.code !== "workflow_schema_v4_runtime_unavailable",
        );
        const errors = issues.filter((issue) => issue.severity === "error");
        if (errors.length) {
          throw new WorkflowStoreError(
            "mutation_invalid",
            `Schema-v4 mutation failed authored validation: ${errors
              .map((issue) => issue.message)
              .join(" ")}`,
            { issues },
          );
        }
      }
      const executableChanged =
        canonicalWorkflowJson(before.executable) !== canonicalWorkflowJson(content.executable);
      const layoutChanged =
        canonicalWorkflowJson(before.layout) !== canonicalWorkflowJson(content.layout);
      const revision = before.revision + (executableChanged ? 1 : 0);
      const layoutRevision = before.layoutRevision + (layoutChanged ? 1 : 0);
      db.prepare(
        `UPDATE workflow_drafts
         SET schema_version = ?, revision = ?, layout_revision = ?, executable_json = ?,
             layout_json = ?, updated_at = ?
         WHERE workflow_id = ?`,
      ).run(
        content.executable.documentSchemaVersion,
        revision,
        layoutRevision,
        canonicalWorkflowJson(content.executable),
        canonicalWorkflowJson(content.layout),
        at,
        input.workflowId,
      );
      db.prepare(
        `UPDATE workflow_records SET title = ?, description = ?, updated_at = ? WHERE id = ?`,
      ).run(content.executable.title, content.executable.description ?? null, at, input.workflowId);
      const result: MutateWorkflowDraftResult = {
        draft: readWorkflowDraft(input.workflowId) as WorkflowAuthoredDraft,
        previousRevision: before.revision,
        previousLayoutRevision: before.layoutRevision,
        appliedIdempotencyKey: input.idempotencyKey,
        replayed: false,
      };
      insertDraftMutation({
        workflowId: input.workflowId,
        baseRevision: before.revision,
        resultRevision: revision,
        baseLayoutRevision: before.layoutRevision,
        resultLayoutRevision: layoutRevision,
        idempotencyKey: input.idempotencyKey,
        actor: input.actor,
        changes,
        requestJson,
        before,
        result,
        at,
      });
      return result;
    });
  };

  const undoLatestWorkflowDraftMutation = (
    input: UndoWorkflowDraftInput,
    at = now(),
  ): MutateWorkflowDraftResult => {
    assertUndoEnvelope(input);
    const requestJson = canonicalWorkflowJson(input);
    return transact(() => {
      const replay = readDraftMutationReplay(input.workflowId, input.idempotencyKey, requestJson);
      if (replay) return replay;
      const before = requireDraftRevision(
        input.workflowId,
        input.expectedRevision,
        input.expectedLayoutRevision,
      );
      const latest = db
        .prepare(
          `SELECT sequence, before_json FROM workflow_draft_mutations
           WHERE workflow_id = ? ORDER BY sequence DESC LIMIT 1`,
        )
        .get(input.workflowId) as { sequence?: unknown; before_json?: unknown } | undefined;
      if (!latest?.before_json) {
        throw new WorkflowStoreError("mutation_invalid", "Workflow draft has no mutation to undo.");
      }
      const restored = JSON.parse(text(latest.before_json)) as WorkflowAuthoredDraft;
      const executableChanged =
        canonicalWorkflowJson(before.executable) !== canonicalWorkflowJson(restored.executable);
      const layoutChanged =
        canonicalWorkflowJson(before.layout) !== canonicalWorkflowJson(restored.layout);
      const revision = before.revision + (executableChanged ? 1 : 0);
      const layoutRevision = before.layoutRevision + (layoutChanged ? 1 : 0);
      db.prepare(
        `UPDATE workflow_drafts
         SET schema_version = ?, revision = ?, layout_revision = ?, executable_json = ?,
             layout_json = ?, updated_at = ?
         WHERE workflow_id = ?`,
      ).run(
        restored.executable.documentSchemaVersion,
        revision,
        layoutRevision,
        canonicalWorkflowJson(restored.executable),
        canonicalWorkflowJson(restored.layout),
        at,
        input.workflowId,
      );
      db.prepare(
        `UPDATE workflow_records SET title = ?, description = ?, updated_at = ? WHERE id = ?`,
      ).run(
        restored.executable.title,
        restored.executable.description ?? null,
        at,
        input.workflowId,
      );
      const result: MutateWorkflowDraftResult = {
        draft: readWorkflowDraft(input.workflowId) as WorkflowAuthoredDraft,
        previousRevision: before.revision,
        previousLayoutRevision: before.layoutRevision,
        appliedIdempotencyKey: input.idempotencyKey,
        replayed: false,
      };
      insertDraftMutation({
        workflowId: input.workflowId,
        baseRevision: before.revision,
        resultRevision: revision,
        baseLayoutRevision: before.layoutRevision,
        resultLayoutRevision: layoutRevision,
        idempotencyKey: input.idempotencyKey,
        actor: input.actor,
        changes: [{ type: "undo", mutationSequence: Number(latest.sequence) }],
        requestJson,
        before,
        result,
        at,
      });
      return result;
    });
  };

  function readDraftMutationReplay(
    workflowId: string,
    idempotencyKey: string,
    requestJson: string,
  ): MutateWorkflowDraftResult | undefined {
    const replay = db
      .prepare(
        `SELECT request_json, after_json FROM workflow_draft_mutations
         WHERE workflow_id = ? AND idempotency_key = ?`,
      )
      .get(workflowId, idempotencyKey) as
      | { request_json?: unknown; after_json?: unknown }
      | undefined;
    if (!replay?.after_json) return undefined;
    if (text(replay.request_json) !== requestJson) {
      throw new WorkflowStoreError(
        "mutation_invalid",
        "Workflow draft idempotency key was reused with another request.",
      );
    }
    const result = JSON.parse(text(replay.after_json)) as MutateWorkflowDraftResult;
    return { ...result, replayed: true };
  }

  const publishWorkflowHandler = (
    input: PublishWorkflowHandlerRequest & { workflowId: string; actor: WorkflowActor },
    at = now(),
  ): PublishWorkflowHandlerResponse =>
    transact(() => {
      if (input.actor.kind !== "human")
        throw new WorkflowStoreError(
          "mutation_invalid",
          "Publishing to the library requires an explicit user action.",
        );
      const key = `${input.workflowId}:${input.idempotencyKey}`;
      const request = canonicalWorkflowJson(input);
      const receipt = db
        .prepare(
          "SELECT request_json,result_json FROM workflow_handler_publications WHERE idempotency_key=?",
        )
        .get(key) as Record<string, unknown> | undefined;
      if (receipt) {
        if (receipt.request_json !== request)
          throw new WorkflowStoreError(
            "draft_conflict",
            "Publication idempotency key was already used for different content.",
          );
        return JSON.parse(String(receipt.result_json));
      }
      const draft = requireDraftRevision(
        input.workflowId,
        input.expectedRevision,
        input.expectedLayoutRevision,
      );
      if (draft.executable.documentSchemaVersion !== 5)
        throw new WorkflowStoreError("mutation_invalid", "Local handlers require schema v5.");
      const source = draft.executable.localHandlers?.find(
        (handler) => handler.id === input.handlerId,
      );
      if (!source)
        throw new WorkflowStoreError(
          "mutation_invalid",
          "Local handler does not exist. Reload the draft.",
        );
      const validation = compileWorkflowDraft(input.workflowId, draft.executable).issues.filter(
        (issue) => issue.severity === "error",
      );
      if (validation.length)
        throw new WorkflowStoreError(
          "draft_validation",
          "Resolve handler dependency errors before publication.",
          { issues: validation },
        );
      let publication: ReturnType<typeof prepareWorkflowHandlerPublication>;
      try {
        publication = prepareWorkflowHandlerPublication({ ...source, title: input.title });
      } catch (error) {
        throw new WorkflowStoreError(
          "draft_validation",
          error instanceof Error ? error.message : "Handler is not reusable.",
        );
      }
      // Pinned dependencies cannot receive new consumer bindings in place. Walk their full closure
      // and reject access that would otherwise travel with a supposedly grant-free publication.
      const dependencies = [source.document as WorkflowAuthoredExecutableDocument];
      const visited = new Set<string>();
      for (const dependency of dependencies)
        for (const step of dependency.steps) {
          if (step.kind !== "invoke" && step.kind !== "repeat") continue;
          const ref = step.target;
          const key = `${ref.workflowId}@${ref.version}`;
          if (visited.has(key)) continue;
          visited.add(key);
          const child = readWorkflowVersion(ref.workflowId, ref.version);
          if (
            !child ||
            child.digest !== ref.digest ||
            db
              .prepare("SELECT 1 FROM workflow_private_handlers WHERE workflow_id=?")
              .get(ref.workflowId)
          )
            throw new WorkflowStoreError(
              "draft_validation",
              `Handler ${step.id} references an owner's private or unresolved dependency. Publish and bind that dependency explicitly first.`,
            );
          for (const childStep of child.executable.steps) {
            const authority = childStep.kind === "script" ? childStep.authority : undefined;
            if (
              childStep.kind === "agent" ||
              childStep.kind === "external_wait" ||
              (childStep.kind === "action" && childStep.profile) ||
              (authority &&
                (authority.mode !== "read_only" ||
                  authority.allowedPaths?.length ||
                  authority.allowedIntegrationIds?.length)) ||
              (childStep.kind === "script" && childStep.credentials?.length)
            )
              throw new WorkflowStoreError(
                "draft_validation",
                `Dependency ${key} / ${childStep.id} contains owner-specific runtime or access. Make it local and declare consumer requirements before publication.`,
              );
          }
          dependencies.push(child.executable);
        }
      const libraryId = input.libraryId ?? `library-${stableId(key)}`;
      let library: ReturnType<typeof handlerAuthoring.publish>;
      try {
        library = handlerAuthoring.publish({
          id: libraryId,
          expectedVersion: input.expectedLibraryVersion,
          definition: publication.definition,
          actor: input.actor,
          at,
        });
      } catch (error) {
        throw new WorkflowStoreError(
          "draft_conflict",
          error instanceof Error ? error.message : "Library publication failed.",
        );
      }
      const mutations: WorkflowDraftMutation[] = [];
      for (const step of draft.executable.steps)
        if (
          step.kind === "event_loop" &&
          step.handlers.some(
            (handler) =>
              "kind" in handler.target &&
              handler.target.kind === "local" &&
              handler.target.id === input.handlerId,
          )
        ) {
          mutations.push({
            type: "replace_step_v5",
            stepId: step.id,
            step: {
              ...step,
              handlers: step.handlers.map((handler) =>
                "kind" in handler.target &&
                handler.target.kind === "local" &&
                handler.target.id === input.handlerId
                  ? {
                      ...handler,
                      target: {
                        kind: "library" as const,
                        id: library.id,
                        version: library.version,
                        digest: library.digest,
                        bindings: publication.bindings,
                      },
                    }
                  : handler,
              ),
            },
          });
        }
      mutations.push({ type: "remove_local_handler", handlerId: input.handlerId });
      const changed = mutateWorkflowDraft(
        {
          workflowId: input.workflowId,
          expectedRevision: input.expectedRevision,
          expectedLayoutRevision: input.expectedLayoutRevision,
          idempotencyKey: `publish:${input.idempotencyKey}`,
          mutations,
          actor: input.actor,
        },
        at,
      );
      const result = { library, draft: changed.draft };
      db.prepare(
        "INSERT INTO workflow_handler_publications(idempotency_key,request_json,result_json,created_at) VALUES(?,?,?,?)",
      ).run(key, request, canonicalWorkflowJson(result), at);
      return result;
    });

  const copyLibraryHandler = (
    workflowId: string,
    executable: WorkflowAuthoredExecutableDocument,
    target: Extract<WorkflowHandlerSourceReference, { kind: "library" }>,
  ): WorkflowLocalHandlerDefinition => {
    if (executable.documentSchemaVersion !== 5)
      throw new WorkflowStoreError("draft_validation", "Handlers require schema v5.");
    const definition = handlerAuthoring
      .listLibrary()
      .find(
        (item) =>
          item.id === target.id && item.version === target.version && item.digest === target.digest,
      )?.definition;
    if (!definition)
      throw new WorkflowStoreError(
        "draft_validation",
        "This library version is unavailable. Reload the catalog.",
      );
    const compiled = compileWorkflowDraft(workflowId, executable);
    const loop = executable.steps.find(
      (step) =>
        step.kind === "event_loop" &&
        step.handlers.some(
          (handler) => canonicalWorkflowJson(handler.target) === canonicalWorkflowJson(target),
        ),
    );
    const resolvedLoop = compiled.executable.steps.find((step) => step.id === loop?.id);
    const index =
      loop?.kind === "event_loop"
        ? loop.handlers.findIndex(
            (handler) => canonicalWorkflowJson(handler.target) === canonicalWorkflowJson(target),
          )
        : -1;
    const resolvedTarget =
      resolvedLoop?.kind === "event_loop" ? resolvedLoop.handlers[index]?.target : undefined;
    const handler =
      resolvedTarget && "workflowId" in resolvedTarget
        ? compiled.handlers.find(
            (handler) => handler.version.workflowId === resolvedTarget.workflowId,
          )
        : undefined;
    if (
      !handler ||
      handler.version.executable.documentSchemaVersion !== 5 ||
      compiled.issues.some((issue) => issue.severity === "error")
    )
      throw new WorkflowStoreError(
        "draft_validation",
        "Resolve this consumer's handler bindings before creating an editable local copy.",
        { issues: compiled.issues },
      );
    const baseId = `local-${stableId(canonicalWorkflowJson(target))}`;
    let id = baseId;
    for (let suffix = 2; executable.localHandlers?.some((handler) => handler.id === id); suffix++)
      id = `${baseId}-${suffix}`;
    return {
      id,
      title: definition.title,
      document: {
        ...structuredClone(handler.version.executable),
        ...(definition.document.scriptChecks
          ? { scriptChecks: structuredClone(definition.document.scriptChecks) }
          : {}),
      },
      ...(definition.layout ? { layout: structuredClone(definition.layout) } : {}),
    };
  };
  const localizeWorkflowHandler = (
    input: import("@agent-canvas/shared").CopyWorkflowHandlerRequest & {
      workflowId: string;
      actor: WorkflowActor;
    },
    at = now(),
  ) =>
    transact(() => {
      const key = `copy:${input.workflowId}:${input.idempotencyKey}`;
      const request = canonicalWorkflowJson(input);
      const replay = db
        .prepare(
          "SELECT request_json,result_json FROM workflow_handler_publications WHERE idempotency_key=?",
        )
        .get(key) as Record<string, unknown> | undefined;
      if (replay) {
        if (replay.request_json !== request)
          throw new WorkflowStoreError(
            "draft_conflict",
            "Copy idempotency key belongs to another request.",
          );
        return JSON.parse(String(replay.result_json)) as MutateWorkflowDraftResult;
      }
      const draft = requireDraftRevision(
        input.workflowId,
        input.expectedRevision,
        input.expectedLayoutRevision,
      );
      const step = draft.executable.steps.find((step) => step.id === input.stepId);
      const target =
        step?.kind === "event_loop"
          ? step.handlers.find((handler) => handler.eventType === input.eventType)?.target
          : undefined;
      if (
        !target ||
        !("kind" in target) ||
        target.kind !== "library" ||
        step?.kind !== "event_loop"
      )
        throw new WorkflowStoreError(
          "draft_conflict",
          "Select a current library handler to make a local copy.",
        );
      const definition = copyLibraryHandler(input.workflowId, draft.executable, target);
      const mutations: WorkflowDraftMutation[] = [
        { type: "upsert_local_handler", handler: definition },
        {
          type: "replace_step_v5",
          stepId: step.id,
          step: {
            ...step,
            handlers: step.handlers.map((handler) =>
              canonicalWorkflowJson(handler.target) === canonicalWorkflowJson(target)
                ? { ...handler, target: { kind: "local", id: definition.id } }
                : handler,
            ),
          },
        },
      ];
      const result = mutateWorkflowDraft({ ...input, idempotencyKey: key, mutations }, at);
      db.prepare(
        "INSERT INTO workflow_handler_publications(idempotency_key,request_json,result_json,created_at) VALUES(?,?,?,?)",
      ).run(key, request, canonicalWorkflowJson(result), at);
      return result;
    });

  const activateWorkflowDraft = (
    input: ActivateWorkflowDraftInput,
    at = now(),
  ): ActivateWorkflowDraftResult =>
    transact(() => {
      assertWorkflowActor(input.actor);
      if (!Array.isArray(input.preflightIssues)) {
        throw new WorkflowStoreError(
          "mutation_invalid",
          "Workflow activation requires explicit preflight issues.",
        );
      }
      const draft = requireDraftRevision(
        input.workflowId,
        input.expectedRevision,
        input.expectedLayoutRevision,
      );
      const issues = [
        ...validateWorkflowDraft(draft, { controlRuntimeSupported, branchJoinRuntimeSupported }),
        ...input.preflightIssues,
      ];
      const compilation = compileWorkflowDraft(input.workflowId, draft.executable);
      if (draft.executable.documentSchemaVersion === 5) issues.push(...compilation.issues);
      if (draft.executable.documentSchemaVersion === 4 && branchJoinRuntimeSupported) {
        issues.push(
          ...validateWorkflowControlReferences({
            workflowId: input.workflowId,
            executable: draft.executable,
            catalog: {
              versions: listWorkflowRecords(true).flatMap((record) =>
                listWorkflowVersions(record.id),
              ),
              ...readControlCatalog(),
            },
          }),
        );
      }
      if (
        controlRuntimeSupported &&
        (draft.executable.documentSchemaVersion === 3 ||
          draft.executable.documentSchemaVersion === 4) &&
        draft.executable.triggers.some((trigger) => trigger.kind !== "manual")
      ) {
        issues.push({
          code: "workflow_control_trigger_unsupported",
          severity: "error",
          path: "executable.triggers",
          message:
            "Schema-v3 and schema-v4 workflows require a manual trigger for root admission; trusted nonmanual root provenance is not implemented. External events can resume a pinned external-wait step inside a manually started workflow.",
        });
      }
      const errors = issues.filter((issue) => issue.severity === "error");
      if (errors.length) {
        throw new WorkflowStoreError(
          "draft_validation",
          `Workflow draft cannot be activated: ${errors.map((issue) => issue.message).join(" ")}`,
          { issues },
        );
      }
      const executable = compilation.executable;
      handlerAuthoring.persistHandlers(
        input.workflowId,
        draft.revision,
        compilation.handlers,
        input.actor,
        at,
      );
      const executableSnapshot = canonicalWorkflowJson(executable);
      const digest = workflowExecutableDigest(executable);
      const matching = db
        .prepare(
          `SELECT version FROM workflow_versions
           WHERE workflow_id = ? AND digest = ? AND executable_json = ?
           ORDER BY version DESC LIMIT 1`,
        )
        .get(input.workflowId, digest, executableSnapshot) as { version?: unknown } | undefined;
      let version = matching?.version === undefined ? undefined : Number(matching.version);
      const hasAuthoringSource =
        draft.executable.documentSchemaVersion === 5 &&
        (draft.executable.localHandlers !== undefined ||
          draft.executable.scriptChecks !== undefined ||
          compilation.handlers.length > 0);
      if (
        version !== undefined &&
        hasAuthoringSource &&
        canonicalWorkflowJson(handlerAuthoring.getSource(input.workflowId, version) ?? null) !==
          canonicalWorkflowJson(draft.executable)
      )
        version = undefined;
      if (version === undefined) {
        const row = db
          .prepare(
            "SELECT COALESCE(MAX(version), 0) AS version FROM workflow_versions WHERE workflow_id = ?",
          )
          .get(input.workflowId) as { version?: unknown };
        version = Number(row.version ?? 0) + 1;
        db.prepare(
          `INSERT INTO workflow_versions
           (workflow_id, version, schema_version, digest, source_draft_revision,
            executable_json, activated_by_json, activated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          input.workflowId,
          version,
          executable.documentSchemaVersion,
          digest,
          draft.revision,
          executableSnapshot,
          canonicalWorkflowJson(input.actor),
          at,
        );
      }
      if (input.select !== false)
        db.prepare(
          "UPDATE workflow_records SET active_version = ?, updated_at = ? WHERE id = ?",
        ).run(version, at, input.workflowId);
      if (hasAuthoringSource)
        handlerAuthoring.persistSource(
          input.workflowId,
          version,
          draft.executable,
          compilation.handlers,
        );
      if (input.select !== false)
        recordVersionSelection(input.workflowId, version, "activation", input.actor, at);
      return {
        workflow: readWorkflowRecord(input.workflowId) as WorkflowRecord,
        version: readWorkflowVersion(input.workflowId, version) as WorkflowVersion,
      };
    });

  const rollbackWorkflow = (input: RollbackWorkflowInput, at = now()): WorkflowRollbackResult =>
    transact(() => {
      assertWorkflowActor(input.actor);
      if (!readWorkflowRecord(input.workflowId)) {
        throw new WorkflowStoreError("draft_unknown", `Unknown workflow: ${input.workflowId}`);
      }
      const version = readWorkflowVersion(input.workflowId, input.version);
      if (!version) {
        throw new WorkflowStoreError(
          "version_unknown",
          `Unknown workflow version: ${input.workflowId}@${input.version}`,
        );
      }
      db.prepare("UPDATE workflow_records SET active_version = ?, updated_at = ? WHERE id = ?").run(
        input.version,
        at,
        input.workflowId,
      );
      recordVersionSelection(input.workflowId, input.version, "rollback", input.actor, at);
      return {
        workflow: readWorkflowRecord(input.workflowId) as WorkflowRecord,
        version,
      };
    });

  function recordVersionSelection(
    workflowId: string,
    version: number,
    reason: WorkflowVersionSelection["reason"],
    actor: WorkflowActor,
    at: string,
  ) {
    const row = db
      .prepare(
        "SELECT COALESCE(MAX(sequence), 0) AS sequence FROM workflow_version_selections WHERE workflow_id = ?",
      )
      .get(workflowId) as { sequence?: unknown };
    db.prepare(
      `INSERT INTO workflow_version_selections
       (workflow_id, sequence, version, reason, actor_json, selected_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      workflowId,
      Number(row.sequence ?? 0) + 1,
      version,
      reason,
      canonicalWorkflowJson(actor),
      at,
    );
  }

  function insertDraftMutation(input: {
    workflowId: string;
    baseRevision: number;
    resultRevision: number;
    baseLayoutRevision: number;
    resultLayoutRevision: number;
    idempotencyKey: string;
    actor: WorkflowActor;
    changes: readonly WorkflowDraftChange[];
    requestJson: string;
    before: WorkflowAuthoredDraft;
    result: MutateWorkflowDraftResult;
    at: string;
  }) {
    const row = db
      .prepare(
        "SELECT COALESCE(MAX(sequence), 0) AS sequence FROM workflow_draft_mutations WHERE workflow_id = ?",
      )
      .get(input.workflowId) as { sequence?: unknown };
    db.prepare(
      `INSERT INTO workflow_draft_mutations
       (workflow_id, sequence, base_revision, result_revision, base_layout_revision,
        result_layout_revision, idempotency_key, actor_json, mutations_json, request_json,
        before_json, after_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.workflowId,
      Number(row.sequence ?? 0) + 1,
      input.baseRevision,
      input.resultRevision,
      input.baseLayoutRevision,
      input.resultLayoutRevision,
      input.idempotencyKey,
      canonicalWorkflowJson(input.actor),
      canonicalWorkflowJson(input.changes),
      input.requestJson,
      canonicalWorkflowJson(input.before),
      canonicalWorkflowJson(input.result),
      input.at,
    );
  }

  function assertWorkflowId(workflowId: string) {
    if (typeof workflowId !== "string" || !workflowId.trim() || workflowId.length > 200) {
      throw new WorkflowStoreError("mutation_invalid", "Workflow id is required.");
    }
  }

  function assertWorkflowActor(actor: WorkflowActor) {
    if (!actor || !["human", "agent", "system"].includes(actor.kind) || !actor.id?.trim()) {
      throw new WorkflowStoreError("mutation_invalid", "Workflow mutation actor is required.");
    }
  }

  function assertMutationEnvelope(input: MutateWorkflowDraftInput) {
    assertWorkflowId(input.workflowId);
    assertWorkflowActor(input.actor);
    assertRevisionAndIdempotency(
      input.expectedRevision,
      input.expectedLayoutRevision,
      input.idempotencyKey,
    );
    if (
      !Array.isArray(input.mutations) ||
      input.mutations.length < 1 ||
      input.mutations.length > 100
    ) {
      throw new WorkflowStoreError(
        "mutation_invalid",
        "Workflow draft mutations must contain between 1 and 100 operations.",
      );
    }
  }

  function assertUndoEnvelope(input: UndoWorkflowDraftInput) {
    assertWorkflowId(input.workflowId);
    assertWorkflowActor(input.actor);
    assertRevisionAndIdempotency(
      input.expectedRevision,
      input.expectedLayoutRevision,
      input.idempotencyKey,
    );
  }

  function assertRevisionAndIdempotency(
    expectedRevision: number,
    expectedLayoutRevision: number,
    idempotencyKey: string,
  ) {
    if (
      !Number.isInteger(expectedRevision) ||
      expectedRevision < 0 ||
      !Number.isInteger(expectedLayoutRevision) ||
      expectedLayoutRevision < 0
    ) {
      throw new WorkflowStoreError(
        "mutation_invalid",
        "Workflow draft mutations require non-negative executable and layout revisions.",
      );
    }
    if (!idempotencyKey?.trim() || idempotencyKey.length > 200) {
      throw new WorkflowStoreError(
        "mutation_invalid",
        "Workflow draft mutations require a valid idempotencyKey.",
      );
    }
  }

  const readAppliedSignalKeys = (runId: string): string[] =>
    (
      db
        .prepare(`SELECT signal_key FROM workflow_signals WHERE run_id = ? ORDER BY sequence`)
        .all(runId) as Array<Record<string, unknown>>
    ).map((row) => text(row.signal_key));

  const readRun = (runId: string): ProcedureRun | undefined => {
    const row = db.prepare(`SELECT * FROM workflow_procedure_runs WHERE id = ?`).get(runId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    const steps = (
      db
        .prepare(`SELECT * FROM workflow_step_runs WHERE run_id = ? ORDER BY ordinal`)
        .all(runId) as Array<Record<string, unknown>>
    ).map(stepFromRow);
    const evidence = (
      db
        .prepare(`SELECT * FROM workflow_evidence WHERE run_id = ? ORDER BY ordinal`)
        .all(runId) as Array<Record<string, unknown>>
    ).map(evidenceFromRow);
    const decisions = (
      db
        .prepare(`SELECT * FROM workflow_decisions WHERE run_id = ? ORDER BY ordinal`)
        .all(runId) as Array<Record<string, unknown>>
    ).map(decisionFromRow);
    const run: ProcedureRun = {
      id: text(row.id),
      workstreamId: text(row.workstream_id),
      procedureId: text(row.procedure_id),
      procedureVersion: Number(row.procedure_version),
      procedureDigest: text(row.procedure_digest),
      subject: { kind: "pull_request", pullRequestId: text(row.subject_id) },
      headSha: text(row.head_sha),
      status: text(row.status) as ProcedureRunStatus,
      steps,
      evidence,
      decisions,
      appliedSignalKeys: readAppliedSignalKeys(runId),
      revision: Number(row.revision),
      createdAt: text(row.created_at),
      updatedAt: text(row.updated_at),
    };
    return assignDefined(run, { terminalReason: optionalText(row.terminal_reason) });
  };

  const requireRun = (runId: string): ProcedureRun => {
    const run = readRun(runId);
    if (!run) throw new WorkflowStoreError("run_unknown", `Procedure run ${runId} does not exist.`);
    return run;
  };

  /**
   * Rewrite every projection for a run. The journal and the outbox are
   * append-only; the run, its steps, evidence, and decisions are derived, so
   * replacing them wholesale is what keeps them exactly equal to reducer output.
   */
  const writeRunProjection = (run: ProcedureRun, isNew: boolean) => {
    if (isNew) {
      db.prepare(
        `INSERT INTO workflow_procedure_runs
         (id, workstream_id, procedure_id, procedure_version, procedure_digest,
          subject_kind, subject_id, opening_head_sha, head_sha, status, active, revision,
          terminal_reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        run.id,
        run.workstreamId,
        run.procedureId,
        run.procedureVersion,
        run.procedureDigest,
        run.subject.kind,
        run.subject.pullRequestId,
        run.headSha,
        run.headSha,
        run.status,
        runActiveFlag(run.status),
        run.revision,
        run.terminalReason ?? null,
        run.createdAt,
        run.updatedAt,
      );
    } else {
      db.prepare(
        `UPDATE workflow_procedure_runs
         SET head_sha = ?, status = ?, active = ?, revision = ?, terminal_reason = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        run.headSha,
        run.status,
        runActiveFlag(run.status),
        run.revision,
        run.terminalReason ?? null,
        run.updatedAt,
        run.id,
      );
    }

    db.prepare(`DELETE FROM workflow_step_runs WHERE run_id = ?`).run(run.id);
    const insertStep = db.prepare(
      `INSERT INTO workflow_step_runs
       (run_id, step_id, ordinal, kind, status, attempts_json, eligible_at, timer_id,
        decision_request_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    run.steps.forEach((step, index) => {
      insertStep.run(
        run.id,
        step.stepId,
        index,
        step.kind,
        step.status,
        JSON.stringify(step.attempts),
        step.eligibleAt ?? null,
        step.timerId ?? null,
        step.decisionRequestId ?? null,
        step.updatedAt,
      );
    });

    db.prepare(`DELETE FROM workflow_evidence WHERE run_id = ?`).run(run.id);
    const insertEvidence = db.prepare(
      `INSERT INTO workflow_evidence
       (id, run_id, ordinal, kind, scope_kind, scope_head_sha, state, produced_by_step_id,
        produced_by_signal_key, observed_at, invalidated_at, invalidation_reason, detail_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    run.evidence.forEach((item, index) => {
      insertEvidence.run(
        item.id,
        run.id,
        index,
        item.kind,
        item.scope.kind,
        item.scope.kind === "head_sha" ? item.scope.headSha : null,
        item.state,
        item.producedByStepId ?? null,
        item.producedBySignalKey ?? null,
        item.observedAt,
        item.invalidatedAt ?? null,
        item.invalidationReason ?? null,
        item.detail === undefined ? null : JSON.stringify(item.detail),
      );
    });

    db.prepare(`DELETE FROM workflow_decisions WHERE run_id = ?`).run(run.id);
    const insertDecision = db.prepare(
      `INSERT INTO workflow_decisions
       (id, run_id, ordinal, step_id, question, options_json, status, head_sha, requested_at,
        resolved_at, selected_option_id, decided_by, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    run.decisions.forEach((decision, index) => {
      insertDecision.run(
        decision.id,
        run.id,
        index,
        decision.stepId,
        decision.question,
        JSON.stringify(decision.options),
        decision.status,
        decision.headSha,
        decision.requestedAt,
        decision.resolvedAt ?? null,
        decision.selectedOptionId ?? null,
        decision.decidedBy ?? null,
        decision.note ?? null,
      );
    });
  };

  /** Enqueue effects the run now owes, skipping identities already recorded. */
  const enqueueEffects = (
    runId: string,
    effects: readonly WorkflowEffect[],
    at: string,
  ): OutboxEffectRecord[] => {
    const lookup = db.prepare(`SELECT id FROM workflow_effect_outbox WHERE id = ?`);
    const insert = db.prepare(
      `INSERT INTO workflow_effect_outbox
       (id, run_id, step_id, effect_kind, effect_json, status, attempts, lease_owner,
        lease_expires_at, available_at, last_error, enqueued_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, ?, NULL, ?, ?, NULL)`,
    );
    const enqueued: OutboxEffectRecord[] = [];
    for (const effect of effects) {
      const id = workflowEffectId(effect);
      if (lookup.get(id)) continue;
      const stepId = effectStepId(effect);
      insert.run(id, runId, stepId ?? null, effect.kind, JSON.stringify(effect), at, at, at);
      const record: OutboxEffectRecord = {
        id,
        runId,
        effect,
        status: "pending",
        attempts: 0,
        availableAt: at,
        enqueuedAt: at,
        updatedAt: at,
      };
      enqueued.push(assignDefined(record, { stepId }));
    }
    return enqueued;
  };

  const readActiveWorkstream = (subject: WorkflowSubject) =>
    db
      .prepare(
        `SELECT * FROM workflow_workstreams
         WHERE subject_kind = ? AND subject_id = ? AND active = 1`,
      )
      .get(subject.kind, subject.pullRequestId) as Record<string, unknown> | undefined;

  const readWorkstreamRunIds = (workstreamId: string) =>
    (
      db
        .prepare(
          `SELECT id FROM workflow_procedure_runs WHERE workstream_id = ? ORDER BY created_at, id`,
        )
        .all(workstreamId) as Array<Record<string, unknown>>
    ).map((row) => text(row.id));

  /**
   * Open a run and commit its opening effects atomically.
   *
   * A subject already governed by an active workstream reuses it, so a subject
   * never accumulates parallel oversight. A subject already running the same
   * procedure is a conflict: two active runs would race to invalidate each
   * other's evidence.
   */
  const startProcedure = (
    definition: ProcedureDefinition,
    input: StartProcedureInput,
  ): StartProcedureResult =>
    transact(() => {
      requireDefinition(definition.id, definition.version, definition.digest);
      const startedAt = input.startedAt ?? now();

      if (db.prepare(`SELECT id FROM workflow_procedure_runs WHERE id = ?`).get(input.runId)) {
        throw new WorkflowStoreError("run_exists", `Procedure run ${input.runId} already exists.`);
      }
      const conflicting = db
        .prepare(
          `SELECT id FROM workflow_procedure_runs
           WHERE subject_kind = ? AND subject_id = ? AND procedure_id = ? AND active = 1`,
        )
        .get(input.subject.kind, input.subject.pullRequestId, definition.id) as
        | Record<string, unknown>
        | undefined;
      if (conflicting) {
        throw new WorkflowStoreError(
          "active_run_conflict",
          `Procedure ${definition.id} is already active for ${input.subject.kind} ${input.subject.pullRequestId} as run ${text(conflicting.id)}.`,
        );
      }

      const existingWorkstream = readActiveWorkstream(input.subject);
      const workstreamId = existingWorkstream ? text(existingWorkstream.id) : input.workstreamId;
      if (!existingWorkstream) {
        db.prepare(
          `INSERT INTO workflow_workstreams
           (id, title, subject_kind, subject_id, status, active, created_at, updated_at, closed_at)
           VALUES (?, ?, ?, ?, 'active', 1, ?, ?, NULL)`,
        ).run(
          workstreamId,
          input.workstreamTitle,
          input.subject.kind,
          input.subject.pullRequestId,
          startedAt,
          startedAt,
        );
      } else {
        db.prepare(`UPDATE workflow_workstreams SET updated_at = ? WHERE id = ?`).run(
          startedAt,
          workstreamId,
        );
      }

      const reduction = start(definition, {
        runId: input.runId,
        workstreamId,
        subject: input.subject,
        headSha: input.headSha,
        startedAt,
      });
      writeRunProjection(reduction.run, true);
      const effects = enqueueEffects(reduction.run.id, reduction.effects, startedAt);

      const workstreamRow = db
        .prepare(`SELECT * FROM workflow_workstreams WHERE id = ?`)
        .get(workstreamId) as Record<string, unknown>;
      return {
        workstream: workstreamFromRow(workstreamRow, readWorkstreamRunIds(workstreamId)),
        run: reduction.run,
        effects,
      };
    });

  /**
   * Append a normalized signal, reduce it, rewrite every projection, and enqueue
   * the effects it owes — in one transaction. A signal the reducer refuses is
   * never journaled, so a duplicate fact adds neither a second signal nor a
   * second effect.
   */
  const deliverSignal = (
    runId: string,
    signal: WorkflowSignal,
    receivedAt = now(),
  ): DeliverSignalResult =>
    transact(() => {
      const stored = requireRun(runId);
      const definition = requireDefinition(
        stored.procedureId,
        stored.procedureVersion,
        stored.procedureDigest,
      ).definition;
      const reduction = reduce(definition, stored, signal);
      if (!reduction.applied) {
        return assignDefined(
          { run: reduction.run, applied: false, effects: [] } as DeliverSignalResult,
          { ignoredReason: reduction.ignoredReason },
        );
      }

      const sequence = reduction.run.revision;
      db.prepare(
        `INSERT INTO workflow_signals
         (run_id, sequence, signal_key, type, source, source_event_id, delivered_by,
          observed_at, recorded_at, signal_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        runId,
        sequence,
        workflowSignalKey(signal),
        signal.type,
        signal.source,
        signal.sourceEventId,
        signal.deliveredBy ?? null,
        signal.observedAt,
        receivedAt,
        canonicalWorkflowJson(signal),
      );
      writeRunProjection(reduction.run, false);
      const effects = enqueueEffects(runId, reduction.effects, receivedAt);
      return { run: reduction.run, applied: true, sequence, effects };
    });

  const getRun = (runId: string) => readRun(runId);

  const listRuns = (query?: {
    workstreamId?: string;
    subject?: WorkflowSubject;
    active?: boolean;
  }) => {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (query?.workstreamId) {
      clauses.push("workstream_id = ?");
      params.push(query.workstreamId);
    }
    if (query?.subject) {
      clauses.push("subject_kind = ? AND subject_id = ?");
      params.push(query.subject.kind, query.subject.pullRequestId);
    }
    if (query?.active !== undefined) {
      clauses.push("active = ?");
      params.push(query.active ? 1 : 0);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return (
      db
        .prepare(`SELECT id FROM workflow_procedure_runs ${where} ORDER BY created_at, id`)
        .all(...params) as Array<Record<string, unknown>>
    )
      .map((row) => readRun(text(row.id)))
      .filter((run): run is ProcedureRun => run !== undefined);
  };

  const getWorkstream = (workstreamId: string): Workstream | undefined => {
    const row = db.prepare(`SELECT * FROM workflow_workstreams WHERE id = ?`).get(workstreamId) as
      | Record<string, unknown>
      | undefined;
    return row ? workstreamFromRow(row, readWorkstreamRunIds(workstreamId)) : undefined;
  };

  const listWorkstreams = (): Workstream[] =>
    (
      db.prepare(`SELECT * FROM workflow_workstreams ORDER BY created_at, id`).all() as Array<
        Record<string, unknown>
      >
    ).map((row) => workstreamFromRow(row, readWorkstreamRunIds(text(row.id))));

  const listSignals = (runId: string): JournaledSignal[] =>
    (
      db
        .prepare(`SELECT * FROM workflow_signals WHERE run_id = ? ORDER BY sequence`)
        .all(runId) as Array<Record<string, unknown>>
    ).map(signalFromRow);

  const listEffects = (query?: {
    runId?: string;
    status?: OutboxEffectStatus;
  }): OutboxEffectRecord[] => {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (query?.runId) {
      clauses.push("run_id = ?");
      params.push(query.runId);
    }
    if (query?.status) {
      clauses.push("status = ?");
      params.push(query.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return (
      db
        .prepare(`SELECT * FROM workflow_effect_outbox ${where} ORDER BY enqueued_at, id`)
        .all(...params) as Array<Record<string, unknown>>
    ).map(outboxFromRow);
  };

  const getEffect = (effectId: string): OutboxEffectRecord | undefined => {
    const row = db.prepare(`SELECT * FROM workflow_effect_outbox WHERE id = ?`).get(effectId) as
      | Record<string, unknown>
      | undefined;
    return row ? outboxFromRow(row) : undefined;
  };

  /**
   * Lease exactly one named effect.
   *
   * The batch claimant is intentionally unsuitable for agent dispatch: asking
   * it for one row can lease a different deterministic, timer, or decision
   * effect that this worker cannot execute. A same-owner live lease is returned
   * unchanged so restart reconciliation can remain idempotent without consuming
   * another attempt.
   */
  const claimEffect = (
    effectId: string,
    input: { owner: string; leaseMs?: number },
  ): OutboxEffectRecord | undefined =>
    transact(() => {
      const at = now();
      const existing = getEffect(effectId);
      if (!existing) return undefined;
      if (existing.status === "completed" || existing.status === "failed") return undefined;
      if (existing.status === "pending" && Date.parse(existing.availableAt) > Date.parse(at)) {
        return undefined;
      }
      if (
        existing.status === "leased" &&
        existing.leaseExpiresAt &&
        Date.parse(existing.leaseExpiresAt) > Date.parse(at)
      ) {
        return existing.leaseOwner === input.owner ? existing : undefined;
      }
      const leaseExpiresAt = new Date(
        Date.parse(at) + (input.leaseMs ?? DEFAULT_LEASE_MS),
      ).toISOString();
      db.prepare(
        `UPDATE workflow_effect_outbox
         SET status = 'leased', lease_owner = ?, lease_expires_at = ?, attempts = attempts + 1,
             updated_at = ?
         WHERE id = ?`,
      ).run(input.owner, leaseExpiresAt, at, effectId);
      return getEffect(effectId);
    });

  /**
   * Take a lease on runnable effects. Eligibility is entirely time-based, which
   * is what makes an abandoned lease reclaimable after a process replacement:
   * nothing about the previous owner is remembered in memory.
   */
  const claimEffects = (input: ClaimEffectsInput): OutboxEffectRecord[] =>
    transact(() => {
      const at = now();
      const leaseExpiresAt = new Date(
        Date.parse(at) + (input.leaseMs ?? DEFAULT_LEASE_MS),
      ).toISOString();
      const limit = input.limit ?? DEFAULT_CLAIM_LIMIT;
      const params: unknown[] = [at, at];
      let runClause = "";
      if (input.runId) {
        runClause = "AND run_id = ?";
        params.push(input.runId);
      }
      params.push(limit);
      const ids = (
        db
          .prepare(
            `SELECT id FROM workflow_effect_outbox
             WHERE ((status = 'pending' AND available_at <= ?)
                 OR (status = 'leased' AND lease_expires_at <= ?))
               ${runClause}
             ORDER BY enqueued_at, id
             LIMIT ?`,
          )
          .all(...params) as Array<Record<string, unknown>>
      ).map((row) => text(row.id));

      const update = db.prepare(
        `UPDATE workflow_effect_outbox
         SET status = 'leased', lease_owner = ?, lease_expires_at = ?, attempts = attempts + 1,
             updated_at = ?
         WHERE id = ?`,
      );
      for (const id of ids) update.run(input.owner, leaseExpiresAt, at, id);
      return ids
        .map((id) => getEffect(id))
        .filter((record): record is OutboxEffectRecord => record !== undefined);
    });

  /**
   * Authority to report on an effect. Reporting an outcome is a claim about work
   * that was actually performed, so it requires a live lease: the effect must be
   * leased, leased to THIS caller, and the lease must not have expired.
   *
   * The expiry check matters as much as the owner check. Once a lease lapses the
   * effect is reclaimable — `claimEffects` hands it to whoever asks next — so a
   * slow worker returning after its lease elapsed may be reporting on work that
   * has since been redone by someone else. Its report is refused rather than
   * silently overwriting the current holder's outcome. Expiry is evaluated with
   * the same boundary the claim query uses (`lease_expires_at <= now` is
   * reclaimable), so a lease is never simultaneously reclaimable and reportable.
   */
  const leaseAuthority = (
    existing: OutboxEffectRecord,
    owner: string,
    at: string,
  ): { outcome: "lease_lost" | "not_leased"; effect: OutboxEffectRecord } | undefined => {
    if (existing.status !== "leased") return { outcome: "not_leased", effect: existing };
    if (existing.leaseOwner !== owner) return { outcome: "lease_lost", effect: existing };
    if (!existing.leaseExpiresAt) return { outcome: "lease_lost", effect: existing };
    if (Date.parse(at) >= Date.parse(existing.leaseExpiresAt)) {
      return { outcome: "lease_lost", effect: existing };
    }
    return undefined;
  };

  /**
   * Mark a leased effect done. Idempotent: completing an already-completed
   * effect reports that and leaves the original completion instant intact, so a
   * worker that crashes after its side effect can safely retry the bookkeeping.
   */
  const completeEffect = (effectId: string, owner: string, at = now()): EffectCompletionOutcome =>
    transact(() => {
      const existing = getEffect(effectId);
      if (!existing) return { outcome: "unknown" } as EffectCompletionOutcome;
      if (existing.status === "completed") {
        return { outcome: "already_completed", effect: existing } as EffectCompletionOutcome;
      }
      const refusal = leaseAuthority(existing, owner, at);
      if (refusal) return refusal as EffectCompletionOutcome;
      db.prepare(
        `UPDATE workflow_effect_outbox
         SET status = 'completed', lease_owner = NULL, lease_expires_at = NULL,
             completed_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(at, at, effectId);
      const effect = getEffect(effectId);
      return { outcome: "completed", effect: effect ?? existing } as EffectCompletionOutcome;
    });

  /** Release a lease after a failed attempt, retrying until the budget is spent. */
  const failEffect = (
    effectId: string,
    owner: string,
    error: string,
    options?: { at?: string; retryDelayMs?: number },
  ): EffectReleaseOutcome =>
    transact(() => {
      const at = options?.at ?? now();
      const existing = getEffect(effectId);
      if (!existing) return { outcome: "unknown" } as EffectReleaseOutcome;
      if (existing.status === "completed") {
        return { outcome: "already_completed", effect: existing } as EffectReleaseOutcome;
      }
      const refusal = leaseAuthority(existing, owner, at);
      if (refusal) return refusal as EffectReleaseOutcome;
      const exhausted = existing.attempts >= maxEffectAttempts;
      const availableAt = new Date(Date.parse(at) + (options?.retryDelayMs ?? 0)).toISOString();
      db.prepare(
        `UPDATE workflow_effect_outbox
         SET status = ?, lease_owner = NULL, lease_expires_at = NULL, available_at = ?,
             last_error = ?, updated_at = ?
         WHERE id = ?`,
      ).run(exhausted ? "failed" : "pending", availableAt, error, at, effectId);
      const effect = getEffect(effectId) ?? existing;
      return {
        outcome: exhausted ? "exhausted" : "retry_scheduled",
        effect,
      } as EffectReleaseOutcome;
    });

  /**
   * Rebuild a run from its durable journal and compare it with the stored
   * projection. A mismatch is a diagnostic the caller must act on; this never
   * repairs the projection, because a silent repair would hide the defect that
   * caused the divergence.
   */
  const replayRun = (runId: string): ReplayAudit => {
    const stored = requireRun(runId);
    const definition = requireDefinition(
      stored.procedureId,
      stored.procedureVersion,
      stored.procedureDigest,
    ).definition;
    const journal = listSignals(runId);
    const openingHeadSha = text(
      (
        db
          .prepare(`SELECT opening_head_sha FROM workflow_procedure_runs WHERE id = ?`)
          .get(runId) as Record<string, unknown>
      ).opening_head_sha,
    );

    const opening = start(definition, {
      runId: stored.id,
      workstreamId: stored.workstreamId,
      subject: stored.subject,
      headSha: openingHeadSha,
      startedAt: stored.createdAt,
    });
    let replayed = opening.run;
    const replayedEffects = [...opening.effects];
    for (const entry of journal) {
      const reduction = reduce(definition, replayed, entry.signal);
      replayed = reduction.run;
      replayedEffects.push(...reduction.effects);
    }

    const differences: string[] = [];
    const compare = (field: string, left: unknown, right: unknown) => {
      if (canonicalWorkflowJson(left) !== canonicalWorkflowJson(right)) differences.push(field);
    };
    compare("status", stored.status, replayed.status);
    compare("headSha", stored.headSha, replayed.headSha);
    compare("revision", stored.revision, replayed.revision);
    compare("terminalReason", stored.terminalReason, replayed.terminalReason);
    compare("steps", stored.steps, replayed.steps);
    compare("evidence", stored.evidence, replayed.evidence);
    compare("decisions", stored.decisions, replayed.decisions);
    compare("appliedSignalKeys", stored.appliedSignalKeys, replayed.appliedSignalKeys);

    const replayedEffectIds = [...new Set(replayedEffects.map(workflowEffectId))].sort();
    const storedEffectIds = listEffects({ runId })
      .map((record) => record.id)
      .sort();
    if (canonicalWorkflowJson(storedEffectIds) !== canonicalWorkflowJson(replayedEffectIds)) {
      differences.push("effects");
    }

    return {
      runId,
      matches: differences.length === 0,
      signalCount: journal.length,
      stored,
      replayed,
      differences,
      storedEffectIds,
      replayedEffectIds,
    };
  };

  return {
    registerProcedureDefinition,
    getProcedureDefinition: readDefinition,
    listProcedureDefinitions,
    createWorkflowDraft,
    getWorkflow: readWorkflowRecord,
    listWorkflows: listWorkflowRecords,
    getWorkflowDraft: readWorkflowDraft,
    mutateWorkflowDraft,
    undoLatestWorkflowDraftMutation,
    listWorkflowDraftMutations,
    activateWorkflowDraft,
    rollbackWorkflow,
    getWorkflowVersion: readWorkflowVersion,
    listWorkflowVersions,
    compileWorkflowDraft,
    listHandlerLibraryVersions: handlerAuthoring.listLibrary,
    publishWorkflowHandler,
    copyLibraryHandler,
    localizeWorkflowHandler,
    getWorkflowVersionSource: handlerAuthoring.getSource,
    listOwnedHandlers: handlerAuthoring.listOwned,
    listWorkflowVersionSelections,
    startProcedure,
    deliverSignal,
    getRun,
    listRuns,
    getWorkstream,
    listWorkstreams,
    listSignals,
    listEffects,
    getEffect,
    claimEffect,
    claimEffects,
    completeEffect,
    failEffect,
    replayRun,
  };
}

export type WorkflowStore = ReturnType<typeof createWorkflowStore>;

/** Definitions the daemon publishes at startup. Registration is idempotent. */
export const DURABLE_WORKFLOW_PROCEDURES: readonly ProcedureDefinition[] = [PR_READINESS_PROCEDURE];
