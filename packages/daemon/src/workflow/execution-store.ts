import { WORKFLOW_SCRIPT_RUNTIME_RECONCILER } from "./script-runtime-recovery-contract";
import { createHash } from "node:crypto";
import { assertDesktopWritable } from "../desktop-maintenance";
import {
  canonicalWorkflowJson,
  validateWorkflowJsonValue as validateSharedWorkflowJsonValue,
  workflowEffectiveDependencies,
  type WorkflowActionResult,
  type WorkflowActor,
  type WorkflowAgentOutcome,
  type WorkflowRuntimeStep,
  type WorkflowDecisionOutcome,
  type WorkflowEffect,
  type WorkflowEffectRecord,
  type WorkflowExecutableDocument,
  type WorkflowExecutionArtifact,
  type WorkflowExecutionAttempt,
  type WorkflowExecutionDecision,
  type WorkflowExecutionEvidence,
  type WorkflowExecutionFailure,
  type WorkflowExecutionRecoveryEvent,
  type WorkflowExecutionRecoveryReceipt,
  type WorkflowExecutionRun,
  type WorkflowExecutionRunStatus,
  type WorkflowExecutionStep,
  type WorkflowExecutionVersionSnapshot,
  type WorkflowResolvedExecutionSnapshot,
  type WorkflowResolvedActionSnapshot,
  type WorkflowCapabilityRetrySafety,
  type WorkflowPrimitiveApproval,
} from "@agent-canvas/shared";
import { stableId } from "../system/ids";
import { isWorkflowSchemaV4Marker } from "../../../shared/src/workflow-branch-join-contract";
const hasGuardedGraph = (document: WorkflowExecutionVersionSnapshot["executable"]) =>
  isWorkflowSchemaV4Marker(document) || document.documentSchemaVersion === 5;
import {
  createWorkflowBranchJoinExecutionAdapter,
  type WorkflowBranchJoinExecutionAdapter,
} from "./branch-join-execution-adapter";
import { createWorkflowBranchJoinExecutionCoordinator } from "./branch-join-execution-coordinator";
import {
  workflowExecutionAdmissionIssue,
  type WorkflowInvocationRuntimeAdmission,
} from "./runtime-admission";

type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
};

export type WorkflowExecutionDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
};

export type WorkflowControlRecoveryRun = Pick<WorkflowExecutionRun, "id" | "status"> & {
  invocationRoot: boolean;
  steps: Array<Pick<WorkflowExecutionStep, "stepId" | "status">>;
};

export type WorkflowExecutionStoreErrorCode =
  | "run_exists"
  | "run_unknown"
  | "run_terminal"
  | "decision_unknown"
  | "decision_resolved"
  | "decision_invalid"
  | "outcome_invalid"
  | "outcome_conflict"
  | "recovery_invalid"
  | "recovery_conflict"
  | "recovery_unsupported";

export class WorkflowExecutionStoreError extends Error {
  readonly code: WorkflowExecutionStoreErrorCode;

  constructor(code: WorkflowExecutionStoreErrorCode, message: string) {
    super(message);
    this.name = "WorkflowExecutionStoreError";
    this.code = code;
  }
}

export type WorkflowExecutionRunTransactionCandidate = {
  runId: string;
  versionSnapshot: WorkflowExecutionVersionSnapshot;
  /** Present for scheduler starts; optional for legacy guard-only callers. */
  resolvedExecutions?: Readonly<Record<string, WorkflowResolvedExecutionSnapshot>>;
  /** Present for scheduler starts; optional for legacy guard-only callers. */
  resolvedActions?: Readonly<Record<string, WorkflowResolvedActionSnapshot>>;
  inputs: Readonly<Record<string, unknown>>;
  startedBy: WorkflowActor;
  triggerProvenance?: Record<string, unknown>;
};

export type WorkflowExecutionRunTransactionPrecondition = (
  candidate: WorkflowExecutionRunTransactionCandidate,
) => unknown;

export type WorkflowExecutionRunTransactionPostcondition = (
  candidate: WorkflowExecutionRunTransactionCandidate,
) => unknown;

export type CreateWorkflowExecutionRunInput = {
  runId: string;
  versionSnapshot: WorkflowExecutionVersionSnapshot;
  resolvedExecutions: Readonly<Record<string, WorkflowResolvedExecutionSnapshot>>;
  /** Required by the scheduler; optional only for pre-0051 compatibility callers. */
  resolvedActions?: Readonly<Record<string, WorkflowResolvedActionSnapshot>>;
  inputs: Record<string, unknown>;
  startedBy: WorkflowActor;
  createdAt: string;
  /** Trusted synchronous guard executed inside the run INSERT transaction. */
  transactionPrecondition?: WorkflowExecutionRunTransactionPrecondition;
  /** Trusted synchronous attachment executed after the exact run and step rows exist. */
  transactionPostcondition?: WorkflowExecutionRunTransactionPostcondition;
  /** Set only by a trusted external-trigger start adapter after its claim guard passes. */
  triggerProvenance?: Record<string, unknown>;
  /** Opaque daemon-only capability for the invocation runtime's schema-v3 path. */
  runtimeAdmission?: WorkflowInvocationRuntimeAdmission;
};

export type WorkflowInvocationTransactionOutcome =
  | { status: "pending" }
  | { status: "unknown_completion"; reason: string }
  | { status: "succeeded"; outputs: Readonly<Record<string, unknown>> }
  | { status: "failed"; error: string }
  | { status: "child_cancelled"; error: string };

export type ApplyWorkflowInvocationOutcomeInput = {
  runId: string;
  stepId: string;
  observedAt: string;
  /** Runs inside the same transaction as the parent-step projection update. */
  transactionReconcile: () => WorkflowInvocationTransactionOutcome;
};

export type WorkflowInvocationOutcomeApplication = {
  run: WorkflowExecutionRun;
  applied: boolean;
  reason?: "pending" | "unknown_completion" | "duplicate" | "cancelled";
};

export type ApplyWorkflowControlStepTransitionInput = {
  controllerKind: "repeat" | "external_wait";
  runId: string;
  stepId: string;
  disposition: "succeed" | "fail" | "needs_attention";
  observedAt: string;
  outputs?: Readonly<Record<string, unknown>>;
  reason?: string;
};

export type WorkflowControlStepTransitionApplication = {
  run: WorkflowExecutionRun;
  applied: boolean;
  reason?: "cancelled";
};

export type RespondWorkflowExecutionDecisionInput = {
  runId: string;
  decisionId: string;
  outcomeId: string;
  response: Record<string, unknown>;
  actor: WorkflowActor;
  reason?: string;
  resolvedAt: string;
};

export type ApplyWorkflowActionOutcomeInput = {
  runId: string;
  stepId: string;
  attempt: number;
  attemptFence: string;
  effectId: string;
  resultDigest: string;
  result: WorkflowActionResult;
  observedAt: string;
};

export type WorkflowOutcomeApplication = {
  run: WorkflowExecutionRun;
  applied: boolean;
  reason?: "duplicate" | "stale_attempt" | "cancelled";
};

export type WorkflowExecutionRecoveryTarget = {
  runId: string;
  stepId: string;
  attempt: number;
  attemptFence: string;
  effectId: string;
  idempotencyKey: string;
  actor: WorkflowActor;
  reason: string;
  at: string;
};

export type WorkflowExecutionRecoveryApplication = {
  run: WorkflowExecutionRun;
  event: WorkflowExecutionRecoveryEvent;
};

export type WorkflowExecutionReconciliationResult =
  | { outcome: "still_unknown" | "confirmed_not_started" }
  | {
      outcome: "confirmed_failed";
      failure: WorkflowExecutionFailure;
    }
  | {
      outcome: "confirmed_succeeded";
      resultDigest: string;
      result: WorkflowActionResult | WorkflowAgentOutcome["result"];
    };

export type WorkflowExecutionDispatch = {
  run: WorkflowExecutionRun;
  step: WorkflowExecutionStep;
  attempt: WorkflowExecutionAttempt;
  effect: WorkflowEffectRecord;
  definition: WorkflowRuntimeStep;
};

export type WorkflowExecutionCancellationTarget = {
  executionId: string;
  attemptFence: string;
};

export type WorkflowBranchJoinExecutionStepProjection = {
  stepId: string;
  ordinal: number;
  kind: string;
  status: WorkflowExecutionStep["status"];
  outputs: Readonly<Record<string, unknown>>;
  completedAt?: string;
  completionOrder?: number;
  summary?: string;
};

export type WorkflowBranchJoinDecisionProjection = {
  stepId: string;
  status: "open" | "resolved" | "cancelled";
  selectedOutcomeId?: string;
};

export type WorkflowBranchJoinExecutionTransaction = {
  runId: string;
  workflowId: string;
  workflowVersion: number;
  workflowDigest: string;
  runStatus: WorkflowExecutionRunStatus;
  cancelledAt?: string;
  inputs: Readonly<Record<string, unknown>>;
  versionSnapshot: unknown;
  readStep(stepId: string): WorkflowBranchJoinExecutionStepProjection | undefined;
  readDecision(stepId: string): WorkflowBranchJoinDecisionProjection | undefined;
  resumeCoordinatorStep(stepId: string, at: string): boolean;
  transitionPendingStep(input: {
    stepId: string;
    status: "succeeded" | "failed" | "skipped" | "needs_attention";
    summary?: string;
    error?: string;
    outputs?: Readonly<Record<string, unknown>>;
    at: string;
  }): WorkflowBranchJoinExecutionStepProjection;
};

function text(value: unknown): string {
  return String(value);
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseJson<T>(value: unknown): T {
  return JSON.parse(text(value)) as T;
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

function assertSynchronousTransactionHook(result: unknown, label: string): void {
  if (
    (typeof result === "object" && result !== null && "then" in result) ||
    (typeof result === "function" && "then" in result)
  ) {
    throw new WorkflowExecutionStoreError(
      "outcome_invalid",
      `Workflow run transaction ${label} must be synchronous.`,
    );
  }
}

function isTerminalRun(status: WorkflowExecutionRunStatus) {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

function isTerminalStep(status: WorkflowExecutionStep["status"]) {
  return (
    status === "succeeded" || status === "failed" || status === "cancelled" || status === "skipped"
  );
}

function runRow(
  row: Record<string, unknown>,
): Omit<WorkflowExecutionRun, "steps" | "attempts" | "decisions" | "evidence" | "artifacts"> {
  return {
    id: text(row.id),
    workflowId: text(row.workflow_id),
    workflowVersion: Number(row.workflow_version),
    workflowDigest: text(row.workflow_digest),
    status: text(row.status) as WorkflowExecutionRunStatus,
    versionSnapshot: parseJson<WorkflowExecutionVersionSnapshot>(row.version_snapshot_json),
    resolvedExecutions: parseJson<Record<string, WorkflowResolvedExecutionSnapshot>>(
      row.resolved_executions_json,
    ),
    resolvedActions: row.resolved_action_executions_json
      ? parseJson<Record<string, WorkflowResolvedActionSnapshot>>(
          row.resolved_action_executions_json,
        )
      : {},
    inputs: parseJson<Record<string, unknown>>(row.inputs_json),
    outputs: parseJson<Record<string, unknown>>(row.outputs_json),
    startedBy: parseJson<WorkflowActor>(row.started_by_json),
    ...(row.trigger_provenance_json
      ? { triggerProvenance: parseJson<Record<string, unknown>>(row.trigger_provenance_json) }
      : {}),
    createdAt: text(row.created_at),
    updatedAt: text(row.updated_at),
    ...(optionalText(row.completed_at) ? { completedAt: text(row.completed_at) } : {}),
    ...(optionalText(row.cancelled_at) ? { cancelledAt: text(row.cancelled_at) } : {}),
    ...(optionalText(row.cancellation_reason)
      ? { cancellationReason: text(row.cancellation_reason) }
      : {}),
    ...(row.cancelled_by_json
      ? { cancelledBy: parseJson<WorkflowActor>(row.cancelled_by_json) }
      : {}),
  };
}

function stepRow(row: Record<string, unknown>): WorkflowExecutionStep {
  return {
    runId: text(row.run_id),
    stepId: text(row.step_id),
    kind: text(row.kind) as WorkflowExecutionStep["kind"],
    status: text(row.status) as WorkflowExecutionStep["status"],
    attempt: Number(row.attempt),
    inputs: parseJson<Record<string, unknown>>(row.inputs_json),
    outputs: parseJson<Record<string, unknown>>(row.outputs_json),
    ...(optionalText(row.summary) ? { summary: text(row.summary) } : {}),
    ...(optionalText(row.error) ? { error: text(row.error) } : {}),
    ...(optionalText(row.started_at) ? { startedAt: text(row.started_at) } : {}),
    ...(optionalText(row.completed_at) ? { completedAt: text(row.completed_at) } : {}),
    updatedAt: text(row.updated_at),
  };
}

function attemptRow(row: Record<string, unknown>): WorkflowExecutionAttempt {
  return {
    id: text(row.id),
    runId: text(row.run_id),
    stepId: text(row.step_id),
    attempt: Number(row.attempt),
    ...(optionalText(row.attempt_fence) ? { attemptFence: text(row.attempt_fence) } : {}),
    effectId: text(row.effect_id),
    status: text(row.status) as WorkflowExecutionAttempt["status"],
    ...(row.execution_json
      ? { execution: parseJson<WorkflowResolvedExecutionSnapshot>(row.execution_json) }
      : {}),
    ...(optionalText(row.executor_id) ? { executorId: text(row.executor_id) } : {}),
    ...(optionalText(row.result_digest) ? { resultDigest: text(row.result_digest) } : {}),
    ...(row.result_json
      ? { result: parseJson<WorkflowExecutionAttempt["result"]>(row.result_json) }
      : {}),
    ...(row.failure_json ? { failure: parseJson<WorkflowExecutionFailure>(row.failure_json) } : {}),
    ...(optionalText(row.error) ? { error: text(row.error) } : {}),
    startedAt: text(row.started_at),
    updatedAt: text(row.updated_at),
    ...(optionalText(row.completed_at) ? { completedAt: text(row.completed_at) } : {}),
  };
}

function recoveryEventRow(row: Record<string, unknown>): WorkflowExecutionRecoveryEvent {
  return {
    id: text(row.id),
    idempotencyKey: text(row.idempotency_key),
    requestDigest: text(row.request_digest),
    runId: text(row.run_id),
    stepId: text(row.step_id),
    attemptId: text(row.attempt_id),
    attempt: Number(row.attempt),
    effectId: text(row.effect_id),
    expectedAttemptFence: text(row.expected_attempt_fence),
    action: text(row.action) as WorkflowExecutionRecoveryEvent["action"],
    outcome: text(row.outcome) as WorkflowExecutionRecoveryEvent["outcome"],
    actor: parseJson<WorkflowActor>(row.actor_json),
    reason: text(row.reason),
    ...(row.receipt_json
      ? { receipt: parseJson<WorkflowExecutionRecoveryReceipt>(row.receipt_json) }
      : {}),
    ...(optionalText(row.receipt_digest) ? { receiptDigest: text(row.receipt_digest) } : {}),
    createdAt: text(row.created_at),
  };
}

function decisionRow(row: Record<string, unknown>): WorkflowExecutionDecision {
  return {
    id: text(row.id),
    runId: text(row.run_id),
    stepId: text(row.step_id),
    status: text(row.status) as WorkflowExecutionDecision["status"],
    question: text(row.question),
    inputSchema: parseJson<Record<string, unknown>>(row.input_schema_json),
    outcomes: parseJson<WorkflowDecisionOutcome[]>(row.outcomes_json),
    ...(optionalText(row.selected_outcome_id)
      ? { selectedOutcomeId: text(row.selected_outcome_id) }
      : {}),
    ...(row.response_json
      ? { response: parseJson<Record<string, unknown>>(row.response_json) }
      : {}),
    ...(row.decided_by_json ? { decidedBy: parseJson<WorkflowActor>(row.decided_by_json) } : {}),
    ...(optionalText(row.reason) ? { reason: text(row.reason) } : {}),
    requestedAt: text(row.requested_at),
    ...(optionalText(row.resolved_at) ? { resolvedAt: text(row.resolved_at) } : {}),
  };
}

function evidenceRow(row: Record<string, unknown>): WorkflowExecutionEvidence {
  return {
    id: text(row.id),
    runId: text(row.run_id),
    stepId: text(row.step_id),
    ...(row.attempt === null || row.attempt === undefined ? {} : { attempt: Number(row.attempt) }),
    kind: text(row.kind),
    state: text(row.state) as WorkflowExecutionEvidence["state"],
    value: parseJson<Record<string, unknown>>(row.value_json),
    applicability: parseJson<WorkflowExecutionEvidence["applicability"]>(row.applicability_json),
    observedAt: text(row.observed_at),
    ...(optionalText(row.invalidated_at) ? { invalidatedAt: text(row.invalidated_at) } : {}),
    ...(optionalText(row.invalidation_reason)
      ? { invalidationReason: text(row.invalidation_reason) }
      : {}),
  };
}

function artifactRow(row: Record<string, unknown>): WorkflowExecutionArtifact {
  return {
    id: text(row.id),
    runId: text(row.run_id),
    stepId: text(row.step_id),
    ...(row.attempt === null || row.attempt === undefined ? {} : { attempt: Number(row.attempt) }),
    kind: text(row.kind) as WorkflowExecutionArtifact["kind"],
    name: text(row.name),
    ...(optionalText(row.media_type) ? { mediaType: text(row.media_type) } : {}),
    ...(optionalText(row.uri) ? { uri: text(row.uri) } : {}),
    ...(optionalText(row.content) ? { content: text(row.content) } : {}),
    digest: text(row.digest),
    applicability: parseJson<WorkflowExecutionArtifact["applicability"]>(row.applicability_json),
    createdAt: text(row.created_at),
  };
}

function outboxRow(row: Record<string, unknown>): WorkflowEffectRecord {
  return {
    id: text(row.id),
    runId: text(row.run_id),
    ...(optionalText(row.step_id) ? { stepId: text(row.step_id) } : {}),
    effect: parseJson<WorkflowEffect>(row.effect_json),
    status: text(row.status) as WorkflowEffectRecord["status"],
    attempts: Number(row.attempts),
    ...(optionalText(row.lease_owner) ? { leaseOwner: text(row.lease_owner) } : {}),
    ...(optionalText(row.lease_expires_at) ? { leaseExpiresAt: text(row.lease_expires_at) } : {}),
    availableAt: text(row.available_at),
    ...(optionalText(row.last_error) ? { lastError: text(row.last_error) } : {}),
    enqueuedAt: text(row.enqueued_at),
    updatedAt: text(row.updated_at),
    ...(optionalText(row.completed_at) ? { completedAt: text(row.completed_at) } : {}),
  };
}

function assertActor(actor: WorkflowActor) {
  if (!actor.id.trim() || !["human", "agent", "system"].includes(actor.kind)) {
    throw new WorkflowExecutionStoreError("outcome_invalid", "A named workflow actor is required.");
  }
}

function validateWorkflowJsonValue(schema: Record<string, unknown>, value: unknown, path: string) {
  return validateSharedWorkflowJsonValue(schema, value, path).map((issue) => issue.message);
}

function equalJson(left: unknown, right: unknown) {
  return canonicalWorkflowJson(left) === canonicalWorkflowJson(right);
}

const FAILURE_CLASSES = new Set<WorkflowExecutionFailure["class"]>([
  "known_transient",
  "known_terminal",
  "invalid_result",
  "unknown_completion",
  "missing_dependency",
  "missing_credential",
]);

const DEPENDENCY_KINDS = new Set<NonNullable<WorkflowExecutionFailure["dependency"]>["kind"]>([
  "capability",
  "skill",
  "mcp",
  "profile",
  "provider",
  "credential",
]);

const RECOVERY_PAUSE_FAILURE_CLASSES = new Set<WorkflowExecutionFailure["class"]>([
  "unknown_completion",
  "missing_dependency",
  "missing_credential",
  "invalid_result",
]);

function boundedFailureText(value: unknown, fallback: string, maxLength: number) {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim();
  return normalized ? normalized.slice(0, maxLength) : fallback;
}

function assertRecoveryReceipt(
  receipt: WorkflowExecutionRecoveryReceipt,
  expectedKind: WorkflowExecutionRecoveryReceipt["kind"],
) {
  if (
    receipt.kind !== expectedKind ||
    !receipt.source.trim() ||
    receipt.source.length > 500 ||
    !receipt.reference.trim() ||
    receipt.reference.length > 500 ||
    !/^[a-f0-9]{64}$/u.test(receipt.digest) ||
    !Number.isFinite(Date.parse(receipt.observedAt))
  ) {
    throw new WorkflowExecutionStoreError(
      "recovery_invalid",
      `A sanitized authoritative ${expectedKind} receipt is required.`,
    );
  }
}

function normalizedFailure(
  result: WorkflowActionResult | WorkflowAgentOutcome["result"],
  reportedFailure?: WorkflowExecutionFailure,
): WorkflowExecutionFailure {
  const unknownCompletion = "status" in result && result.status === "unknown_completion";
  const raw = reportedFailure;
  const requestedClass = raw?.class;
  let failureClass: WorkflowExecutionFailure["class"] =
    !unknownCompletion && requestedClass && FAILURE_CLASSES.has(requestedClass)
      ? requestedClass
      : unknownCompletion
        ? "unknown_completion"
        : "known_terminal";
  const rawDependency = raw?.dependency;
  const dependency =
    rawDependency &&
    DEPENDENCY_KINDS.has(rawDependency.kind) &&
    typeof rawDependency.id === "string" &&
    rawDependency.id.trim()
      ? {
          kind: rawDependency.kind,
          id: rawDependency.id.trim().slice(0, 500),
          ...(typeof rawDependency.version === "string" && rawDependency.version.trim()
            ? { version: rawDependency.version.trim().slice(0, 500) }
            : {}),
          ...(typeof rawDependency.digest === "string" && rawDependency.digest.trim()
            ? { digest: rawDependency.digest.trim().slice(0, 500) }
            : {}),
          ...(Array.isArray(rawDependency.scopes)
            ? {
                scopes: rawDependency.scopes.flatMap((scope) => {
                  if (typeof scope !== "string" || !scope.trim()) return [];
                  return [scope.trim().slice(0, 500)];
                }),
              }
            : {}),
        }
      : undefined;
  if (
    (failureClass === "missing_dependency" || failureClass === "missing_credential") &&
    !dependency
  ) {
    failureClass = "known_terminal";
  }
  return {
    class: failureClass,
    code: boundedFailureText(raw?.code, "unclassified_failure", 500),
    message: boundedFailureText(
      raw?.message ?? result.error ?? result.summary,
      "Step failed.",
      8_000,
    ),
    evidence: Array.isArray(raw?.evidence)
      ? raw.evidence.flatMap((item) => {
          if (
            typeof item?.kind !== "string" ||
            !item.kind.trim() ||
            typeof item.id !== "string" ||
            !item.id.trim()
          ) {
            return [];
          }
          return [
            {
              kind: item.kind.trim().slice(0, 500),
              id: item.id.trim().slice(0, 500),
              ...(typeof item.digest === "string" && item.digest.trim()
                ? { digest: item.digest.trim().slice(0, 500) }
                : {}),
            },
          ];
        })
      : [],
    ...(dependency ? { dependency } : {}),
  };
}

function retrySafetyForStep(
  run: WorkflowExecutionRun,
  definition: WorkflowRuntimeStep,
): WorkflowCapabilityRetrySafety {
  if (definition.kind === "action") {
    return run.resolvedActions[definition.id]?.capability.recovery?.retrySafety ?? "never";
  }
  if (definition.kind !== "agent") return "never";
  const capabilities = run.resolvedExecutions[definition.id]?.capabilities;
  if (!capabilities?.length) return "never";
  const policies = capabilities.map((capability) => capability.recovery?.retrySafety ?? "never");
  if (policies.every((policy) => policy === "automatic_safe")) return "automatic_safe";
  if (policies.every((policy) => policy !== "never")) return "manual_only";
  return "never";
}

function reconcilerForStep(run: WorkflowExecutionRun, definition: WorkflowRuntimeStep) {
  if (definition.kind === "script") return WORKFLOW_SCRIPT_RUNTIME_RECONCILER;
  if (definition.kind === "action") {
    const policy = run.resolvedActions[definition.id]?.capability.recovery?.reconciliation;
    return policy?.kind === "registered"
      ? { id: policy.reconcilerId, version: policy.version }
      : undefined;
  }
  if (definition.kind !== "agent") return undefined;
  const capabilities = run.resolvedExecutions[definition.id]?.capabilities;
  if (!capabilities?.length) return undefined;
  const registrations = capabilities.map((capability) => capability.recovery?.reconciliation);
  const first = registrations[0];
  if (
    first?.kind !== "registered" ||
    !registrations.every(
      (registration) =>
        registration?.kind === "registered" &&
        registration.reconcilerId === first.reconcilerId &&
        registration.version === first.version,
    )
  ) {
    return undefined;
  }
  return { id: first.reconcilerId, version: first.version };
}

export function createWorkflowExecutionStore({
  db,
  now = () => new Date().toISOString(),
  newId,
}: {
  db: WorkflowExecutionDatabase;
  now?: () => string;
  newId: () => string;
}) {
  const transact = <T>(work: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  const getRun = (runId: string): WorkflowExecutionRun | undefined => {
    const row = db.prepare("SELECT * FROM workflow_execution_runs WHERE id = ?").get(runId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    const steps = db
      .prepare("SELECT * FROM workflow_execution_steps WHERE run_id = ? ORDER BY ordinal")
      .all(runId) as Record<string, unknown>[];
    const attempts = db
      .prepare("SELECT * FROM workflow_execution_attempts WHERE run_id = ? ORDER BY started_at, id")
      .all(runId) as Record<string, unknown>[];
    const decisions = db
      .prepare(
        "SELECT * FROM workflow_execution_decisions WHERE run_id = ? ORDER BY requested_at, id",
      )
      .all(runId) as Record<string, unknown>[];
    const evidence = db
      .prepare(
        "SELECT * FROM workflow_execution_evidence WHERE run_id = ? ORDER BY observed_at, id",
      )
      .all(runId) as Record<string, unknown>[];
    const artifacts = db
      .prepare(
        "SELECT * FROM workflow_execution_artifacts WHERE run_id = ? ORDER BY created_at, id",
      )
      .all(runId) as Record<string, unknown>[];
    const run = runRow(row);
    const projectedDecisions = decisions.map(decisionRow);
    if (run.versionSnapshot.executable.documentSchemaVersion === 5) {
      const stored = db
        .prepare(
          "SELECT approval.record_json,instance.phase FROM workflow_primitive_approvals approval JOIN workflow_primitive_instances instance ON instance.run_id=approval.run_id WHERE approval.run_id=?",
        )
        .get(runId) as { record_json: string; phase: string } | undefined;
      const loop = run.versionSnapshot.executable.steps.find((step) => step.kind === "event_loop");
      if (stored && loop) {
        const item = JSON.parse(stored.record_json) as WorkflowPrimitiveApproval;
        projectedDecisions.push({
          id: item.id,
          runId,
          stepId: loop.id,
          status:
            item.status === "approved"
              ? "resolved"
              : item.status === "cancelled" ||
                  stored.phase === "paused" ||
                  ["failed", "cancelled"].includes(run.status)
                ? "cancelled"
                : "open",
          question: item.question,
          inputSchema: { type: "object", additionalProperties: false },
          outcomes: [
            {
              id: "approve",
              label: "Approve current plan",
              response: "approve",
              runOutcome: "continue",
            },
          ],
          requestedAt: item.createdAt ?? run.createdAt,
          ...(item.status === "approved"
            ? {
                selectedOutcomeId: "approve",
                decidedBy: item.decidedBy,
                resolvedAt: item.updatedAt,
              }
            : {}),
          snapshotApproval: {
            revision: item.revision,
            snapshotDigest: item.snapshotDigest,
            refreshing: item.status === "refreshing",
          },
        });
      }
    }
    return {
      ...run,
      steps: steps.map(stepRow),
      attempts: attempts.map(attemptRow),
      decisions: projectedDecisions,
      evidence: evidence.map(evidenceRow),
      artifacts: artifacts.map(artifactRow),
    };
  };

  const requireRun = (runId: string) => {
    const run = getRun(runId);
    if (!run)
      throw new WorkflowExecutionStoreError("run_unknown", `Unknown workflow run: ${runId}`);
    return run;
  };

  /**
   * Narrow synchronous seam for schema-v4 branch/join coordination. Selection writes made by the
   * callback share this transaction with branch/join step projection changes.
   */
  const inBranchJoinTransaction = <T>(
    runId: string,
    work: (transaction: WorkflowBranchJoinExecutionTransaction) => T,
  ): T => {
    const run = requireRun(runId);
    const readStep = (stepId: string): WorkflowBranchJoinExecutionStepProjection | undefined => {
      const row = db
        .prepare(
          `SELECT s.step_id, s.ordinal, s.kind, s.status, s.outputs_json, s.completed_at, s.summary,
                    c.completion_order
             FROM workflow_execution_steps s
             LEFT JOIN workflow_step_completion_orders c
               ON c.run_id = s.run_id AND c.step_id = s.step_id
             WHERE s.run_id = ? AND s.step_id = ?`,
        )
        .get(runId, stepId) as Record<string, unknown> | undefined;
      if (!row) return undefined;
      return {
        stepId: text(row.step_id),
        ordinal: Number(row.ordinal),
        kind: text(row.kind),
        status: text(row.status) as WorkflowExecutionStep["status"],
        outputs: parseJson<Record<string, unknown>>(row.outputs_json),
        ...(optionalText(row.summary) ? { summary: text(row.summary) } : {}),
        ...(optionalText(row.completed_at) ? { completedAt: text(row.completed_at) } : {}),
        ...(row.completion_order === null || row.completion_order === undefined
          ? {}
          : { completionOrder: Number(row.completion_order) }),
      };
    };
    const readDecision = (stepId: string): WorkflowBranchJoinDecisionProjection | undefined => {
      const row = db
        .prepare(
          `SELECT step_id, status, selected_outcome_id
             FROM workflow_execution_decisions WHERE run_id = ? AND step_id = ?`,
        )
        .get(runId, stepId) as Record<string, unknown> | undefined;
      if (!row) return undefined;
      return {
        stepId: text(row.step_id),
        status: text(row.status) as WorkflowBranchJoinDecisionProjection["status"],
        ...(optionalText(row.selected_outcome_id)
          ? { selectedOutcomeId: text(row.selected_outcome_id) }
          : {}),
      };
    };
    const transitionPendingStep: WorkflowBranchJoinExecutionTransaction["transitionPendingStep"] = (
      input,
    ) => {
      const current = readStep(input.stepId);
      if (!current) {
        throw new WorkflowExecutionStoreError(
          "outcome_invalid",
          `Unknown workflow step: ${input.stepId}`,
        );
      }
      if (current.status === input.status) return current;
      if (current.status !== "pending") {
        throw new WorkflowExecutionStoreError(
          "outcome_conflict",
          `Workflow step ${input.stepId} is already ${current.status}.`,
        );
      }
      const terminalAt = input.status === "needs_attention" ? null : input.at;
      db.prepare(
        `UPDATE workflow_execution_steps
             SET status = ?, outputs_json = ?, summary = ?, error = ?,
                 started_at = COALESCE(started_at, ?), completed_at = ?, updated_at = ?
             WHERE run_id = ? AND step_id = ? AND status = 'pending'`,
      ).run(
        input.status,
        canonicalWorkflowJson(input.outputs ?? {}),
        input.summary ?? null,
        input.error ?? null,
        terminalAt,
        terminalAt,
        input.at,
        runId,
        input.stepId,
      );
      const updated = readStep(input.stepId);
      if (!updated || updated.status !== input.status) {
        throw new WorkflowExecutionStoreError(
          "outcome_conflict",
          `Workflow step ${input.stepId} changed during branch/join coordination.`,
        );
      }
      return updated;
    };
    const result = work({
      runId,
      workflowId: run.workflowId,
      workflowVersion: run.workflowVersion,
      workflowDigest: run.workflowDigest,
      get runStatus() {
        return requireRun(runId).status;
      },
      ...(run.cancelledAt ? { cancelledAt: run.cancelledAt } : {}),
      inputs: run.inputs,
      versionSnapshot: run.versionSnapshot,
      readStep,
      readDecision,
      resumeCoordinatorStep: (stepId, at) => {
        const updated = db
          .prepare(
            `UPDATE workflow_execution_steps SET status = 'pending', summary = NULL, updated_at = ?
           WHERE run_id = ? AND step_id = ? AND status = 'needs_attention'
             AND summary IN ('branch_join_wait:unknown_completion', 'branch_join_wait:guard_unknown')
             AND started_at IS NULL AND completed_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM workflow_execution_attempts a
               WHERE a.run_id = workflow_execution_steps.run_id AND a.step_id = workflow_execution_steps.step_id)
             AND EXISTS (SELECT 1 FROM workflow_execution_runs r
               WHERE r.id = workflow_execution_steps.run_id AND r.status NOT IN ('cancelled', 'failed', 'succeeded'))
           RETURNING step_id`,
          )
          .get(at, runId, stepId) as { step_id: string } | undefined;
        return updated?.step_id === stepId;
      },
      transitionPendingStep,
    });
    assertSynchronousTransactionHook(result, "branch/join coordination");
    return result;
  };

  const withBranchJoinTransaction = <T>(
    runId: string,
    work: (transaction: WorkflowBranchJoinExecutionTransaction) => T,
  ): T => transact(() => inBranchJoinTransaction(runId, work));

  const listRecoveryEvents = (runId: string): WorkflowExecutionRecoveryEvent[] => {
    requireRun(runId);
    return (
      db
        .prepare(
          `SELECT * FROM workflow_execution_recovery_events
           WHERE run_id = ? ORDER BY created_at, id`,
        )
        .all(runId) as Record<string, unknown>[]
    ).map(recoveryEventRow);
  };

  const recoveryRequestDigest = (
    action: WorkflowExecutionRecoveryEvent["action"],
    input: WorkflowExecutionRecoveryTarget,
  ) =>
    digest({
      action,
      runId: input.runId,
      stepId: input.stepId,
      attempt: input.attempt,
      attemptFence: input.attemptFence,
      effectId: input.effectId,
      actor: input.actor,
      reason: input.reason,
    });

  const existingRecovery = (
    action: WorkflowExecutionRecoveryEvent["action"],
    input: WorkflowExecutionRecoveryTarget,
  ): WorkflowExecutionRecoveryApplication | undefined => {
    const row = db
      .prepare("SELECT * FROM workflow_execution_recovery_events WHERE idempotency_key = ?")
      .get(input.idempotencyKey) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const event = recoveryEventRow(row);
    if (event.requestDigest !== recoveryRequestDigest(action, input)) {
      throw new WorkflowExecutionStoreError(
        "recovery_conflict",
        "Recovery idempotency key was already used for a different command.",
      );
    }
    return { run: requireRun(event.runId), event };
  };

  const getRecoveryApplication = (
    action: WorkflowExecutionRecoveryEvent["action"],
    input: WorkflowExecutionRecoveryTarget,
  ) => existingRecovery(action, input);

  const requireRecoveryTarget = (input: WorkflowExecutionRecoveryTarget) => {
    if (
      !input.idempotencyKey.trim() ||
      input.idempotencyKey.length > 200 ||
      !input.attemptFence.trim() ||
      input.attemptFence.length > 200 ||
      !input.effectId.trim() ||
      input.effectId.length > 200 ||
      !input.reason.trim() ||
      input.reason.length > 4_000 ||
      !Number.isFinite(Date.parse(input.at))
    ) {
      throw new WorkflowExecutionStoreError(
        "recovery_invalid",
        "Recovery command identity, reason, or timestamp is invalid.",
      );
    }
    assertActor(input.actor);
    const run = requireRun(input.runId);
    if (run.status !== "waiting_human") {
      throw new WorkflowExecutionStoreError(
        "recovery_invalid",
        "Recovery commands require an active run paused for human attention.",
      );
    }
    const step = run.steps.find((candidate) => candidate.stepId === input.stepId);
    const attempt = run.attempts.find(
      (candidate) => candidate.stepId === input.stepId && candidate.attempt === input.attempt,
    );
    const latestAttempt = Math.max(
      0,
      ...run.attempts
        .filter((candidate) => candidate.stepId === input.stepId)
        .map((candidate) => candidate.attempt),
    );
    if (
      !step ||
      step.status !== "waiting_human" ||
      !attempt ||
      attempt.attempt !== latestAttempt ||
      attempt.effectId !== input.effectId ||
      attempt.attemptFence !== input.attemptFence
    ) {
      throw new WorkflowExecutionStoreError(
        "recovery_conflict",
        "Recovery target no longer matches the current paused attempt fence.",
      );
    }
    if (!attempt.failure) {
      throw new WorkflowExecutionStoreError(
        "recovery_invalid",
        "Paused attempt has no source-owned recovery failure.",
      );
    }
    return { run, step, attempt, definition: stepDefinition(run, input.stepId) };
  };

  const inspectRecoveryTarget = (input: WorkflowExecutionRecoveryTarget) => {
    const { run, attempt } = requireRecoveryTarget(input);
    return { run, attempt };
  };

  const insertRecoveryEvent = ({
    action,
    outcome,
    input,
    attemptId,
    receipt,
  }: {
    action: WorkflowExecutionRecoveryEvent["action"];
    outcome: WorkflowExecutionRecoveryEvent["outcome"];
    input: WorkflowExecutionRecoveryTarget;
    attemptId: string;
    receipt?: WorkflowExecutionRecoveryReceipt;
  }) => {
    const event: WorkflowExecutionRecoveryEvent = {
      id: newId(),
      idempotencyKey: input.idempotencyKey,
      requestDigest: recoveryRequestDigest(action, input),
      runId: input.runId,
      stepId: input.stepId,
      attemptId,
      attempt: input.attempt,
      effectId: input.effectId,
      expectedAttemptFence: input.attemptFence,
      action,
      outcome,
      actor: input.actor,
      reason: input.reason,
      ...(receipt ? { receipt, receiptDigest: digest(receipt) } : {}),
      createdAt: input.at,
    };
    db.prepare(
      `INSERT INTO workflow_execution_recovery_events
       (id, idempotency_key, request_digest, run_id, step_id, attempt_id, attempt, effect_id,
        expected_attempt_fence, action, outcome, actor_json, reason, receipt_json,
        receipt_digest, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      event.id,
      event.idempotencyKey,
      event.requestDigest,
      event.runId,
      event.stepId,
      event.attemptId,
      event.attempt,
      event.effectId,
      event.expectedAttemptFence,
      event.action,
      event.outcome,
      canonicalWorkflowJson(event.actor),
      event.reason,
      event.receipt ? canonicalWorkflowJson(event.receipt) : null,
      event.receiptDigest ?? null,
      event.createdAt,
    );
    return event;
  };

  const listRuns = (query?: {
    workflowId?: string;
    status?: WorkflowExecutionRunStatus;
  }): WorkflowExecutionRun[] => {
    const rows = db
      .prepare(
        `SELECT id FROM workflow_execution_runs
         WHERE (? IS NULL OR workflow_id = ?) AND (? IS NULL OR status = ?)
         ORDER BY created_at DESC, id`,
      )
      .all(
        query?.workflowId ?? null,
        query?.workflowId ?? null,
        query?.status ?? null,
        query?.status ?? null,
      ) as Array<{ id: string }>;
    return rows.map((row) => getRun(row.id) as WorkflowExecutionRun);
  };

  const listRunIdsByStatus = (statuses: readonly WorkflowExecutionRunStatus[]): string[] => {
    if (!statuses.length) return [];
    const rows = db
      .prepare(
        `SELECT id FROM workflow_execution_runs
       WHERE status IN (${statuses.map(() => "?").join(",")}) ORDER BY created_at DESC, id`,
      )
      .all(...statuses) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  };

  /** Periodic control recovery needs identities and step states, not execution history. */
  const listControlRecoveryRuns = (): WorkflowControlRecoveryRun[] => {
    const rows = db
      .prepare(
        `SELECT id, status, json_extract(trigger_provenance_json, '$.kind') AS trigger_kind
       FROM workflow_execution_runs ORDER BY created_at DESC, id`,
      )
      .all() as Array<{
      id: string;
      status: WorkflowExecutionRunStatus;
      trigger_kind: string | null;
    }>;
    const steps = db
      .prepare(
        `SELECT run_id, step_id, status FROM workflow_execution_steps ORDER BY run_id, ordinal`,
      )
      .all() as Array<{ run_id: string; step_id: string; status: WorkflowExecutionStep["status"] }>;
    const byRun = new Map<string, WorkflowControlRecoveryRun["steps"]>();
    for (const step of steps) {
      let list = byRun.get(step.run_id);
      if (!list) {
        list = [];
        byRun.set(step.run_id, list);
      }
      list.push({ stepId: step.step_id, status: step.status });
    }
    return rows.map((row) => ({
      id: row.id,
      status: row.status,
      invocationRoot: row.trigger_kind === "workflow_invocation_root",
      steps: byRun.get(row.id) ?? [],
    }));
  };

  /** Read only runs that can contribute an open human decision. */
  const listRunsWithOpenDecisions = (query?: { workflowId?: string }): WorkflowExecutionRun[] => {
    const rows = db
      .prepare(
        `SELECT id FROM workflow_execution_runs
      WHERE (? IS NULL OR workflow_id = ?) AND (
        id IN (SELECT run_id FROM workflow_execution_decisions WHERE status = 'open')
        OR (status NOT IN ('failed', 'cancelled') AND id IN (
          SELECT approval.run_id FROM workflow_primitive_approvals approval
          JOIN workflow_primitive_instances instance ON instance.run_id = approval.run_id
          WHERE instance.phase != 'paused'
            AND COALESCE(json_extract(approval.record_json, '$.status'), '')
              NOT IN ('approved', 'cancelled', 'refreshing')
        ))
      ) ORDER BY created_at DESC, id`,
      )
      .all(query?.workflowId ?? null, query?.workflowId ?? null) as Array<{ id: string }>;
    // getRun remains the authority for v5 snapshot approval and run projections.
    return rows.map((row) => getRun(row.id) as WorkflowExecutionRun);
  };

  /** One run id per workflow: its newest run. Bounded by the workflow count. */
  const latestRunIds = (): string[] =>
    (
      db
        .prepare(
          `SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (
               PARTITION BY workflow_id ORDER BY created_at DESC, id
             ) AS rank
             FROM workflow_execution_runs
           ) WHERE rank = 1`,
        )
        .all() as Array<{ id: string }>
    ).map((row) => row.id);

  const stepDefinition = (run: WorkflowExecutionRun, stepId: string) => {
    const step = run.versionSnapshot.executable.steps.find((item) => item.id === stepId);
    if (!step)
      throw new WorkflowExecutionStoreError("outcome_invalid", `Unknown run step: ${stepId}`);
    return step;
  };

  const sourceValue = (
    run: WorkflowExecutionRun,
    source: WorkflowExecutableDocument["dataBindings"][number]["source"],
  ) => {
    if (source.kind === "workflow_input") return run.inputs[source.inputId];
    return run.steps.find((step) => step.stepId === source.stepId)?.outputs[source.outputId];
  };

  const inputsForStep = (run: WorkflowExecutionRun, stepId: string) => {
    const inputs: Record<string, unknown> = {};
    for (const binding of run.versionSnapshot.executable.dataBindings) {
      if (binding.target.kind === "step_input" && binding.target.stepId === stepId) {
        const value = sourceValue(run, binding.source);
        if (value !== undefined) inputs[binding.target.inputId] = value;
      }
    }
    return inputs;
  };

  const conditionPasses = (run: WorkflowExecutionRun, definition: WorkflowRuntimeStep) => {
    const condition = "condition" in definition ? definition.condition : undefined;
    if (!condition) return true;
    if (condition.kind === "input_equals") {
      return equalJson(run.inputs[condition.inputId], condition.value);
    }
    return equalJson(
      run.steps.find((step) => step.stepId === condition.stepId)?.outputs[condition.outputId],
      condition.value,
    );
  };

  const legacyEffect = (
    run: WorkflowExecutionRun,
    definition: WorkflowRuntimeStep,
    attempt: number,
  ): WorkflowEffect => {
    if (definition.kind === "agent") {
      const execution = run.resolvedExecutions[definition.id];
      return {
        kind: "run_agent_step",
        runId: run.id,
        stepId: definition.id,
        attempt,
        objective: definition.objective,
        runtimeAdapter: execution?.runtimeAdapter,
        providerInstanceId: execution?.providerInstanceId,
        // Compatibility field for the existing outbox record. Generic execution
        // is pinned by workflowDigest/contextRevisionId and never interprets this as a PR SHA.
        headSha: execution?.contextRevisionId ?? run.workflowDigest,
      };
    }
    if (definition.kind === "script") {
      return {
        kind: "run_deterministic_step",
        runId: run.id,
        stepId: definition.id,
        attempt,
        operation: "workflow.script@1",
        headSha: run.workflowDigest,
      };
    }
    if (definition.kind !== "action") {
      throw new WorkflowExecutionStoreError(
        "outcome_invalid",
        "Decision steps do not enqueue effects.",
      );
    }
    return {
      kind: "run_deterministic_step",
      runId: run.id,
      stepId: definition.id,
      attempt,
      operation: `${definition.capability.capabilityId}@${definition.capability.version}`,
      headSha: run.workflowDigest,
    };
  };

  const enqueueAttempt = (
    run: WorkflowExecutionRun,
    definition: WorkflowRuntimeStep,
    stepInputs: Record<string, unknown>,
    at: string,
    availableAt = at,
  ) => {
    const attempt = (run.steps.find((step) => step.stepId === definition.id)?.attempt ?? 0) + 1;
    const effect = legacyEffect(run, definition, attempt);
    const effectId = stableId(
      canonicalWorkflowJson({
        namespace: "standalone-workflow",
        workflowDigest: run.workflowDigest,
        effect,
      }),
    );
    const attemptId = newId();
    const attemptFence =
      definition.kind === "action" || definition.kind === "script" ? newId() : undefined;
    db.prepare(
      `UPDATE workflow_execution_steps
       SET status = 'running', attempt = ?, inputs_json = ?, started_at = COALESCE(started_at, ?),
           updated_at = ? WHERE run_id = ? AND step_id = ?`,
    ).run(attempt, canonicalWorkflowJson(stepInputs), at, at, run.id, definition.id);
    db.prepare(
      `INSERT INTO workflow_execution_attempts
       (id, run_id, step_id, attempt, attempt_fence, effect_id, status, execution_json,
        executor_id, result_digest, result_json, error, started_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, 'running', ?, NULL, NULL, NULL, NULL, ?, ?, NULL)`,
    ).run(
      attemptId,
      run.id,
      definition.id,
      attempt,
      attemptFence ?? null,
      effectId,
      definition.kind === "agent"
        ? canonicalWorkflowJson(run.resolvedExecutions[definition.id])
        : null,
      at,
      at,
    );
    db.prepare(
      `INSERT INTO workflow_effect_outbox
       (id, run_id, step_id, effect_kind, effect_json, status, attempts, lease_owner,
        lease_expires_at, available_at, last_error, enqueued_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, ?, NULL, ?, ?, NULL)`,
    ).run(
      effectId,
      run.id,
      definition.id,
      effect.kind,
      canonicalWorkflowJson(effect),
      availableAt,
      at,
      at,
    );
  };

  const openDecision = (
    run: WorkflowExecutionRun,
    definition: Extract<WorkflowRuntimeStep, { kind: "decision" }>,
    stepInputs: Record<string, unknown>,
    at: string,
  ) => {
    const decisionId = newId();
    db.prepare(
      `UPDATE workflow_execution_steps
       SET status = 'waiting_human', inputs_json = ?, started_at = COALESCE(started_at, ?),
           updated_at = ? WHERE run_id = ? AND step_id = ?`,
    ).run(canonicalWorkflowJson(stepInputs), at, at, run.id, definition.id);
    db.prepare(
      `INSERT INTO workflow_execution_decisions
       (id, run_id, step_id, status, question, input_schema_json, outcomes_json,
        selected_outcome_id, response_json, decided_by_json, reason, requested_at, resolved_at)
       VALUES (?, ?, ?, 'open', ?, ?, ?, NULL, NULL, NULL, NULL, ?, NULL)`,
    ).run(
      decisionId,
      run.id,
      definition.id,
      definition.question,
      canonicalWorkflowJson(definition.inputSchema),
      canonicalWorkflowJson(definition.outcomes),
      at,
    );
  };

  const failRunInternal = (runId: string, reason: string, at: string, failedStepId?: string) => {
    db.prepare(
      `UPDATE workflow_execution_steps
       SET status = 'cancelled', error = ?, completed_at = ?, updated_at = ?
       WHERE run_id = ? AND (? IS NULL OR step_id <> ?)
         AND status IN ('pending', 'running', 'waiting_human', 'waiting_external',
                        'waiting_child', 'needs_attention')`,
    ).run(reason, at, at, runId, failedStepId ?? null, failedStepId ?? null);
    db.prepare(
      `UPDATE workflow_execution_attempts
       SET status = 'cancelled', error = ?, completed_at = ?, updated_at = ?
       WHERE run_id = ? AND status = 'running'`,
    ).run(reason, at, at, runId);
    db.prepare(
      `UPDATE workflow_execution_decisions
       SET status = 'cancelled', reason = ?, resolved_at = ?
       WHERE run_id = ? AND status = 'open'`,
    ).run(reason, at, runId);
    db.prepare(
      `UPDATE workflow_effect_outbox
       SET status = 'failed', last_error = ?, updated_at = ?, completed_at = ?
       WHERE run_id = ? AND status IN ('pending', 'leased')`,
    ).run(reason, at, at, runId);
    db.prepare(
      `UPDATE workflow_execution_runs
       SET status = 'failed', completed_at = ?, updated_at = ? WHERE id = ?`,
    ).run(at, at, runId);
  };

  const updateRunProjection = (
    runId: string,
    at: string,
    guardedOutputs?: Readonly<Record<string, unknown>>,
  ): void => {
    const run = requireRun(runId);
    if (hasGuardedGraph(run.versionSnapshot.executable) && isTerminalRun(run.status)) return;
    if (hasGuardedGraph(run.versionSnapshot.executable) && guardedOutputs === undefined) {
      inBranchJoinTransaction(runId, (transaction) =>
        getBranchJoinAdapter().projectTransaction(transaction, { at }),
      );
      return;
    }
    const steps = run.steps;
    let status: WorkflowExecutionRunStatus = run.status;
    let completedAt = run.completedAt;
    if (run.status !== "cancelled") {
      const waitingHuman = steps.some((step) => step.status === "waiting_human");
      const waitingExternal = steps.some((step) => step.status === "waiting_external");
      const waitingChild = steps.some((step) => step.status === "waiting_child");
      const needsAttention = steps.some((step) => step.status === "needs_attention");
      const allTerminal = steps.every((step) => isTerminalStep(step.status));
      const anyFailed = steps.some((step) => step.status === "failed");
      if (allTerminal) {
        status = anyFailed ? "failed" : "succeeded";
        completedAt = at;
      } else {
        status = needsAttention
          ? "needs_attention"
          : waitingExternal
            ? "waiting_external"
            : waitingChild
              ? "waiting_child"
              : waitingHuman
                ? "waiting_human"
                : "running";
        completedAt = undefined;
      }
    }
    const outputs: Record<string, unknown> = { ...guardedOutputs };
    for (const binding of guardedOutputs === undefined
      ? run.versionSnapshot.executable.dataBindings
      : []) {
      if (binding.target.kind === "workflow_output") {
        const value = sourceValue(run, binding.source);
        if (value !== undefined) outputs[binding.target.outputId] = value;
      }
    }
    if (status === "succeeded") {
      for (const port of run.versionSnapshot.executable.outputs) {
        const errors =
          port.required && !(port.id in outputs)
            ? [`outputs.${port.id} is required.`]
            : port.id in outputs
              ? validateWorkflowJsonValue(port.schema, outputs[port.id], `outputs.${port.id}`)
              : [];
        if (errors.length) {
          status = "failed";
          completedAt = at;
          break;
        }
      }
    }
    db.prepare(
      `UPDATE workflow_execution_runs SET status = ?, outputs_json = ?, updated_at = ?, completed_at = ?
       WHERE id = ?`,
    ).run(status, canonicalWorkflowJson(outputs), at, completedAt ?? null, runId);
  };

  const advanceInternal = (runId: string, at: string) => {
    const initial = requireRun(runId);
    if (isTerminalRun(initial.status)) return initial;
    if (hasGuardedGraph(initial.versionSnapshot.executable)) {
      inBranchJoinTransaction(runId, (transaction) =>
        getBranchJoinAdapter().advanceTransaction(transaction, { at }),
      );
      return requireRun(runId);
    }
    let changed = true;
    while (changed) {
      changed = false;
      const run = requireRun(runId);
      if (isTerminalRun(run.status)) break;
      for (const step of run.steps.filter((candidate) => candidate.status === "pending")) {
        const definition = stepDefinition(run, step.stepId);
        const dependencies = (
          workflowEffectiveDependencies(run.versionSnapshot.executable).get(definition.id) ?? []
        ).map((id) => run.steps.find((candidate) => candidate.stepId === id));
        if (dependencies.some((dependency) => !dependency || !isTerminalStep(dependency.status))) {
          continue;
        }
        if (
          dependencies.some(
            (dependency) => dependency?.status === "failed" || dependency?.status === "cancelled",
          )
        ) {
          db.prepare(
            `UPDATE workflow_execution_steps
             SET status = 'skipped', summary = ?, completed_at = ?, updated_at = ?
             WHERE run_id = ? AND step_id = ?`,
          ).run(
            "Skipped because an all-join dependency did not succeed.",
            at,
            at,
            runId,
            step.stepId,
          );
          changed = true;
          continue;
        }
        const requiredUnavailable = run.versionSnapshot.executable.dataBindings.some((binding) => {
          if (binding.target.kind !== "step_input" || binding.target.stepId !== step.stepId) {
            return false;
          }
          const targetInputId = binding.target.inputId;
          const port = definition.inputPorts.find((item) => item.id === targetInputId);
          if (!port?.required || binding.source.kind !== "step_output") return false;
          const sourceStepId = binding.source.stepId;
          return run.steps.find((item) => item.stepId === sourceStepId)?.status === "skipped";
        });
        if (requiredUnavailable) {
          db.prepare(
            `UPDATE workflow_execution_steps
             SET status = 'skipped', summary = ?, completed_at = ?, updated_at = ?
             WHERE run_id = ? AND step_id = ?`,
          ).run(
            "Skipped because a required data binding came from a skipped branch.",
            at,
            at,
            runId,
            step.stepId,
          );
          changed = true;
          continue;
        }
        if (!conditionPasses(run, definition)) {
          db.prepare(
            `UPDATE workflow_execution_steps
             SET status = 'skipped', summary = ?, completed_at = ?, updated_at = ?
             WHERE run_id = ? AND step_id = ?`,
          ).run(
            "Skipped because its closed condition evaluated false.",
            at,
            at,
            runId,
            step.stepId,
          );
          changed = true;
          continue;
        }
        const stepInputs = inputsForStep(run, step.stepId);
        const missingRequired = definition.inputPorts.find(
          (port) => port.required && !(port.id in stepInputs),
        );
        if (missingRequired) {
          const reason = `Required step input ${definition.id}.${missingRequired.id} is unavailable.`;
          db.prepare(
            `UPDATE workflow_execution_steps
             SET status = 'failed', error = ?, completed_at = ?, updated_at = ?
             WHERE run_id = ? AND step_id = ?`,
          ).run(reason, at, at, runId, step.stepId);
          if (run.versionSnapshot.executable.policies.failureMode === "fail_fast") {
            failRunInternal(runId, reason, at, step.stepId);
            changed = true;
            break;
          }
          changed = true;
          continue;
        }
        for (const port of definition.inputPorts) {
          if (!(port.id in stepInputs)) continue;
          const errors = validateWorkflowJsonValue(
            port.schema,
            stepInputs[port.id],
            `steps.${step.stepId}.inputs.${port.id}`,
          );
          if (errors.length) {
            throw new WorkflowExecutionStoreError("outcome_invalid", errors.join(" "));
          }
        }
        if (definition.kind === "decision") {
          openDecision(run, definition, stepInputs, at);
        } else if (definition.kind === "invoke" || definition.kind === "repeat") {
          db.prepare(
            `UPDATE workflow_execution_steps
             SET status = 'waiting_child', inputs_json = ?, started_at = COALESCE(started_at, ?),
                 updated_at = ?
             WHERE run_id = ? AND step_id = ? AND status = 'pending'`,
          ).run(canonicalWorkflowJson(stepInputs), at, at, runId, step.stepId);
        } else if (definition.kind === "external_wait") {
          db.prepare(
            `UPDATE workflow_execution_steps
             SET status = 'waiting_external', inputs_json = ?, started_at = COALESCE(started_at, ?),
                 updated_at = ?
             WHERE run_id = ? AND step_id = ? AND status = 'pending'`,
          ).run(canonicalWorkflowJson(stepInputs), at, at, runId, step.stepId);
        } else {
          enqueueAttempt(run, definition, stepInputs, at);
        }
        changed = true;
      }
    }
    updateRunProjection(runId, at);
    return requireRun(runId);
  };

  const createRun = (input: CreateWorkflowExecutionRunInput) =>
    transact(() => {
      assertDesktopWritable();
      if (input.transactionPostcondition && !input.transactionPrecondition) {
        throw new WorkflowExecutionStoreError(
          "outcome_invalid",
          "Workflow run transaction attachment requires a matching transaction guard.",
        );
      }
      if (
        input.runtimeAdmission &&
        (!input.transactionPrecondition ||
          !input.transactionPostcondition ||
          !input.triggerProvenance)
      ) {
        throw new WorkflowExecutionStoreError(
          "outcome_invalid",
          "Invocation runtime admission requires guarded, attached, exact run provenance.",
        );
      }
      const admissionIssue = workflowExecutionAdmissionIssue(
        input.versionSnapshot.executable,
        input.runtimeAdmission,
      );
      if (admissionIssue) {
        throw new WorkflowExecutionStoreError("outcome_invalid", admissionIssue);
      }
      const transactionCandidate: WorkflowExecutionRunTransactionCandidate = {
        runId: input.runId,
        versionSnapshot: input.versionSnapshot,
        resolvedExecutions: input.resolvedExecutions,
        resolvedActions: input.resolvedActions ?? {},
        inputs: input.inputs,
        startedBy: input.startedBy,
        triggerProvenance: input.triggerProvenance,
      };
      assertSynchronousTransactionHook(
        input.transactionPrecondition?.(transactionCandidate),
        "preconditions",
      );
      if (getRun(input.runId)) {
        throw new WorkflowExecutionStoreError(
          "run_exists",
          `Workflow run already exists: ${input.runId}`,
        );
      }
      assertActor(input.startedBy);
      const executable = input.versionSnapshot.executable;
      for (const port of executable.inputs) {
        if (port.required && !(port.id in input.inputs)) {
          throw new WorkflowExecutionStoreError(
            "outcome_invalid",
            `Workflow input ${port.id} is required.`,
          );
        }
        if (port.id in input.inputs) {
          const errors = validateWorkflowJsonValue(
            port.schema,
            input.inputs[port.id],
            `inputs.${port.id}`,
          );
          if (errors.length)
            throw new WorkflowExecutionStoreError("outcome_invalid", errors.join(" "));
        }
      }
      const runColumns = db.prepare("PRAGMA table_info(workflow_execution_runs)").all() as Array<{
        name: string;
      }>;
      const hasResolvedActions = runColumns.some(
        (column) => column.name === "resolved_action_executions_json",
      );
      const hasTriggerProvenance = runColumns.some(
        (column) => column.name === "trigger_provenance_json",
      );
      if (input.triggerProvenance && !hasTriggerProvenance) {
        throw new WorkflowExecutionStoreError(
          "outcome_invalid",
          "Workflow trigger provenance storage is unavailable.",
        );
      }
      if (!hasResolvedActions && Object.keys(input.resolvedActions ?? {}).length > 0) {
        throw new WorkflowExecutionStoreError(
          "outcome_invalid",
          "Workflow action execution requires the resolved-action snapshot migration.",
        );
      }
      const values = [
        input.runId,
        input.versionSnapshot.workflowId,
        input.versionSnapshot.version,
        input.versionSnapshot.digest,
        canonicalWorkflowJson(input.versionSnapshot),
        canonicalWorkflowJson(input.resolvedExecutions),
        ...(hasResolvedActions ? [canonicalWorkflowJson(input.resolvedActions ?? {})] : []),
        ...(hasTriggerProvenance
          ? [input.triggerProvenance ? canonicalWorkflowJson(input.triggerProvenance) : null]
          : []),
        canonicalWorkflowJson(input.inputs),
        canonicalWorkflowJson(input.startedBy),
        input.createdAt,
        input.createdAt,
      ];
      db.prepare(
        `INSERT INTO workflow_execution_runs
         (id, workflow_id, workflow_version, workflow_digest, status, version_snapshot_json,
          resolved_executions_json, ${hasResolvedActions ? "resolved_action_executions_json, " : ""}${hasTriggerProvenance ? "trigger_provenance_json, " : ""}inputs_json,
          outputs_json, started_by_json, created_at, updated_at, completed_at, cancelled_at,
          cancellation_reason, cancelled_by_json)
         VALUES (?, ?, ?, ?, 'running', ?, ?, ${hasResolvedActions ? "?, " : ""}${hasTriggerProvenance ? "?, " : ""}?, '{}', ?, ?, ?, NULL, NULL, NULL, NULL)`,
      ).run(...values);
      const insert = db.prepare(
        `INSERT INTO workflow_execution_steps
         (run_id, step_id, ordinal, kind, status, attempt, inputs_json, outputs_json, summary,
          error, started_at, completed_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', 0, '{}', '{}', NULL, NULL, NULL, NULL, ?)`,
      );
      executable.steps.forEach((step, index) =>
        insert.run(input.runId, step.id, index, step.kind, input.createdAt),
      );
      assertSynchronousTransactionHook(
        input.transactionPostcondition?.(transactionCandidate),
        "postconditions",
      );
      return advanceInternal(input.runId, input.createdAt);
    });

  const attachAgentExecution = (input: {
    runId: string;
    stepId: string;
    attempt: number;
    effectId: string;
    executorId: string;
    attemptFence: string;
    at?: string;
  }) =>
    transact(() => {
      const run = requireRun(input.runId);
      if (isTerminalRun(run.status)) {
        throw new WorkflowExecutionStoreError("run_terminal", `Workflow run is ${run.status}.`);
      }
      const row = db
        .prepare(
          `SELECT * FROM workflow_execution_attempts
           WHERE run_id = ? AND step_id = ? AND attempt = ?`,
        )
        .get(input.runId, input.stepId, input.attempt) as Record<string, unknown> | undefined;
      if (!row || text(row.status) !== "running" || text(row.effect_id) !== input.effectId) {
        throw new WorkflowExecutionStoreError(
          "outcome_invalid",
          "Agent execution no longer matches its attempt.",
        );
      }
      const existingFence = optionalText(row.attempt_fence);
      if (existingFence && existingFence !== input.attemptFence) {
        throw new WorkflowExecutionStoreError(
          "outcome_conflict",
          "Agent attempt fence changed after dispatch.",
        );
      }
      db.prepare(
        `UPDATE workflow_execution_attempts SET executor_id = ?, attempt_fence = ?, updated_at = ?
         WHERE id = ?`,
      ).run(input.executorId, input.attemptFence, input.at ?? now(), text(row.id));
      return requireRun(input.runId);
    });

  const validateStepOutputs = (
    definition: WorkflowRuntimeStep,
    outputs: Record<string, unknown>,
  ) => {
    for (const port of definition.outputPorts) {
      const present =
        Object.prototype.hasOwnProperty.call(outputs, port.id) && outputs[port.id] !== undefined;
      if (port.required && !present) {
        throw new WorkflowExecutionStoreError(
          "outcome_invalid",
          `Step output ${definition.id}.${port.id} is required.`,
        );
      }
      if (present) {
        const errors = validateWorkflowJsonValue(
          port.schema,
          outputs[port.id],
          `steps.${definition.id}.outputs.${port.id}`,
        );
        if (errors.length)
          throw new WorkflowExecutionStoreError("outcome_invalid", errors.join(" "));
      }
    }
  };

  const recordArtifactsAndEvidence = (
    run: WorkflowExecutionRun,
    stepId: string,
    attempt: number,
    result: WorkflowActionResult | WorkflowAgentOutcome["result"],
    observedAt: string,
  ) => {
    const applicability = {
      kind: "workflow_version" as const,
      workflowId: run.workflowId,
      version: run.workflowVersion,
      digest: run.workflowDigest,
    };
    const evidence = "evidence" in result ? (result.evidence ?? []) : [];
    const insertEvidence = db.prepare(
      `INSERT INTO workflow_execution_evidence
       (id, run_id, step_id, attempt, kind, state, value_json, applicability_json,
        observed_at, invalidated_at, invalidation_reason)
       VALUES (?, ?, ?, ?, ?, 'valid', ?, ?, ?, NULL, NULL)`,
    );
    if (evidence.length) {
      for (const item of evidence) {
        insertEvidence.run(
          newId(),
          run.id,
          stepId,
          attempt,
          item.kind,
          canonicalWorkflowJson(item.value),
          canonicalWorkflowJson(item.applicability ?? applicability),
          observedAt,
        );
      }
    } else {
      insertEvidence.run(
        newId(),
        run.id,
        stepId,
        attempt,
        "structured_result",
        canonicalWorkflowJson({ summary: result.summary, outputs: result.outputs }),
        canonicalWorkflowJson(applicability),
        observedAt,
      );
    }
    const artifacts = "artifacts" in result ? (result.artifacts ?? []) : [];
    const derived = [
      {
        kind: "structured_output" as const,
        name: `${stepId} structured output`,
        mediaType: "application/json",
        content: canonicalWorkflowJson(result.outputs),
        digest: digest(result.outputs),
      },
      ...(typeof result.outputs.markdown === "string"
        ? [
            {
              kind: "markdown" as const,
              name: `${stepId} Markdown`,
              mediaType: "text/markdown",
              content: result.outputs.markdown,
              digest: digest(result.outputs.markdown),
            },
          ]
        : []),
    ];
    const insertArtifact = db.prepare(
      `INSERT INTO workflow_execution_artifacts
       (id, run_id, step_id, attempt, kind, name, media_type, uri, content, digest,
        applicability_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const item of [...derived, ...artifacts]) {
      insertArtifact.run(
        newId(),
        run.id,
        stepId,
        attempt,
        item.kind,
        item.name,
        item.mediaType ?? null,
        "uri" in item ? (item.uri ?? null) : null,
        "content" in item ? (item.content ?? null) : null,
        item.digest,
        canonicalWorkflowJson("applicability" in item ? item.applicability : applicability),
        observedAt,
      );
    }
  };

  const applyOutcome = (input: {
    runId: string;
    stepId: string;
    attempt: number;
    attemptFence: string;
    effectId: string;
    resultDigest: string;
    result: WorkflowActionResult | WorkflowAgentOutcome["result"];
    observedAt: string;
    succeeded: boolean;
    failure?: WorkflowExecutionFailure;
  }): WorkflowOutcomeApplication =>
    transact(() => {
      const run = requireRun(input.runId);
      const row = db
        .prepare(
          `SELECT * FROM workflow_execution_attempts
           WHERE run_id = ? AND step_id = ? AND attempt = ?`,
        )
        .get(input.runId, input.stepId, input.attempt) as Record<string, unknown> | undefined;
      if (
        !row ||
        text(row.effect_id) !== input.effectId ||
        optionalText(row.attempt_fence) !== input.attemptFence
      ) {
        return { run, applied: false, reason: "stale_attempt" };
      }
      const existingDigest = optionalText(row.result_digest);
      if (existingDigest) {
        if (existingDigest !== input.resultDigest) {
          throw new WorkflowExecutionStoreError(
            "outcome_conflict",
            "A different result was already recorded for this fenced attempt.",
          );
        }
        return { run: requireRun(input.runId), applied: false, reason: "duplicate" };
      }
      if (isTerminalRun(run.status) || text(row.status) !== "running") {
        return {
          run,
          applied: false,
          reason: run.status === "cancelled" ? "cancelled" : "stale_attempt",
        };
      }
      const definition = stepDefinition(run, input.stepId);
      if (input.succeeded) validateStepOutputs(definition, input.result.outputs);
      const failure = input.succeeded ? undefined : normalizedFailure(input.result, input.failure);
      const unknownCompletion = failure?.class === "unknown_completion";
      const retry = run.versionSnapshot.executable.policies.defaultRetry;
      const retrySafety = retrySafetyForStep(run, definition);
      const withinRetryBudget = Boolean(retry && input.attempt < retry.maxAttempts);
      const canRetry = Boolean(
        failure?.class === "known_transient" &&
        retrySafety === "automatic_safe" &&
        withinRetryBudget,
      );
      const shouldPause =
        Boolean(failure && RECOVERY_PAUSE_FAILURE_CLASSES.has(failure.class)) ||
        Boolean(
          failure?.class === "known_transient" &&
          retrySafety === "manual_only" &&
          withinRetryBudget,
        );
      db.prepare(
        `UPDATE workflow_execution_attempts
         SET status = ?, result_digest = ?, result_json = ?, failure_json = ?, error = ?,
             updated_at = ?, completed_at = ?
         WHERE id = ?`,
      ).run(
        input.succeeded ? "succeeded" : unknownCompletion ? "unknown_completion" : "failed",
        input.resultDigest,
        canonicalWorkflowJson(input.result),
        failure ? canonicalWorkflowJson(failure) : null,
        failure?.message ?? null,
        input.observedAt,
        input.observedAt,
        text(row.id),
      );
      db.prepare(
        `UPDATE workflow_execution_steps
         SET status = ?, outputs_json = ?, summary = ?, error = ?, completed_at = ?, updated_at = ?
         WHERE run_id = ? AND step_id = ?`,
      ).run(
        input.succeeded
          ? "succeeded"
          : canRetry
            ? "pending"
            : shouldPause
              ? "waiting_human"
              : "failed",
        canonicalWorkflowJson(input.result.outputs),
        input.result.summary,
        failure?.message ?? null,
        input.succeeded || (!canRetry && !shouldPause) ? input.observedAt : null,
        input.observedAt,
        input.runId,
        input.stepId,
      );
      db.prepare(
        `UPDATE workflow_effect_outbox
         SET status = 'completed', lease_owner = NULL, lease_expires_at = NULL,
             updated_at = ?, completed_at = ? WHERE id = ?`,
      ).run(input.observedAt, input.observedAt, input.effectId);
      recordArtifactsAndEvidence(run, input.stepId, input.attempt, input.result, input.observedAt);
      if (canRetry) {
        const refreshed = requireRun(input.runId);
        const backoffMs = (retry?.backoffMs ?? 0) * 2 ** Math.max(0, input.attempt - 1);
        enqueueAttempt(
          refreshed,
          definition,
          refreshed.steps.find((step) => step.stepId === input.stepId)?.inputs ?? {},
          input.observedAt,
          new Date(Date.parse(input.observedAt) + backoffMs).toISOString(),
        );
      }
      if (shouldPause) {
        db.prepare(
          `UPDATE workflow_execution_runs
           SET status = 'waiting_human', completed_at = NULL, updated_at = ?
           WHERE id = ? AND status IN ('running', 'waiting_human')`,
        ).run(input.observedAt, input.runId);
        return { run: requireRun(input.runId), applied: true };
      }
      if (
        !input.succeeded &&
        !canRetry &&
        run.versionSnapshot.executable.policies.failureMode === "fail_fast"
      ) {
        const reason = input.result.error ?? `Step ${input.stepId} failed.`;
        failRunInternal(input.runId, reason, input.observedAt, input.stepId);
      }
      const next = advanceInternal(input.runId, input.observedAt);
      return { run: next, applied: true };
    });

  const applyAgentOutcome = (outcome: WorkflowAgentOutcome): WorkflowOutcomeApplication => {
    if (digest(outcome.result) !== outcome.resultDigest) {
      throw new WorkflowExecutionStoreError(
        "outcome_invalid",
        "Agent result digest does not match the reported structured result.",
      );
    }
    if (outcome.result.status === "needs_decision") {
      throw new WorkflowExecutionStoreError(
        "outcome_invalid",
        "Agent human-boundary results must remain in the runtime and cannot complete a workflow step.",
      );
    }
    if ((outcome.outcome === "succeeded") !== (outcome.result.status === "succeeded")) {
      throw new WorkflowExecutionStoreError(
        "outcome_invalid",
        "Agent outcome and result status disagree.",
      );
    }
    return applyOutcome({ ...outcome, succeeded: outcome.outcome === "succeeded" });
  };

  const applyActionOutcome = (input: ApplyWorkflowActionOutcomeInput) =>
    applyOutcome({
      ...input,
      failure: input.result.failure,
      succeeded: input.result.status === "succeeded",
    });

  const retryPausedAttempt = (
    input: WorkflowExecutionRecoveryTarget,
    dependencyReceipt?: WorkflowExecutionRecoveryReceipt,
  ): WorkflowExecutionRecoveryApplication =>
    transact(() => {
      const duplicate = existingRecovery("retry", input);
      if (duplicate) return duplicate;
      const { run, attempt, definition } = requireRecoveryTarget(input);
      const retry = run.versionSnapshot.executable.policies.defaultRetry;
      if (!retry || input.attempt >= retry.maxAttempts) {
        throw new WorkflowExecutionStoreError(
          "recovery_invalid",
          "The paused step has exhausted its frozen retry budget.",
        );
      }
      if (retrySafetyForStep(run, definition) === "never") {
        throw new WorkflowExecutionStoreError(
          "recovery_unsupported",
          "The frozen capability snapshot forbids retry.",
        );
      }
      let receipt = dependencyReceipt;
      const failureClass = attempt.failure!.class;
      if (failureClass === "unknown_completion") {
        const row = db
          .prepare(
            `SELECT * FROM workflow_execution_recovery_events
             WHERE attempt_id = ? AND action = 'reconcile'
             ORDER BY created_at DESC, id DESC LIMIT 1`,
          )
          .get(attempt.id) as Record<string, unknown> | undefined;
        const confirmation = row ? recoveryEventRow(row) : undefined;
        if (confirmation?.outcome !== "confirmed_not_started" || !confirmation.receipt) {
          throw new WorkflowExecutionStoreError(
            "recovery_invalid",
            "Unknown completion must be authoritatively confirmed not started before retry.",
          );
        }
        receipt = confirmation.receipt;
        assertRecoveryReceipt(receipt, "reconciliation");
      } else if (failureClass === "missing_dependency" || failureClass === "missing_credential") {
        if (!dependencyReceipt) {
          throw new WorkflowExecutionStoreError(
            "recovery_invalid",
            "The missing dependency must be rechecked before retry.",
          );
        }
        assertRecoveryReceipt(dependencyReceipt, "dependency_recheck");
      } else if (failureClass !== "known_transient" && failureClass !== "invalid_result") {
        throw new WorkflowExecutionStoreError(
          "recovery_invalid",
          `Failure class ${failureClass} is not retryable.`,
        );
      }
      const event = insertRecoveryEvent({
        action: "retry",
        outcome: "retry_enqueued",
        input,
        attemptId: attempt.id,
        ...(receipt ? { receipt } : {}),
      });
      enqueueAttempt(
        run,
        definition,
        run.steps.find((step) => step.stepId === input.stepId)?.inputs ?? {},
        input.at,
      );
      db.prepare(
        `UPDATE workflow_execution_runs
         SET status = 'running', completed_at = NULL, updated_at = ? WHERE id = ?`,
      ).run(input.at, input.runId);
      return { run: requireRun(input.runId), event };
    });

  const failPausedAttempt = (
    input: WorkflowExecutionRecoveryTarget,
  ): WorkflowExecutionRecoveryApplication =>
    transact(() => {
      const duplicate = existingRecovery("fail", input);
      if (duplicate) return duplicate;
      const { run, attempt } = requireRecoveryTarget(input);
      const event = insertRecoveryEvent({
        action: "fail",
        outcome: "failed_by_human",
        input,
        attemptId: attempt.id,
      });
      db.prepare(
        `UPDATE workflow_execution_steps
         SET status = 'failed', error = ?, completed_at = ?, updated_at = ?
         WHERE run_id = ? AND step_id = ?`,
      ).run(input.reason, input.at, input.at, input.runId, input.stepId);
      if (run.versionSnapshot.executable.policies.failureMode === "fail_fast") {
        failRunInternal(input.runId, input.reason, input.at, input.stepId);
      } else {
        advanceInternal(input.runId, input.at);
      }
      return { run: requireRun(input.runId), event };
    });

  const applyReconciliation = (input: {
    target: WorkflowExecutionRecoveryTarget;
    reconciler: { id: string; version: number };
    receipt: WorkflowExecutionRecoveryReceipt;
    resolution: WorkflowExecutionReconciliationResult;
  }): WorkflowExecutionRecoveryApplication =>
    transact(() => {
      const duplicate = existingRecovery("reconcile", input.target);
      if (duplicate) return duplicate;
      const { run, attempt, definition } = requireRecoveryTarget(input.target);
      if (attempt.failure?.class !== "unknown_completion") {
        throw new WorkflowExecutionStoreError(
          "recovery_invalid",
          "Reconciliation is only valid for an unknown completion.",
        );
      }
      const frozenReconciler = reconcilerForStep(run, definition);
      if (
        !frozenReconciler ||
        frozenReconciler.id !== input.reconciler.id ||
        frozenReconciler.version !== input.reconciler.version
      ) {
        throw new WorkflowExecutionStoreError(
          "recovery_unsupported",
          "Reconciler does not exactly match the frozen capability snapshot.",
        );
      }
      if (
        input.resolution.outcome === "confirmed_succeeded" &&
        (input.resolution.result.status !== "succeeded" ||
          digest(input.resolution.result) !== input.resolution.resultDigest)
      ) {
        throw new WorkflowExecutionStoreError(
          "recovery_conflict",
          "Reconciler result digest does not match its authoritative result.",
        );
      }
      if (
        input.resolution.outcome === "confirmed_failed" &&
        input.resolution.failure.class === "unknown_completion"
      ) {
        throw new WorkflowExecutionStoreError(
          "recovery_invalid",
          "A confirmed failure cannot remain unknown.",
        );
      }
      assertRecoveryReceipt(input.receipt, "reconciliation");
      const event = insertRecoveryEvent({
        action: "reconcile",
        outcome: input.resolution.outcome,
        input: input.target,
        attemptId: attempt.id,
        receipt: input.receipt,
      });
      if (input.resolution.outcome === "confirmed_succeeded") {
        validateStepOutputs(definition, input.resolution.result.outputs);
        db.prepare(
          `UPDATE workflow_execution_steps
           SET status = 'succeeded', outputs_json = ?, summary = ?, error = NULL,
               completed_at = ?, updated_at = ? WHERE run_id = ? AND step_id = ?`,
        ).run(
          canonicalWorkflowJson(input.resolution.result.outputs),
          input.resolution.result.summary,
          input.target.at,
          input.target.at,
          input.target.runId,
          input.target.stepId,
        );
        recordArtifactsAndEvidence(
          run,
          input.target.stepId,
          input.target.attempt,
          input.resolution.result,
          input.receipt.observedAt,
        );
        advanceInternal(input.target.runId, input.target.at);
      } else if (input.resolution.outcome === "confirmed_failed") {
        const failure = normalizedFailure(
          {
            status: "failed",
            summary: input.resolution.failure.message,
            outputs: {},
            error: input.resolution.failure.message,
          },
          input.resolution.failure,
        );
        db.prepare(
          `UPDATE workflow_execution_steps
           SET status = 'failed', error = ?, completed_at = ?, updated_at = ?
           WHERE run_id = ? AND step_id = ?`,
        ).run(
          failure.message,
          input.target.at,
          input.target.at,
          input.target.runId,
          input.target.stepId,
        );
        if (run.versionSnapshot.executable.policies.failureMode === "fail_fast") {
          failRunInternal(
            input.target.runId,
            failure.message,
            input.target.at,
            input.target.stepId,
          );
        } else {
          advanceInternal(input.target.runId, input.target.at);
        }
      }
      return { run: requireRun(input.target.runId), event };
    });

  const respondDecision = (input: RespondWorkflowExecutionDecisionInput) =>
    transact(() => {
      assertActor(input.actor);
      const run = requireRun(input.runId);
      if (isTerminalRun(run.status)) {
        throw new WorkflowExecutionStoreError("run_terminal", `Workflow run is ${run.status}.`);
      }
      const decision = run.decisions.find((item) => item.id === input.decisionId);
      if (!decision)
        throw new WorkflowExecutionStoreError("decision_unknown", "Unknown workflow decision.");
      if (decision.status !== "open") {
        throw new WorkflowExecutionStoreError(
          "decision_resolved",
          "Workflow decision is already resolved.",
        );
      }
      const outcome = decision.outcomes.find((item) => item.id === input.outcomeId);
      if (!outcome)
        throw new WorkflowExecutionStoreError("decision_invalid", "Unknown decision outcome.");
      const errors = validateWorkflowJsonValue(decision.inputSchema, input.response, "response");
      if (errors.length)
        throw new WorkflowExecutionStoreError("decision_invalid", errors.join(" "));
      const outputs = {
        ...input.response,
        outcomeId: outcome.id,
        ...(outcome.value === undefined ? {} : { value: outcome.value }),
      };
      const definition = stepDefinition(run, decision.stepId);
      validateStepOutputs(definition, outputs);
      db.prepare(
        `UPDATE workflow_execution_decisions
         SET status = ?, selected_outcome_id = ?, response_json = ?, decided_by_json = ?,
             reason = ?, resolved_at = ? WHERE id = ?`,
      ).run(
        outcome.runOutcome === "cancel" ? "cancelled" : "resolved",
        outcome.id,
        canonicalWorkflowJson(input.response),
        canonicalWorkflowJson(input.actor),
        input.reason ?? null,
        input.resolvedAt,
        decision.id,
      );
      const stepStatus =
        outcome.runOutcome === "continue"
          ? "succeeded"
          : outcome.runOutcome === "cancel"
            ? "cancelled"
            : "failed";
      db.prepare(
        `UPDATE workflow_execution_steps
         SET status = ?, outputs_json = ?, summary = ?, completed_at = ?, updated_at = ?
         WHERE run_id = ? AND step_id = ?`,
      ).run(
        stepStatus,
        canonicalWorkflowJson(outputs),
        `Decision outcome: ${outcome.label}`,
        input.resolvedAt,
        input.resolvedAt,
        input.runId,
        decision.stepId,
      );
      if (outcome.runOutcome === "cancel") {
        cancelInternal(
          input.runId,
          input.reason ?? `Decision ${outcome.label} cancelled the run.`,
          input.resolvedAt,
          input.actor,
        );
      } else if (outcome.runOutcome === "fail") {
        failRunInternal(
          input.runId,
          input.reason ?? `Decision ${outcome.label} failed the run.`,
          input.resolvedAt,
          decision.stepId,
        );
      } else {
        advanceInternal(input.runId, input.resolvedAt);
      }
      return requireRun(input.runId);
    });

  const applyInvocationOutcome = (
    input: ApplyWorkflowInvocationOutcomeInput,
  ): WorkflowInvocationOutcomeApplication =>
    transact(() => {
      const run = requireRun(input.runId);
      const definition = stepDefinition(run, input.stepId);
      if (definition.kind !== "invoke") {
        throw new WorkflowExecutionStoreError(
          "outcome_invalid",
          `Workflow step ${input.stepId} is not an invoke step.`,
        );
      }
      const step = run.steps.find((candidate) => candidate.stepId === input.stepId)!;
      if (run.status === "cancelled" || step.status === "cancelled") {
        return { run, applied: false, reason: "cancelled" };
      }
      const outcome = input.transactionReconcile();
      assertSynchronousTransactionHook(outcome, "invocation reconciliation");
      if (outcome.status === "pending") {
        return { run: requireRun(input.runId), applied: false, reason: "pending" };
      }
      if (outcome.status === "unknown_completion") {
        const reason = outcome.reason.trim();
        if (!reason) {
          throw new WorkflowExecutionStoreError(
            "outcome_invalid",
            "Unknown child completion requires a durable attention reason.",
          );
        }
        if (step.status === "needs_attention" && step.error === reason) {
          return {
            run: requireRun(input.runId),
            applied: false,
            reason: "unknown_completion",
          };
        }
        const updated = db
          .prepare(
            `UPDATE workflow_execution_steps
             SET status = 'needs_attention', error = ?, updated_at = ?
             WHERE run_id = ? AND step_id = ? AND status = 'waiting_child'`,
          )
          .run(reason, input.observedAt, input.runId, input.stepId) as { changes: number };
        if (updated.changes !== 1) {
          throw new WorkflowExecutionStoreError(
            "outcome_conflict",
            `Invoke step ${input.stepId} no longer accepts an unknown child outcome.`,
          );
        }
        updateRunProjection(input.runId, input.observedAt);
        return {
          run: requireRun(input.runId),
          applied: true,
          reason: "unknown_completion",
        };
      }
      if (outcome.status === "succeeded") {
        const outputs: Record<string, unknown> = {};
        for (const binding of definition.outputBindings) {
          if (binding.workflowOutputId in outcome.outputs) {
            outputs[binding.stepOutputId] = outcome.outputs[binding.workflowOutputId];
          }
        }
        validateStepOutputs(definition, outputs);
        if (step.status === "succeeded") {
          if (canonicalWorkflowJson(step.outputs) !== canonicalWorkflowJson(outputs)) {
            throw new WorkflowExecutionStoreError(
              "outcome_conflict",
              `Invoke step ${input.stepId} already has different child outputs.`,
            );
          }
          return { run: requireRun(input.runId), applied: false, reason: "duplicate" };
        }
        const updated = db
          .prepare(
            `UPDATE workflow_execution_steps
             SET status = 'succeeded', outputs_json = ?, summary = ?, error = NULL,
                 completed_at = ?, updated_at = ?
             WHERE run_id = ? AND step_id = ? AND status IN ('waiting_child', 'needs_attention')
             RETURNING step_id`,
          )
          .get(
            canonicalWorkflowJson(outputs),
            "Invoked workflow completed successfully.",
            input.observedAt,
            input.observedAt,
            input.runId,
            input.stepId,
          ) as { step_id: string } | undefined;
        if (updated?.step_id !== input.stepId) {
          throw new WorkflowExecutionStoreError(
            "outcome_conflict",
            `Invoke step ${input.stepId} no longer accepts a child result.`,
          );
        }
        return { run: advanceInternal(input.runId, input.observedAt), applied: true };
      }

      const error = outcome.error.trim();
      if (!error) {
        throw new WorkflowExecutionStoreError(
          "outcome_invalid",
          "A failed or cancelled child requires a durable failure reason.",
        );
      }
      if (step.status === "failed") {
        if (step.error !== error) {
          throw new WorkflowExecutionStoreError(
            "outcome_conflict",
            `Invoke step ${input.stepId} already has a different child failure.`,
          );
        }
        return { run: requireRun(input.runId), applied: false, reason: "duplicate" };
      }
      const updated = db
        .prepare(
          `UPDATE workflow_execution_steps
           SET status = 'failed', error = ?, completed_at = ?, updated_at = ?
           WHERE run_id = ? AND step_id = ? AND status IN ('waiting_child', 'needs_attention')`,
        )
        .run(error, input.observedAt, input.observedAt, input.runId, input.stepId) as {
        changes: number;
      };
      if (updated.changes !== 1) {
        throw new WorkflowExecutionStoreError(
          "outcome_conflict",
          `Invoke step ${input.stepId} no longer accepts a child failure.`,
        );
      }
      if (run.versionSnapshot.executable.policies.failureMode === "fail_fast") {
        failRunInternal(input.runId, error, input.observedAt, input.stepId);
        return { run: requireRun(input.runId), applied: true };
      }
      return { run: advanceInternal(input.runId, input.observedAt), applied: true };
    });

  /**
   * Joins the caller-owned SQLite transaction. This is intentionally not wrapped
   * in `transact`: the control controller and generic step projection must commit
   * or roll back as one unit.
   */
  const applyControlStepTransitionInTransaction = (
    input: ApplyWorkflowControlStepTransitionInput,
  ): WorkflowControlStepTransitionApplication => {
    if ("inTransaction" in db && db.inTransaction !== true) {
      throw new WorkflowExecutionStoreError(
        "outcome_invalid",
        "Control-step transitions require the controller's outer transaction.",
      );
    }
    const run = requireRun(input.runId);
    const definition = stepDefinition(run, input.stepId);
    if (definition.kind !== input.controllerKind) {
      throw new WorkflowExecutionStoreError(
        "outcome_invalid",
        `Workflow step ${input.stepId} is not a ${input.controllerKind} step.`,
      );
    }
    const step = run.steps.find((candidate) => candidate.stepId === input.stepId)!;
    if (run.status === "cancelled" || step.status === "cancelled") {
      return { run, applied: false, reason: "cancelled" };
    }
    const expectedStatus = input.controllerKind === "repeat" ? "waiting_child" : "waiting_external";
    if (step.status !== expectedStatus && step.status !== "needs_attention") {
      throw new WorkflowExecutionStoreError(
        "outcome_conflict",
        `Control step ${input.stepId} no longer accepts a ${input.disposition} transition from ${step.status}.`,
      );
    }
    if (input.disposition === "succeed") {
      const outputs = { ...(input.outputs ?? {}) };
      validateStepOutputs(definition, outputs);
      const updated = db
        .prepare(
          `UPDATE workflow_execution_steps
           SET status = 'succeeded', outputs_json = ?, summary = ?, error = NULL,
               completed_at = ?, updated_at = ?
           WHERE run_id = ? AND step_id = ? AND status IN (?, 'needs_attention')
           RETURNING step_id`,
        )
        .get(
          canonicalWorkflowJson(outputs),
          `${input.controllerKind === "repeat" ? "Repeat" : "External wait"} completed successfully.`,
          input.observedAt,
          input.observedAt,
          input.runId,
          input.stepId,
          expectedStatus,
        ) as { step_id: string } | undefined;
      if (updated?.step_id !== input.stepId) {
        throw new WorkflowExecutionStoreError(
          "outcome_conflict",
          `Control step ${input.stepId} lost its successful transition race.`,
        );
      }
      return { run: advanceInternal(input.runId, input.observedAt), applied: true };
    }
    const reason = input.reason?.trim();
    if (!reason) {
      throw new WorkflowExecutionStoreError(
        "outcome_invalid",
        `Control step ${input.stepId} requires a durable ${input.disposition} reason.`,
      );
    }
    if (input.disposition === "needs_attention") {
      const updated = db
        .prepare(
          `UPDATE workflow_execution_steps
           SET status = 'needs_attention', error = ?, updated_at = ?
           WHERE run_id = ? AND step_id = ? AND status = ?`,
        )
        .run(reason, input.observedAt, input.runId, input.stepId, expectedStatus) as {
        changes: number;
      };
      if (updated.changes !== 1) {
        throw new WorkflowExecutionStoreError(
          "outcome_conflict",
          `Control step ${input.stepId} lost its attention transition race.`,
        );
      }
      updateRunProjection(input.runId, input.observedAt);
      return { run: requireRun(input.runId), applied: true };
    }
    const updated = db
      .prepare(
        `UPDATE workflow_execution_steps
         SET status = 'failed', error = ?, completed_at = ?, updated_at = ?
         WHERE run_id = ? AND step_id = ? AND status IN (?, 'needs_attention')`,
      )
      .run(
        reason,
        input.observedAt,
        input.observedAt,
        input.runId,
        input.stepId,
        expectedStatus,
      ) as {
      changes: number;
    };
    if (updated.changes !== 1) {
      throw new WorkflowExecutionStoreError(
        "outcome_conflict",
        `Control step ${input.stepId} lost its failed transition race.`,
      );
    }
    if (run.versionSnapshot.executable.policies.failureMode === "fail_fast") {
      failRunInternal(input.runId, reason, input.observedAt, input.stepId);
      return { run: requireRun(input.runId), applied: true };
    }
    return { run: advanceInternal(input.runId, input.observedAt), applied: true };
  };

  const cancelInternal = (runId: string, reason: string, at: string, actor?: WorkflowActor) => {
    db.prepare(
      `UPDATE workflow_execution_runs
       SET status = 'cancelled', cancelled_at = ?, completed_at = ?, cancellation_reason = ?,
           cancelled_by_json = ?, updated_at = ?
       WHERE id = ?`,
    ).run(at, at, reason, actor ? canonicalWorkflowJson(actor) : null, at, runId);
    db.prepare(
      `UPDATE workflow_execution_steps
       SET status = 'cancelled', error = ?, completed_at = ?, updated_at = ?
       WHERE run_id = ? AND status IN ('pending', 'running', 'waiting_human', 'waiting_external',
                                      'waiting_child', 'needs_attention')`,
    ).run(reason, at, at, runId);
    db.prepare(
      `UPDATE workflow_execution_attempts
       SET status = 'cancelled', error = ?, completed_at = ?, updated_at = ?
       WHERE run_id = ? AND status = 'running'`,
    ).run(reason, at, at, runId);
    db.prepare(
      `UPDATE workflow_execution_decisions
       SET status = 'cancelled', reason = ?, resolved_at = ?
       WHERE run_id = ? AND status = 'open'`,
    ).run(reason, at, runId);
    db.prepare(
      `UPDATE workflow_effect_outbox
       SET status = 'failed', last_error = ?, updated_at = ?, completed_at = ?
       WHERE run_id = ? AND status IN ('pending', 'leased')`,
    ).run(reason, at, at, runId);
    if (hasGuardedGraph(requireRun(runId).versionSnapshot.executable)) {
      inBranchJoinTransaction(runId, (transaction) =>
        getBranchJoinAdapter().cancelTransaction(transaction, { at }),
      );
    }
  };

  /** Joins a caller-owned transaction so control, invocation, and run cancellation stay atomic. */
  const cancelRunInTransaction = (
    runId: string,
    reason: string,
    actor: WorkflowActor,
    at: string,
  ): WorkflowExecutionRun => {
    if ("inTransaction" in db && db.inTransaction !== true) {
      throw new WorkflowExecutionStoreError(
        "outcome_invalid",
        "In-transaction run cancellation requires the caller's outer transaction.",
      );
    }
    const run = requireRun(runId);
    if (isTerminalRun(run.status)) return run;
    assertActor(actor);
    cancelInternal(runId, reason, at, actor);
    return requireRun(runId);
  };

  const cancelRun = (runId: string, reason: string, actor: WorkflowActor, at = now()) =>
    transact(() => {
      const run = requireRun(runId);
      if (isTerminalRun(run.status)) return run;
      assertActor(actor);
      cancelInternal(runId, reason, at, actor);
      return requireRun(runId);
    });

  const listDispatches = (runId?: string): WorkflowExecutionDispatch[] => {
    const rows = db
      .prepare(
        `SELECT a.run_id, a.step_id, a.attempt, a.effect_id
         FROM workflow_execution_attempts a
         JOIN workflow_effect_outbox e ON e.id = a.effect_id
         WHERE a.status = 'running' AND (? IS NULL OR a.run_id = ?)
           AND e.available_at <= ?
           AND (
             e.status IN ('pending', 'leased') OR a.attempt_fence IS NULL OR a.executor_id IS NOT NULL
           )
         ORDER BY a.started_at, a.id`,
      )
      .all(runId ?? null, runId ?? null, now()) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const run = requireRun(text(row.run_id));
      const step = run.steps.find((item) => item.stepId === text(row.step_id))!;
      const attempt = run.attempts.find(
        (item) => item.attempt === Number(row.attempt) && item.stepId === step.stepId,
      )!;
      const effectRow = db
        .prepare("SELECT * FROM workflow_effect_outbox WHERE id = ?")
        .get(text(row.effect_id)) as Record<string, unknown>;
      return {
        run,
        step,
        attempt,
        effect: outboxRow(effectRow),
        definition: stepDefinition(run, step.stepId),
      };
    });
  };

  // Persistent loops have their own per-handler budget. Exclude their parked intervals
  // from the root's execution budget, including after the loop has completed.
  const runDeadline = (run: WorkflowExecutionRun, at: string): number | undefined => {
    const limit = run.versionSnapshot.executable.policies.maxRunDurationMs;
    if (limit === undefined) return undefined;
    if (run.versionSnapshot.executable.documentSchemaVersion !== 5)
      return Date.parse(run.createdAt) + limit;
    const intervals = run.steps
      .filter((step) => step.kind === "event_loop" && step.startedAt)
      .map((step) => [Date.parse(step.startedAt!), Date.parse(step.completedAt ?? at)] as const)
      .sort((a, b) => a[0] - b[0]);
    let parked = 0;
    let last = 0;
    for (const [start, end] of intervals) {
      parked += Math.max(0, end - Math.max(start, last));
      last = Math.max(last, end);
    }
    return Date.parse(run.createdAt) + limit + parked;
  };
  const nextWakeAt = (): string | undefined => {
    const candidates: number[] = [];
    for (const runId of listRunIdsByStatus(["running", "waiting_human"])) {
      const run = requireRun(runId);
      const deadline = runDeadline(run, now());
      if (deadline !== undefined) candidates.push(deadline);
      for (const attempt of run.attempts) {
        if (attempt.status !== "running") continue;
        const definition = stepDefinition(run, attempt.stepId);
        if (definition.kind === "agent" && definition.execution.limits.timeoutMs !== undefined) {
          candidates.push(Date.parse(attempt.startedAt) + definition.execution.limits.timeoutMs);
        }
      }
    }
    const effects = db
      .prepare(
        `SELECT e.status, e.available_at, e.lease_expires_at
         FROM workflow_effect_outbox e
         JOIN workflow_execution_attempts a ON a.effect_id = e.id
         JOIN workflow_execution_runs r ON r.id = a.run_id
         WHERE a.status = 'running' AND r.status IN ('running', 'waiting_human')
           AND e.status IN ('pending', 'leased')`,
      )
      .all() as Array<Record<string, unknown>>;
    for (const effect of effects) {
      if (text(effect.status) === "pending") {
        candidates.push(Date.parse(text(effect.available_at)));
      } else if (optionalText(effect.lease_expires_at)) {
        candidates.push(Date.parse(text(effect.lease_expires_at)));
      }
    }
    const finite = candidates.filter(Number.isFinite);
    return finite.length ? new Date(Math.min(...finite)).toISOString() : undefined;
  };

  const expireDue = (at = now()): WorkflowExecutionCancellationTarget[] => {
    const atMs = Date.parse(at);
    const cancellations: WorkflowExecutionCancellationTarget[] = [];
    for (const runId of listRunIdsByStatus(["running", "waiting_human"])) {
      const snapshot = requireRun(runId);
      const runLimit = snapshot.versionSnapshot.executable.policies.maxRunDurationMs;
      const deadline = runDeadline(snapshot, at);
      if (deadline !== undefined && deadline <= atMs) {
        cancellations.push(
          ...snapshot.attempts.flatMap((attempt) =>
            attempt.status === "running" && attempt.executorId && attempt.attemptFence
              ? [{ executionId: attempt.executorId, attemptFence: attempt.attemptFence }]
              : [],
          ),
        );
        transact(() =>
          failRunInternal(
            snapshot.id,
            `Workflow run exceeded its ${runLimit}ms duration limit.`,
            at,
          ),
        );
        continue;
      }
      for (const attempt of snapshot.attempts) {
        if (attempt.status !== "running") continue;
        const definition = stepDefinition(snapshot, attempt.stepId);
        const timeoutMs =
          definition.kind === "agent" ? definition.execution.limits.timeoutMs : undefined;
        if (timeoutMs === undefined || Date.parse(attempt.startedAt) + timeoutMs > atMs) continue;
        if (attempt.executorId && attempt.attemptFence) {
          cancellations.push({
            executionId: attempt.executorId,
            attemptFence: attempt.attemptFence,
          });
        }
        const result = {
          version: 1 as const,
          status: "failed" as const,
          summary: "Agent attempt timed out.",
          outputs: {},
          error: `Agent step ${attempt.stepId} exceeded its ${timeoutMs}ms timeout.`,
        };
        if (attempt.attemptFence) {
          applyAgentOutcome({
            executionId: attempt.executorId ?? attempt.id,
            runId: attempt.runId,
            stepId: attempt.stepId,
            attempt: attempt.attempt,
            attemptFence: attempt.attemptFence,
            effectId: attempt.effectId,
            resultDigest: digest(result),
            outcome: "failed",
            result,
            observedAt: at,
          });
        } else {
          transact(() => {
            db.prepare(
              `UPDATE workflow_execution_attempts
               SET status = 'failed', error = ?, completed_at = ?, updated_at = ? WHERE id = ?`,
            ).run(result.error, at, at, attempt.id);
            db.prepare(
              `UPDATE workflow_execution_steps
               SET status = 'failed', error = ?, completed_at = ?, updated_at = ?
               WHERE run_id = ? AND step_id = ?`,
            ).run(result.error, at, at, attempt.runId, attempt.stepId);
            db.prepare(
              `UPDATE workflow_effect_outbox
               SET status = 'failed', last_error = ?, completed_at = ?, updated_at = ? WHERE id = ?`,
            ).run(result.error, at, at, attempt.effectId);
            if (snapshot.versionSnapshot.executable.policies.failureMode === "fail_fast") {
              failRunInternal(snapshot.id, result.error, at, attempt.stepId);
            } else {
              advanceInternal(snapshot.id, at);
            }
          });
        }
      }
    }
    return cancellations;
  };

  const advanceRun = (runId: string, at = now()) => transact(() => advanceInternal(runId, at));

  const executionStore = {
    selectedStepOutputBindingIds(runId: string, stepId: string): readonly string[] | undefined {
      if (!hasGuardedGraph(requireRun(runId).versionSnapshot.executable)) return undefined;
      return withBranchJoinTransaction(runId, (transaction) =>
        getBranchJoinAdapter().selectedStepOutputBindingIds(transaction, stepId),
      );
    },
    getRun,
    withBranchJoinTransaction,
    listRuns,
    listRunIdsByStatus,
    listControlRecoveryRuns,
    listRunsWithOpenDecisions,
    latestRunIds,
    createRun,
    advanceRun,
    attachAgentExecution,
    applyAgentOutcome,
    applyActionOutcome,
    completeEventLoop(runId: string, stepId: string, at = now()) {
      return transact(() => {
        const run = requireRun(runId);
        const definition = stepDefinition(run, stepId);
        if (
          run.versionSnapshot.executable.documentSchemaVersion !== 5 ||
          definition.kind !== "event_loop"
        )
          throw new WorkflowExecutionStoreError(
            "outcome_invalid",
            "This step is not a persistent event loop.",
          );
        const step = run.steps.find((item) => item.stepId === stepId)!;
        const receipt = db
          .prepare(
            "SELECT snapshot_json FROM workflow_primitive_instances WHERE run_id=? AND phase='executing'",
          )
          .get(runId) as { snapshot_json: string } | undefined;
        if (!receipt)
          throw new WorkflowExecutionStoreError(
            "outcome_conflict",
            "The current plan has not been approved.",
          );
        const snapshot = JSON.parse(receipt.snapshot_json) as { inputs: Record<string, unknown> };
        if (step.status === "succeeded") return run;
        if (step.status !== "waiting_external" && step.status !== "waiting_human")
          throw new WorkflowExecutionStoreError(
            "outcome_conflict",
            "The event loop is not parked.",
          );
        validateStepOutputs(definition, snapshot.inputs);
        db.prepare(
          "UPDATE workflow_execution_steps SET status='succeeded',outputs_json=?,completed_at=?,updated_at=? WHERE run_id=? AND step_id=?",
        ).run(canonicalWorkflowJson(snapshot.inputs), at, at, runId, stepId);
        return advanceInternal(runId, at);
      });
    },
    applyInvocationOutcome,
    applyControlStepTransitionInTransaction,
    retryPausedAttempt,
    failPausedAttempt,
    applyReconciliation,
    listRecoveryEvents,
    getRecoveryApplication,
    inspectRecoveryTarget,
    respondDecision,
    cancelRunInTransaction,
    cancelRun,
    listDispatches,
    nextWakeAt,
    expireDue,
  };

  let branchJoinAdapter: WorkflowBranchJoinExecutionAdapter | undefined;
  function getBranchJoinAdapter(): WorkflowBranchJoinExecutionAdapter {
    return (branchJoinAdapter ??= createWorkflowBranchJoinExecutionAdapter({
      coordinator: createWorkflowBranchJoinExecutionCoordinator({
        db,
        executionStore,
        newFence: newId,
      }),
      host: {
        commitReady({ transaction, ready, inputs, at }) {
          const run = requireRun(transaction.runId);
          // Branch steps are resolved by the coordinator, never dispatched. The
          // existing host operations use the remaining step fields unchanged.
          const definition = stepDefinition(run, ready.stepId);
          const stepInputs = { ...inputs };
          const missingRequired = definition.inputPorts.find(
            (port) => port.required && !(port.id in stepInputs),
          );
          if (missingRequired) {
            const reason = `Required step input ${definition.id}.${missingRequired.id} is unavailable.`;
            transaction.transitionPendingStep({
              stepId: ready.stepId,
              status: "failed",
              error: reason,
              at,
            });
            if (run.versionSnapshot.executable.policies.failureMode === "fail_fast") {
              failRunInternal(run.id, reason, at, ready.stepId);
            }
            return;
          }
          for (const port of definition.inputPorts) {
            if (!(port.id in stepInputs)) continue;
            const errors = validateWorkflowJsonValue(
              port.schema,
              stepInputs[port.id],
              `steps.${ready.stepId}.inputs.${port.id}`,
            );
            if (errors.length)
              throw new WorkflowExecutionStoreError("outcome_invalid", errors.join(" "));
          }
          if (definition.kind === "decision") {
            openDecision(run, definition, stepInputs, at);
          } else if (
            definition.kind === "invoke" ||
            definition.kind === "repeat" ||
            definition.kind === "external_wait" ||
            definition.kind === "event_loop"
          ) {
            const status =
              definition.kind === "external_wait" || definition.kind === "event_loop"
                ? "waiting_external"
                : "waiting_child";
            const updated = db
              .prepare(
                `UPDATE workflow_execution_steps SET status = ?, inputs_json = ?,
               started_at = COALESCE(started_at, ?), updated_at = ?
               WHERE run_id = ? AND step_id = ? AND status = 'pending' RETURNING step_id`,
              )
              .get(status, canonicalWorkflowJson(stepInputs), at, at, run.id, ready.stepId) as
              | { step_id: string }
              | undefined;
            if (updated?.step_id !== ready.stepId)
              throw new WorkflowExecutionStoreError(
                "outcome_conflict",
                "Ready control step changed inside its transaction.",
              );
          } else {
            enqueueAttempt(run, definition, stepInputs, at);
          }
        },
        commitProjection({ transaction, outputs, at }) {
          const run = requireRun(transaction.runId);
          const failed = run.steps.find((step) => step.status === "failed");
          if (
            !isTerminalRun(run.status) &&
            failed &&
            run.versionSnapshot.executable.policies.failureMode === "fail_fast"
          ) {
            failRunInternal(
              run.id,
              failed.error ?? `Step ${failed.stepId} failed.`,
              at,
              failed.stepId,
            );
          }
          updateRunProjection(run.id, at, outputs);
        },
      },
    }));
  }
  return executionStore;
}

export type WorkflowExecutionStore = ReturnType<typeof createWorkflowExecutionStore>;
