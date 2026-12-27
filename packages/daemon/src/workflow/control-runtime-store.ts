import {
  buildWorkflowExternalWaitCorrelation,
  canonicalWorkflowJson,
  workflowExternalWaitCorrelationMatches,
  type WorkflowChildOutputBinding,
  type WorkflowControlJsonValue,
  type WorkflowExecutionExternalWait,
  type WorkflowExecutionRecovery,
  type WorkflowExternalEventIngressAuthority,
  type WorkflowExternalEventPredicate,
  type WorkflowRepeatInputBinding,
  type WorkflowTriggerReceipt,
  type WorkflowVersionReference,
} from "@agent-canvas/shared";
import { stableId } from "../system/ids";

type StatementResult = { changes: number };
type Statement = {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): StatementResult;
};

export type WorkflowControlRuntimeDatabase = {
  prepare(sql: string): Statement;
  readonly inTransaction: boolean;
};

export type WorkflowControlRuntimeErrorCode =
  | "transaction_required"
  | "input_invalid"
  | "controller_unknown"
  | "controller_collision"
  | "transition_invalid"
  | "invocation_collision"
  | "receipt_collision"
  | "receipt_authority_collision"
  | "persisted_state_invalid";

export class WorkflowControlRuntimeError extends Error {
  constructor(
    readonly code: WorkflowControlRuntimeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkflowControlRuntimeError";
  }
}

type ResumeState = "eligible" | "imported_interrupted";
type ControllerDisposition = "none" | "continue" | "succeed" | "fail" | "needs_attention";

export type WorkflowRepeatController = {
  id: string;
  rootRunId: string;
  runId: string;
  stepId: string;
  controllerDigest: string;
  rootClosureDigest: string;
  rootResolutionDigest: string;
  target: WorkflowVersionReference;
  stepInputs: Readonly<Record<string, unknown>>;
  stepInputsDigest: string;
  inputBindings: readonly WorkflowRepeatInputBinding[];
  outputBindings: readonly WorkflowChildOutputBinding[];
  until: { outputId: string; value: WorkflowControlJsonValue };
  maxIterations: number;
  startedIterations: number;
  completedIterations: number;
  activeInvocationId?: string;
  status:
    | "running"
    | "succeeded"
    | "failed"
    | "exhausted"
    | "timed_out"
    | "cancelled"
    | "needs_attention";
  terminalReason?: string;
  onExhausted: "fail" | "needs_attention";
  onTimeout: "fail" | "needs_attention";
  outputDigest?: string;
  finalInvocationId?: string;
  resumeState: ResumeState;
  openedAt: string;
  deadlineAt: string;
  updatedAt: string;
  completedAt?: string;
  cancelledAt?: string;
  interruptedAt?: string;
};

export type WorkflowRepeatIterationResult = {
  repeatId: string;
  iteration: number;
  invocationId: string;
  childRunId: string;
  childResultDigest: string;
  predicateValueJson?: string;
  predicateValueDigest?: string;
  predicateMatched?: boolean;
  mappedOutputDigest?: string;
  outcome: "continue" | "matched" | "failed" | "child_cancelled";
  completedAt: string;
};

type WorkflowExternalWaitControllerBase = {
  id: string;
  rootRunId: string;
  runId: string;
  stepId: string;
  controllerDigest: string;
  eventContract: { capabilityId: string; version: number };
  integrationId: string;
  ingressAuthority: WorkflowExternalEventIngressAuthority;
  predicates: readonly WorkflowExternalEventPredicate[];
  correlation: WorkflowExecutionExternalWait["correlation"];
  subjectFieldId?: string;
  applicability: WorkflowExecutionExternalWait["applicability"];
  outputBindings: readonly { fieldId: string; stepOutputId: string }[];
  onTimeout: "fail" | "needs_attention";
  notBeforeAt: string;
  deadlineAt: string;
  openedAt: string;
  terminalReason?: string;
  resumeState: ResumeState;
  updatedAt: string;
  interruptedAt?: string;
};

type WorkflowExternalWaitUnmatched = {
  matchedReceiptId?: never;
  matchedFactId?: never;
  matchedFactDigest?: never;
  matchedObservedAt?: never;
  matchedAcceptedAt?: never;
  output?: never;
  outputDigest?: never;
};

export type WorkflowExternalWaitController = WorkflowExternalWaitControllerBase &
  (
    | (WorkflowExternalWaitUnmatched & {
        status: "open";
        resolvedAt?: never;
        cancelledAt?: never;
      })
    | {
        status: "matched";
        matchedReceiptId: string;
        matchedFactId: string;
        matchedFactDigest: string;
        matchedObservedAt: string;
        matchedAcceptedAt: string;
        output: Readonly<Record<string, unknown>>;
        outputDigest: string;
        resolvedAt: string;
        cancelledAt?: never;
      }
    | (WorkflowExternalWaitUnmatched & {
        status: "timed_out" | "needs_attention";
        resolvedAt: string;
        cancelledAt?: never;
      })
    | (WorkflowExternalWaitUnmatched & {
        status: "cancelled";
        resolvedAt: string;
        cancelledAt: string;
      })
  );

export type OpenWorkflowRepeatInput = {
  rootRunId: string;
  runId: string;
  stepId: string;
  rootClosureDigest: string;
  rootResolutionDigest: string;
  target: WorkflowVersionReference;
  stepInputs: Readonly<Record<string, unknown>>;
  inputBindings: readonly WorkflowRepeatInputBinding[];
  outputBindings: readonly WorkflowChildOutputBinding[];
  until: { outputId: string; value: WorkflowControlJsonValue };
  maxIterations: number;
  timeoutMs: number;
  onExhausted: "fail" | "needs_attention";
  onTimeout: "fail" | "needs_attention";
  rootCreatedAt: string;
  rootMaxDurationMs?: number;
  openedAt: string;
};

export type WorkflowInvocationReservationPort = {
  reserve(input: {
    rootRunId: string;
    parentRunId: string;
    parentStepId: string;
    invocationIndex: number;
    target: WorkflowVersionReference;
    inputs: Readonly<Record<string, unknown>>;
    rootClosureDigest: string;
    rootResolutionDigest: string;
  }): { id: string };
  readKnownResult(invocationId: string):
    | {
        status: "succeeded" | "failed" | "cancelled";
        childRunId: string;
        resultDigest: string;
        outputs: Readonly<Record<string, unknown>>;
        completedAt: string;
      }
    | undefined;
};

export type FoldWorkflowRepeatResult =
  | {
      status: "succeeded" | "failed" | "cancelled";
      childRunId: string;
      resultDigest: string;
      outputs: Readonly<Record<string, unknown>>;
      completedAt: string;
    }
  | { status: "needs_attention"; reason: string; observedAt: string };

export type OpenWorkflowExternalWaitInput = {
  rootRunId: string;
  runId: string;
  stepId: string;
  eventContract: { capabilityId: string; version: number };
  integrationId: string;
  ingressAuthority: WorkflowExternalEventIngressAuthority;
  predicates: readonly WorkflowExternalEventPredicate[];
  correlation:
    | { kind: "fact"; value: string }
    | { kind: "subject"; value: WorkflowControlJsonValue; subjectFieldId: string };
  applicability: WorkflowExecutionExternalWait["applicability"];
  outputBindings: readonly { fieldId: string; stepOutputId: string }[];
  timeoutMs: number;
  onTimeout: "fail" | "needs_attention";
  notBeforeAt: string;
  rootCreatedAt: string;
  rootMaxDurationMs?: number;
  openedAt: string;
};

function text(value: unknown): string {
  return String(value);
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function integer(value: unknown, name: string, minimum = 0): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new WorkflowControlRuntimeError(
      "persisted_state_invalid",
      `${name} is not a valid persisted integer.`,
    );
  }
  return parsed;
}

function parseJson<T>(value: unknown, name: string): T {
  try {
    return JSON.parse(text(value)) as T;
  } catch {
    throw new WorkflowControlRuntimeError("persisted_state_invalid", `${name} is not valid JSON.`);
  }
}

function requireId(value: string, name: string): string {
  if (!value.trim() || value.length > 500) {
    throw new WorkflowControlRuntimeError("input_invalid", `${name} is invalid.`);
  }
  return value;
}

function timestamp(value: string, name: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) {
    throw new WorkflowControlRuntimeError(
      "input_invalid",
      `${name} must be a canonical ISO timestamp.`,
    );
  }
  return parsed;
}

function positiveInteger(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new WorkflowControlRuntimeError(
      "input_invalid",
      `${name} must be a positive safe integer.`,
    );
  }
  return value;
}

function effectiveDeadline(input: {
  openedAt: string;
  timeoutMs: number;
  rootCreatedAt: string;
  rootMaxDurationMs?: number;
}): string {
  const openedAt = timestamp(input.openedAt, "openedAt");
  const rootCreatedAt = timestamp(input.rootCreatedAt, "rootCreatedAt");
  const timeoutMs = positiveInteger(input.timeoutMs, "timeoutMs")!;
  const rootMaxDurationMs = positiveInteger(input.rootMaxDurationMs, "rootMaxDurationMs");
  const controllerDeadline = openedAt + timeoutMs;
  const rootDeadline =
    rootMaxDurationMs === undefined ? Number.POSITIVE_INFINITY : rootCreatedAt + rootMaxDurationMs;
  const deadline = Math.min(controllerDeadline, rootDeadline);
  if (!Number.isFinite(deadline)) {
    throw new WorkflowControlRuntimeError("input_invalid", "Effective deadline is invalid.");
  }
  return new Date(deadline).toISOString();
}

function strictJsonPack(
  value: unknown,
  name: string,
  code: WorkflowControlRuntimeErrorCode = "input_invalid",
) {
  try {
    const correlation = buildWorkflowExternalWaitCorrelation(
      "subject",
      value as WorkflowControlJsonValue,
    );
    return { json: correlation.keyJson, digest: correlation.keyDigest };
  } catch {
    throw new WorkflowControlRuntimeError(code, `${name} must be a finite, acyclic JSON value.`);
  }
}

function strictJsonEqual(left: unknown, right: unknown): boolean {
  try {
    const packed = buildWorkflowExternalWaitCorrelation(
      "subject",
      left as WorkflowControlJsonValue,
    );
    return workflowExternalWaitCorrelationMatches(packed, right);
  } catch {
    return false;
  }
}

function repeatId(input: Pick<OpenWorkflowRepeatInput, "rootRunId" | "runId" | "stepId">) {
  return `workflow-repeat-${stableId(
    canonicalWorkflowJson({
      rootRunId: input.rootRunId,
      runId: input.runId,
      stepId: input.stepId,
    }),
  )}`;
}

function waitId(input: Pick<OpenWorkflowExternalWaitInput, "rootRunId" | "runId" | "stepId">) {
  return `workflow-wait-${stableId(
    canonicalWorkflowJson({
      rootRunId: input.rootRunId,
      runId: input.runId,
      stepId: input.stepId,
    }),
  )}`;
}

function repeatFromRow(row: Record<string, unknown>): WorkflowRepeatController {
  return {
    id: text(row.id),
    rootRunId: text(row.root_run_id),
    runId: text(row.run_id),
    stepId: text(row.step_id),
    controllerDigest: text(row.controller_digest),
    rootClosureDigest: text(row.root_closure_digest),
    rootResolutionDigest: text(row.root_resolution_digest),
    target: parseJson(row.target_json, "target_json"),
    stepInputs: parseJson(row.step_inputs_json, "step_inputs_json"),
    stepInputsDigest: text(row.step_inputs_digest),
    inputBindings: parseJson(row.input_bindings_json, "input_bindings_json"),
    outputBindings: parseJson(row.output_bindings_json, "output_bindings_json"),
    until: {
      outputId: text(row.predicate_output_id),
      value: parseJson(row.predicate_value_json, "predicate_value_json"),
    },
    maxIterations: integer(row.max_iterations, "max_iterations", 1),
    startedIterations: integer(row.started_iterations, "started_iterations"),
    completedIterations: integer(row.completed_iterations, "completed_iterations"),
    ...(optionalText(row.active_invocation_id)
      ? { activeInvocationId: text(row.active_invocation_id) }
      : {}),
    status: text(row.status) as WorkflowRepeatController["status"],
    ...(optionalText(row.terminal_reason) ? { terminalReason: text(row.terminal_reason) } : {}),
    onExhausted: text(row.on_exhausted) as WorkflowRepeatController["onExhausted"],
    onTimeout: text(row.on_timeout) as WorkflowRepeatController["onTimeout"],
    ...(optionalText(row.output_digest) ? { outputDigest: text(row.output_digest) } : {}),
    ...(optionalText(row.final_invocation_id)
      ? { finalInvocationId: text(row.final_invocation_id) }
      : {}),
    resumeState: text(row.resume_state) as ResumeState,
    openedAt: text(row.opened_at),
    deadlineAt: text(row.deadline_at),
    updatedAt: text(row.updated_at),
    ...(optionalText(row.completed_at) ? { completedAt: text(row.completed_at) } : {}),
    ...(optionalText(row.cancelled_at) ? { cancelledAt: text(row.cancelled_at) } : {}),
    ...(optionalText(row.interrupted_at) ? { interruptedAt: text(row.interrupted_at) } : {}),
  };
}

function repeatResultFromRow(row: Record<string, unknown>): WorkflowRepeatIterationResult {
  const outcome = text(row.outcome) as WorkflowRepeatIterationResult["outcome"];
  const predicateValueJson = optionalText(row.predicate_value_json);
  const predicateValueDigest = optionalText(row.predicate_value_digest);
  const mappedOutputDigest = optionalText(row.mapped_output_digest);
  const predicateMatchedRaw =
    row.predicate_matched === null || row.predicate_matched === undefined
      ? undefined
      : Number(row.predicate_matched);
  if (predicateMatchedRaw !== undefined && predicateMatchedRaw !== 0 && predicateMatchedRaw !== 1) {
    throw new WorkflowControlRuntimeError(
      "persisted_state_invalid",
      "Repeat iteration predicate decision is not boolean.",
    );
  }
  const predicateMatched =
    predicateMatchedRaw === undefined ? undefined : predicateMatchedRaw === 1;
  if (outcome === "continue" || outcome === "matched") {
    if (
      !predicateValueJson ||
      !predicateValueDigest ||
      !mappedOutputDigest ||
      predicateMatched === undefined ||
      predicateMatched !== (outcome === "matched")
    ) {
      throw new WorkflowControlRuntimeError(
        "persisted_state_invalid",
        "Repeat iteration decision fields are inconsistent.",
      );
    }
    const predicateValue = parseJson(predicateValueJson, "predicate_value_json");
    const predicatePack = strictJsonPack(
      predicateValue,
      "persisted repeat predicate",
      "persisted_state_invalid",
    );
    if (
      predicatePack.json !== predicateValueJson ||
      predicatePack.digest !== predicateValueDigest
    ) {
      throw new WorkflowControlRuntimeError(
        "persisted_state_invalid",
        "Repeat iteration predicate bytes or digest do not match.",
      );
    }
  } else if (
    (outcome === "failed" || outcome === "child_cancelled") &&
    (predicateValueJson ||
      predicateValueDigest ||
      predicateMatched !== undefined ||
      mappedOutputDigest)
  ) {
    throw new WorkflowControlRuntimeError(
      "persisted_state_invalid",
      "Failed repeat iteration carries evaluated decision fields.",
    );
  } else if (!["continue", "matched", "failed", "child_cancelled"].includes(outcome)) {
    throw new WorkflowControlRuntimeError(
      "persisted_state_invalid",
      `Repeat iteration has invalid outcome ${outcome}.`,
    );
  }
  return {
    repeatId: text(row.repeat_id),
    iteration: integer(row.iteration, "iteration", 1),
    invocationId: text(row.invocation_id),
    childRunId: text(row.child_run_id),
    childResultDigest: text(row.child_result_digest),
    ...(predicateValueJson ? { predicateValueJson } : {}),
    ...(predicateValueDigest ? { predicateValueDigest } : {}),
    ...(predicateMatched === undefined ? {} : { predicateMatched }),
    ...(mappedOutputDigest ? { mappedOutputDigest } : {}),
    outcome,
    completedAt: text(row.completed_at),
  };
}

function waitFromRow(row: Record<string, unknown>): WorkflowExternalWaitController {
  const base: WorkflowExternalWaitControllerBase = {
    id: text(row.id),
    rootRunId: text(row.root_run_id),
    runId: text(row.run_id),
    stepId: text(row.step_id),
    controllerDigest: text(row.controller_digest),
    eventContract: {
      capabilityId: text(row.event_capability_id),
      version: integer(row.event_contract_version, "event_contract_version", 1),
    },
    integrationId: text(row.integration_id),
    ingressAuthority: {
      definitionId: text(row.ingress_definition_id),
      definitionVersion: integer(row.ingress_definition_version, "ingress_definition_version", 1),
      bindingDigest: text(row.ingress_binding_digest),
    },
    predicates: parseJson(row.predicates_json, "predicates_json"),
    correlation: {
      kind: text(row.correlation_kind) as "fact" | "subject",
      keyJson: text(row.correlation_key_json),
      keyDigest: text(row.correlation_key_digest),
    },
    ...(optionalText(row.subject_field_id) ? { subjectFieldId: text(row.subject_field_id) } : {}),
    applicability: parseJson(row.applicability_json, "applicability_json"),
    outputBindings: parseJson(row.output_bindings_json, "output_bindings_json"),
    onTimeout: text(row.on_timeout) as WorkflowExternalWaitController["onTimeout"],
    notBeforeAt: text(row.not_before_at),
    deadlineAt: text(row.deadline_at),
    openedAt: text(row.opened_at),
    ...(optionalText(row.terminal_reason) ? { terminalReason: text(row.terminal_reason) } : {}),
    resumeState: text(row.resume_state) as ResumeState,
    updatedAt: text(row.updated_at),
    ...(optionalText(row.interrupted_at) ? { interruptedAt: text(row.interrupted_at) } : {}),
  };
  const status = text(row.status);
  if (status === "open") {
    if (optionalText(row.resolved_at) || optionalText(row.matched_receipt_id)) {
      throw new WorkflowControlRuntimeError(
        "persisted_state_invalid",
        `Open external wait ${base.id} carries terminal state.`,
      );
    }
    return { ...base, status };
  }
  const resolvedAt = optionalText(row.resolved_at);
  if (!resolvedAt) {
    throw new WorkflowControlRuntimeError(
      "persisted_state_invalid",
      `Terminal external wait ${base.id} has no resolution time.`,
    );
  }
  if (status === "matched") {
    const matchedReceiptId = optionalText(row.matched_receipt_id);
    const matchedFactId = optionalText(row.matched_fact_id);
    const matchedFactDigest = optionalText(row.matched_fact_digest);
    const matchedObservedAt = optionalText(row.matched_observed_at);
    const matchedAcceptedAt = optionalText(row.matched_accepted_at);
    const outputDigest = optionalText(row.output_digest);
    if (
      !matchedReceiptId ||
      !matchedFactId ||
      !matchedFactDigest ||
      !matchedObservedAt ||
      !matchedAcceptedAt ||
      !outputDigest ||
      !optionalText(row.output_json)
    ) {
      throw new WorkflowControlRuntimeError(
        "persisted_state_invalid",
        `Matched external wait ${base.id} has incomplete receipt evidence.`,
      );
    }
    return {
      ...base,
      status,
      matchedReceiptId,
      matchedFactId,
      matchedFactDigest,
      matchedObservedAt,
      matchedAcceptedAt,
      output: parseJson(row.output_json, "output_json"),
      outputDigest,
      resolvedAt,
    };
  }
  if (optionalText(row.matched_receipt_id)) {
    throw new WorkflowControlRuntimeError(
      "persisted_state_invalid",
      `Unmatched external wait ${base.id} carries receipt evidence.`,
    );
  }
  if (status === "cancelled") {
    const cancelledAt = optionalText(row.cancelled_at);
    if (!cancelledAt) {
      throw new WorkflowControlRuntimeError(
        "persisted_state_invalid",
        `Cancelled external wait ${base.id} has no cancellation time.`,
      );
    }
    return { ...base, status, resolvedAt, cancelledAt };
  }
  if (status === "timed_out" || status === "needs_attention") {
    return { ...base, status, resolvedAt };
  }
  throw new WorkflowControlRuntimeError(
    "persisted_state_invalid",
    `External wait ${base.id} has invalid status ${status}.`,
  );
}

function authorityFromRow(row: Record<string, unknown>): WorkflowExternalEventIngressAuthority {
  return {
    definitionId: text(row.definition_id),
    definitionVersion: integer(row.definition_version, "definition_version", 1),
    bindingDigest: text(row.binding_digest),
  };
}

export function createWorkflowControlRuntimeStore({ db }: { db: WorkflowControlRuntimeDatabase }) {
  const requireTransaction = () => {
    if (!db.inTransaction) {
      throw new WorkflowControlRuntimeError(
        "transaction_required",
        "Control runtime mutations require the caller's outer transaction.",
      );
    }
  };

  const getRepeat = (id: string): WorkflowRepeatController | undefined => {
    const row = db.prepare("SELECT * FROM workflow_execution_repeats WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? repeatFromRow(row) : undefined;
  };

  const requireRepeat = (id: string) => {
    const repeat = getRepeat(id);
    if (!repeat) {
      throw new WorkflowControlRuntimeError(
        "controller_unknown",
        `Unknown repeat controller: ${id}`,
      );
    }
    return repeat;
  };

  const listRepeatResults = (id: string): WorkflowRepeatIterationResult[] =>
    (
      db
        .prepare(
          "SELECT * FROM workflow_execution_repeat_results WHERE repeat_id = ? ORDER BY iteration",
        )
        .all(id) as Record<string, unknown>[]
    ).map(repeatResultFromRow);

  const getWait = (id: string): WorkflowExternalWaitController | undefined => {
    const row = db
      .prepare("SELECT * FROM workflow_execution_external_waits WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? waitFromRow(row) : undefined;
  };

  const requireWait = (id: string) => {
    const wait = getWait(id);
    if (!wait) {
      throw new WorkflowControlRuntimeError(
        "controller_unknown",
        `Unknown external wait controller: ${id}`,
      );
    }
    return wait;
  };

  const listRepeats = (rootRunId?: string): WorkflowRepeatController[] =>
    (rootRunId
      ? db
          .prepare(
            "SELECT * FROM workflow_execution_repeats WHERE root_run_id = ? ORDER BY opened_at, id",
          )
          .all(rootRunId)
      : db.prepare("SELECT * FROM workflow_execution_repeats ORDER BY opened_at, id").all()
    ).map((row) => repeatFromRow(row as Record<string, unknown>));

  const listWaits = (rootRunId?: string): WorkflowExternalWaitController[] =>
    (rootRunId
      ? db
          .prepare(
            "SELECT * FROM workflow_execution_external_waits WHERE root_run_id = ? ORDER BY opened_at, id",
          )
          .all(rootRunId)
      : db.prepare("SELECT * FROM workflow_execution_external_waits ORDER BY opened_at, id").all()
    ).map((row) => waitFromRow(row as Record<string, unknown>));

  const openRepeat = (
    input: OpenWorkflowRepeatInput,
  ): { repeat: WorkflowRepeatController; created: boolean } => {
    requireTransaction();
    requireId(input.rootRunId, "rootRunId");
    requireId(input.runId, "runId");
    requireId(input.stepId, "stepId");
    requireId(input.rootClosureDigest, "rootClosureDigest");
    requireId(input.rootResolutionDigest, "rootResolutionDigest");
    requireId(input.target.workflowId, "target.workflowId");
    requireId(input.target.digest, "target.digest");
    positiveInteger(input.target.version, "target.version");
    const maxIterations = positiveInteger(input.maxIterations, "maxIterations")!;
    const deadlineAt = effectiveDeadline(input);
    strictJsonPack(input.until.value, "until.value");
    const stepInputs = strictJsonPack(input.stepInputs, "stepInputs");
    const immutable = {
      rootRunId: input.rootRunId,
      runId: input.runId,
      stepId: input.stepId,
      rootClosureDigest: input.rootClosureDigest,
      rootResolutionDigest: input.rootResolutionDigest,
      target: input.target,
      stepInputsDigest: stepInputs.digest,
      stepInputsJson: stepInputs.json,
      inputBindings: input.inputBindings,
      outputBindings: input.outputBindings,
      until: input.until,
      maxIterations,
      onExhausted: input.onExhausted,
      onTimeout: input.onTimeout,
      openedAt: input.openedAt,
      deadlineAt,
    };
    const controllerDigest = strictJsonPack(immutable, "repeat controller").digest;
    const id = repeatId(input);
    const existing = getRepeat(id);
    if (existing) {
      if (existing.controllerDigest !== controllerDigest) {
        throw new WorkflowControlRuntimeError(
          "controller_collision",
          `Repeat controller ${id} already has different immutable bytes.`,
        );
      }
      return { repeat: existing, created: false };
    }
    db.prepare(
      `INSERT INTO workflow_execution_repeats
       (id, root_run_id, run_id, step_id, controller_digest, root_closure_digest,
        root_resolution_digest, target_json, step_inputs_json, step_inputs_digest,
        input_bindings_json, output_bindings_json, predicate_output_id,
        predicate_value_json, max_iterations, started_iterations, completed_iterations,
        status, on_exhausted, on_timeout, opened_at, deadline_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0,
               'running', ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.rootRunId,
      input.runId,
      input.stepId,
      controllerDigest,
      input.rootClosureDigest,
      input.rootResolutionDigest,
      canonicalWorkflowJson(input.target),
      stepInputs.json,
      stepInputs.digest,
      canonicalWorkflowJson(input.inputBindings),
      canonicalWorkflowJson(input.outputBindings),
      input.until.outputId,
      canonicalWorkflowJson(input.until.value),
      maxIterations,
      input.onExhausted,
      input.onTimeout,
      input.openedAt,
      deadlineAt,
      input.openedAt,
    );
    return { repeat: requireRepeat(id), created: true };
  };

  const deriveIterationInputs = (
    repeat: WorkflowRepeatController,
    iteration: number,
    invocations: WorkflowInvocationReservationPort,
  ): Record<string, unknown> => {
    let previousOutputs: Readonly<Record<string, unknown>> | undefined;
    if (iteration > 1) {
      const result = listRepeatResults(repeat.id).find(
        (candidate) => candidate.iteration === iteration - 1,
      );
      if (!result || result.outcome !== "continue") {
        throw new WorkflowControlRuntimeError(
          "transition_invalid",
          `Repeat ${repeat.id} has no continuing result for iteration ${iteration - 1}.`,
        );
      }
      const previous = invocations.readKnownResult(result.invocationId);
      if (previous) {
        strictJsonPack(
          previous,
          `durable invocation ${result.invocationId} result`,
          "persisted_state_invalid",
        );
      }
      if (
        !previous ||
        previous.status !== "succeeded" ||
        previous.childRunId !== result.childRunId ||
        previous.resultDigest !== result.childResultDigest
      ) {
        throw new WorkflowControlRuntimeError(
          "invocation_collision",
          `Repeat ${repeat.id} cannot recover the exact prior invocation result.`,
        );
      }
      previousOutputs = previous.outputs;
    }
    const mapped: Record<string, unknown> = {};
    for (const binding of repeat.inputBindings) {
      const source =
        iteration === 1
          ? repeat.stepInputs[binding.initial.inputId]
          : binding.subsequent.kind === "step_input"
            ? repeat.stepInputs[binding.subsequent.inputId]
            : previousOutputs?.[binding.subsequent.outputId];
      if (source === undefined) {
        throw new WorkflowControlRuntimeError(
          "input_invalid",
          `Repeat ${repeat.id} is missing mapped input ${binding.workflowInputId}.`,
        );
      }
      if (Object.hasOwn(mapped, binding.workflowInputId)) {
        throw new WorkflowControlRuntimeError(
          "input_invalid",
          `Repeat ${repeat.id} maps child input ${binding.workflowInputId} more than once.`,
        );
      }
      mapped[binding.workflowInputId] = structuredClone(source);
    }
    strictJsonPack(mapped, `repeat ${repeat.id} iteration inputs`);
    return mapped;
  };

  const reserveNextIteration = (input: {
    id: string;
    reservedAt: string;
    invocations: WorkflowInvocationReservationPort;
  }): { repeat: WorkflowRepeatController; invocationId?: string; created: boolean } => {
    requireTransaction();
    const current = requireRepeat(input.id);
    timestamp(input.reservedAt, "reservedAt");
    if (current.resumeState !== "eligible") {
      return { repeat: current, created: false };
    }
    if (current.activeInvocationId) {
      return { repeat: current, invocationId: current.activeInvocationId, created: false };
    }
    if (current.status !== "running" || current.startedIterations !== current.completedIterations) {
      throw new WorkflowControlRuntimeError(
        "transition_invalid",
        `Repeat ${current.id} is not ready to reserve another iteration.`,
      );
    }
    if (current.startedIterations >= current.maxIterations) {
      throw new WorkflowControlRuntimeError(
        "transition_invalid",
        `Repeat ${current.id} exhausted its iteration budget.`,
      );
    }
    if (timestamp(input.reservedAt, "reservedAt") >= timestamp(current.deadlineAt, "deadlineAt")) {
      throw new WorkflowControlRuntimeError(
        "transition_invalid",
        `Repeat ${current.id} reached its effective deadline.`,
      );
    }
    const iteration = current.startedIterations + 1;
    const inputs = deriveIterationInputs(current, iteration, input.invocations);
    const reservation = input.invocations.reserve({
      rootRunId: current.rootRunId,
      parentRunId: current.runId,
      parentStepId: current.stepId,
      invocationIndex: iteration,
      target: current.target,
      inputs,
      rootClosureDigest: current.rootClosureDigest,
      rootResolutionDigest: current.rootResolutionDigest,
    });
    requireId(reservation.id, "reservation.id");
    const update = db
      .prepare(
        `UPDATE workflow_execution_repeats
         SET started_iterations = ?, active_invocation_id = ?, updated_at = ?
         WHERE id = ? AND controller_digest = ? AND resume_state = 'eligible'
           AND status = 'running' AND started_iterations = ? AND completed_iterations = ?
           AND active_invocation_id IS NULL`,
      )
      .run(
        iteration,
        reservation.id,
        input.reservedAt,
        current.id,
        current.controllerDigest,
        current.startedIterations,
        current.completedIterations,
      );
    if (update.changes !== 1) {
      throw new WorkflowControlRuntimeError(
        "transition_invalid",
        `Repeat ${current.id} lost its iteration reservation race.`,
      );
    }
    return { repeat: requireRepeat(current.id), invocationId: reservation.id, created: true };
  };

  const foldIterationResult = (input: {
    id: string;
    invocationId: string;
    result: FoldWorkflowRepeatResult;
    invocations: Pick<WorkflowInvocationReservationPort, "readKnownResult">;
  }): {
    repeat: WorkflowRepeatController;
    disposition: ControllerDisposition;
    applied: boolean;
  } => {
    requireTransaction();
    const current = requireRepeat(input.id);
    const suppliedResultPack =
      input.result.status === "needs_attention"
        ? undefined
        : strictJsonPack(input.result, "invocation result");
    if (current.resumeState !== "eligible") {
      return { repeat: current, disposition: "none", applied: false };
    }
    if (current.activeInvocationId !== input.invocationId) {
      const duplicate = listRepeatResults(current.id).find(
        (candidate) => candidate.invocationId === input.invocationId,
      );
      const storedResult =
        input.result.status === "needs_attention"
          ? undefined
          : input.invocations.readKnownResult(input.invocationId);
      const storedResultPack = storedResult
        ? strictJsonPack(
            storedResult,
            `durable invocation ${input.invocationId} result`,
            "persisted_state_invalid",
          )
        : undefined;
      if (
        duplicate &&
        input.result.status !== "needs_attention" &&
        storedResult &&
        storedResultPack?.json === suppliedResultPack?.json &&
        duplicate.childRunId === input.result.childRunId &&
        duplicate.childResultDigest === input.result.resultDigest &&
        duplicate.completedAt === input.result.completedAt
      ) {
        return { repeat: current, disposition: "none", applied: false };
      }
      throw new WorkflowControlRuntimeError(
        "invocation_collision",
        `Invocation ${input.invocationId} is not active for repeat ${current.id}.`,
      );
    }
    if (input.result.status === "needs_attention") {
      timestamp(input.result.observedAt, "observedAt");
      if (
        current.status === "needs_attention" &&
        current.terminalReason === "child_unknown_completion"
      ) {
        return { repeat: current, disposition: "needs_attention", applied: false };
      }
      if (current.status !== "running") {
        throw new WorkflowControlRuntimeError(
          "transition_invalid",
          `Repeat ${current.id} cannot enter child-unknown attention from ${current.status}.`,
        );
      }
      const update = db
        .prepare(
          `UPDATE workflow_execution_repeats
           SET status = 'needs_attention', terminal_reason = 'child_unknown_completion',
               updated_at = ?
           WHERE id = ? AND status = 'running' AND active_invocation_id = ?
             AND resume_state = 'eligible'`,
        )
        .run(input.result.observedAt, current.id, input.invocationId);
      if (update.changes !== 1) {
        throw new WorkflowControlRuntimeError(
          "transition_invalid",
          `Repeat ${current.id} lost its unknown-child transition race.`,
        );
      }
      return {
        repeat: requireRepeat(current.id),
        disposition: "needs_attention",
        applied: true,
      };
    }
    const storedResult = input.invocations.readKnownResult(input.invocationId);
    const storedResultPack = storedResult
      ? strictJsonPack(
          storedResult,
          `durable invocation ${input.invocationId} result`,
          "persisted_state_invalid",
        )
      : undefined;
    if (!storedResult || storedResultPack?.json !== suppliedResultPack?.json) {
      throw new WorkflowControlRuntimeError(
        "invocation_collision",
        `Invocation ${input.invocationId} result does not match its durable invocation record.`,
      );
    }
    timestamp(input.result.completedAt, "completedAt");
    if (current.status !== "running" && current.terminalReason !== "child_unknown_completion") {
      throw new WorkflowControlRuntimeError(
        "transition_invalid",
        `Repeat ${current.id} cannot fold a known child from ${current.status}.`,
      );
    }
    const iteration = current.startedIterations;
    if (iteration < 1 || current.completedIterations !== iteration - 1) {
      throw new WorkflowControlRuntimeError(
        "persisted_state_invalid",
        `Repeat ${current.id} has invalid iteration counters.`,
      );
    }
    let status: WorkflowRepeatController["status"];
    let terminalReason: string | null = null;
    let disposition: ControllerDisposition;
    let predicateValueJson: string | null = null;
    let predicateValueDigest: string | null = null;
    let predicateMatched: number | null = null;
    let mappedOutputDigest: string | null = null;
    let outputDigest: string | null = null;
    let finalInvocationId: string | null = null;
    let outcome: WorkflowRepeatIterationResult["outcome"];

    if (input.result.status === "succeeded") {
      if (!Object.hasOwn(input.result.outputs, current.until.outputId)) {
        throw new WorkflowControlRuntimeError(
          "input_invalid",
          `Invocation ${input.invocationId} omitted repeat predicate output ${current.until.outputId}.`,
        );
      }
      const predicateValue = input.result.outputs[current.until.outputId];
      const predicate = strictJsonPack(predicateValue, "child predicate output");
      const matched = strictJsonEqual(predicateValue, current.until.value);
      predicateValueJson = predicate.json;
      predicateValueDigest = predicate.digest;
      predicateMatched = matched ? 1 : 0;
      const mapped: Record<string, unknown> = {};
      for (const binding of current.outputBindings) {
        if (!Object.hasOwn(input.result.outputs, binding.workflowOutputId)) {
          throw new WorkflowControlRuntimeError(
            "input_invalid",
            `Invocation ${input.invocationId} omitted mapped output ${binding.workflowOutputId}.`,
          );
        }
        mapped[binding.stepOutputId] = structuredClone(
          input.result.outputs[binding.workflowOutputId],
        );
      }
      mappedOutputDigest = strictJsonPack(mapped, "mapped repeat output").digest;
      if (matched) {
        status = "succeeded";
        outcome = "matched";
        disposition = "succeed";
        outputDigest = mappedOutputDigest;
        finalInvocationId = input.invocationId;
      } else if (iteration >= current.maxIterations) {
        terminalReason = "repeat_exhausted";
        outcome = "continue";
        if (current.onExhausted === "needs_attention") {
          status = "needs_attention";
          disposition = "needs_attention";
        } else {
          status = "exhausted";
          disposition = "fail";
        }
      } else {
        status = "running";
        outcome = "continue";
        disposition = "continue";
      }
    } else {
      status = "failed";
      terminalReason = input.result.status === "cancelled" ? "child_cancelled" : "child_failed";
      outcome = input.result.status === "cancelled" ? "child_cancelled" : "failed";
      disposition = "fail";
    }

    db.prepare(
      `INSERT INTO workflow_execution_repeat_results
       (repeat_id, iteration, invocation_id, child_run_id, child_result_digest,
        predicate_value_json, predicate_value_digest, predicate_matched,
        mapped_output_digest, outcome, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      current.id,
      iteration,
      input.invocationId,
      input.result.childRunId,
      input.result.resultDigest,
      predicateValueJson,
      predicateValueDigest,
      predicateMatched,
      mappedOutputDigest,
      outcome,
      input.result.completedAt,
    );
    const terminal = status !== "running";
    const update = db
      .prepare(
        `UPDATE workflow_execution_repeats
         SET completed_iterations = ?, active_invocation_id = NULL, status = ?,
             terminal_reason = ?, output_digest = ?, final_invocation_id = ?,
             updated_at = ?, completed_at = ?
         WHERE id = ? AND controller_digest = ? AND active_invocation_id = ?
           AND started_iterations = ? AND completed_iterations = ?
           AND status IN ('running', 'needs_attention') AND resume_state = 'eligible'`,
      )
      .run(
        iteration,
        status,
        terminalReason,
        outputDigest,
        finalInvocationId,
        input.result.completedAt,
        terminal && status !== "needs_attention" ? input.result.completedAt : null,
        current.id,
        current.controllerDigest,
        input.invocationId,
        iteration,
        iteration - 1,
      );
    if (update.changes !== 1) {
      throw new WorkflowControlRuntimeError(
        "transition_invalid",
        `Repeat ${current.id} lost its child-result transition race.`,
      );
    }
    return { repeat: requireRepeat(current.id), disposition, applied: true };
  };

  const expireRepeat = (input: {
    id: string;
    at: string;
  }): {
    repeat: WorkflowRepeatController;
    disposition: ControllerDisposition;
    childCancellationId?: string;
    applied: boolean;
  } => {
    requireTransaction();
    const current = requireRepeat(input.id);
    const at = timestamp(input.at, "at");
    if (
      current.resumeState !== "eligible" ||
      current.status !== "running" ||
      at < timestamp(current.deadlineAt, "deadlineAt")
    ) {
      return { repeat: current, disposition: "none", applied: false };
    }
    const status = current.onTimeout === "needs_attention" ? "needs_attention" : "timed_out";
    const disposition = current.onTimeout === "needs_attention" ? "needs_attention" : "fail";
    const update = db
      .prepare(
        `UPDATE workflow_execution_repeats
         SET status = ?, terminal_reason = 'control_timeout', updated_at = ?, completed_at = ?
         WHERE id = ? AND status = 'running' AND resume_state = 'eligible'
           AND deadline_at <= ?`,
      )
      .run(status, input.at, status === "timed_out" ? input.at : null, current.id, input.at);
    if (update.changes !== 1) {
      return { repeat: requireRepeat(current.id), disposition: "none", applied: false };
    }
    return {
      repeat: requireRepeat(current.id),
      disposition,
      ...(current.activeInvocationId ? { childCancellationId: current.activeInvocationId } : {}),
      applied: true,
    };
  };

  const cancelRepeat = (input: { id: string; reason: string; cancelledAt: string }) => {
    requireTransaction();
    const current = requireRepeat(input.id);
    requireId(input.reason, "reason");
    timestamp(input.cancelledAt, "cancelledAt");
    if (current.resumeState !== "eligible") {
      return { repeat: current, childCancellationId: undefined, applied: false };
    }
    if (["succeeded", "failed", "exhausted", "timed_out", "cancelled"].includes(current.status)) {
      return { repeat: current, childCancellationId: undefined, applied: false };
    }
    const update = db
      .prepare(
        `UPDATE workflow_execution_repeats
         SET status = 'cancelled', terminal_reason = ?, updated_at = ?, completed_at = ?,
             cancelled_at = ?
         WHERE id = ? AND status IN ('running', 'needs_attention')
           AND resume_state = 'eligible'`,
      )
      .run(input.reason, input.cancelledAt, input.cancelledAt, input.cancelledAt, current.id);
    return {
      repeat: requireRepeat(current.id),
      childCancellationId: current.activeInvocationId,
      applied: update.changes === 1,
    };
  };

  const corroborateDurableReceipt = (
    supplied: WorkflowTriggerReceipt,
  ): WorkflowTriggerReceipt | undefined => {
    const row = db
      .prepare("SELECT * FROM workflow_trigger_receipts WHERE id = ?")
      .get(supplied.id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const durable: WorkflowTriggerReceipt = {
      id: text(row.id),
      contract: {
        capabilityId: text(row.event_capability_id),
        version: integer(row.event_contract_version, "event_contract_version", 1),
      },
      integrationId: text(row.integration_id),
      factId: text(row.fact_id),
      factDigest: text(row.fact_digest) as `sha256:${string}`,
      fields: parseJson(row.fields_json, "fields_json"),
      actor: parseJson(row.actor_json, "actor_json"),
      observedAt: text(row.observed_at),
      acceptedAt: text(row.accepted_at),
    };
    const { ingressAuthority: _ignored, ...suppliedCore } = supplied;
    const durablePack = strictJsonPack(
      durable,
      `durable receipt ${supplied.id}`,
      "persisted_state_invalid",
    );
    const suppliedPack = strictJsonPack(suppliedCore, `receipt ${supplied.id}`);
    if (durablePack.json !== suppliedPack.json) {
      throw new WorkflowControlRuntimeError(
        "receipt_collision",
        `Receipt ${supplied.id} does not match its complete durable receipt bytes.`,
      );
    }
    return durable;
  };

  const recordReceiptIngressAuthority = (input: {
    receipt: WorkflowTriggerReceipt;
  }): { created: boolean; authority: WorkflowExternalEventIngressAuthority } => {
    requireTransaction();
    const authority = input.receipt.ingressAuthority;
    if (!authority) {
      throw new WorkflowControlRuntimeError(
        "input_invalid",
        "A legacy receipt without ingress authority cannot be upgraded for strict waits.",
      );
    }
    requireId(input.receipt.id, "receipt.id");
    requireId(authority.definitionId, "authority.definitionId");
    positiveInteger(authority.definitionVersion, "authority.definitionVersion");
    requireId(authority.bindingDigest, "authority.bindingDigest");
    const durable = corroborateDurableReceipt(input.receipt);
    if (!durable) {
      throw new WorkflowControlRuntimeError(
        "receipt_collision",
        `Receipt ${input.receipt.id} has no durable base receipt.`,
      );
    }
    timestamp(durable.acceptedAt, "receipt.acceptedAt");
    const existing = db
      .prepare("SELECT * FROM workflow_trigger_receipt_ingress_authority WHERE receipt_id = ?")
      .get(input.receipt.id) as Record<string, unknown> | undefined;
    if (existing) {
      const stored = authorityFromRow(existing);
      if (
        !strictJsonEqual(stored, authority) ||
        text(existing.recorded_at) !== durable.acceptedAt
      ) {
        throw new WorkflowControlRuntimeError(
          "receipt_authority_collision",
          `Receipt ${input.receipt.id} already has different ingress authority or acceptance time.`,
        );
      }
      return { created: false, authority: stored };
    }
    db.prepare(
      `INSERT INTO workflow_trigger_receipt_ingress_authority
       (receipt_id, definition_id, definition_version, binding_digest, recorded_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      input.receipt.id,
      authority.definitionId,
      authority.definitionVersion,
      authority.bindingDigest,
      durable.acceptedAt,
    );
    return { created: true, authority: structuredClone(authority) };
  };

  const receiptAuthority = (
    durable: WorkflowTriggerReceipt,
    suppliedAuthority: WorkflowExternalEventIngressAuthority | undefined,
  ): WorkflowExternalEventIngressAuthority | undefined => {
    const row = db
      .prepare("SELECT * FROM workflow_trigger_receipt_ingress_authority WHERE receipt_id = ?")
      .get(durable.id) as Record<string, unknown> | undefined;
    const stored = row ? authorityFromRow(row) : undefined;
    if (row && text(row.recorded_at) !== durable.acceptedAt) {
      throw new WorkflowControlRuntimeError(
        "persisted_state_invalid",
        `Receipt ${durable.id} authority time differs from its durable acceptance time.`,
      );
    }
    if (stored && suppliedAuthority && !strictJsonEqual(stored, suppliedAuthority)) {
      throw new WorkflowControlRuntimeError(
        "receipt_authority_collision",
        `Receipt ${durable.id} carries authority different from its durable record.`,
      );
    }
    if (row && row.route_kind !== undefined && row.route_kind !== "wait_eligible") {
      return undefined;
    }
    // Strict waits require the authority to have crossed the durable receipt
    // transaction boundary. A transient field alone is not admissible proof.
    return stored;
  };

  const waitEligible = (
    wait: WorkflowExternalWaitController,
    suppliedReceipt: WorkflowTriggerReceipt,
    acceptedThroughAt: string,
  ): WorkflowTriggerReceipt | undefined => {
    if (wait.status !== "open" || wait.resumeState !== "eligible") return undefined;
    const receipt = corroborateDurableReceipt(suppliedReceipt);
    if (!receipt) return undefined;
    const authority = receiptAuthority(receipt, suppliedReceipt.ingressAuthority);
    if (!authority || !strictJsonEqual(authority, wait.ingressAuthority)) return undefined;
    if (
      receipt.integrationId !== wait.integrationId ||
      receipt.contract.capabilityId !== wait.eventContract.capabilityId ||
      receipt.contract.version !== wait.eventContract.version
    ) {
      return undefined;
    }
    const observedAt = Date.parse(receipt.observedAt);
    const acceptedAt = Date.parse(receipt.acceptedAt);
    const acceptedThrough = Date.parse(acceptedThroughAt);
    if (
      !Number.isFinite(observedAt) ||
      !Number.isFinite(acceptedAt) ||
      !Number.isFinite(acceptedThrough) ||
      observedAt <= Date.parse(wait.notBeforeAt) ||
      acceptedAt > Date.parse(wait.deadlineAt) ||
      acceptedAt > acceptedThrough
    ) {
      return undefined;
    }
    if (
      !wait.predicates.every((predicate) => {
        if (!Object.hasOwn(receipt.fields, predicate.fieldId)) return false;
        const actual = receipt.fields[predicate.fieldId];
        return predicate.operator === "equals"
          ? strictJsonEqual(actual, predicate.value)
          : predicate.values.some((value) => strictJsonEqual(actual, value));
      })
    ) {
      return undefined;
    }
    const correlationValue =
      wait.correlation.kind === "fact"
        ? receipt.factId
        : wait.subjectFieldId
          ? receipt.fields[wait.subjectFieldId]
          : undefined;
    if (
      correlationValue === undefined ||
      !workflowExternalWaitCorrelationMatches(wait.correlation, correlationValue)
    ) {
      return undefined;
    }
    if (wait.applicability.kind === "context_revision") {
      if (
        receipt.fields[wait.applicability.eventContextFieldId] !==
          wait.applicability.eventContextId ||
        receipt.fields[wait.applicability.eventRevisionFieldId] !== wait.applicability.revisionId
      ) {
        return undefined;
      }
    }
    return wait.outputBindings.every((binding) => Object.hasOwn(receipt.fields, binding.fieldId))
      ? receipt
      : undefined;
  };

  const applyReceipt = (
    wait: WorkflowExternalWaitController,
    receipt: WorkflowTriggerReceipt,
    resolvedAt: string,
  ): { wait: WorkflowExternalWaitController; applied: boolean } => {
    const durableReceipt = waitEligible(wait, receipt, resolvedAt);
    if (!durableReceipt) return { wait, applied: false };
    timestamp(resolvedAt, "resolvedAt");
    const outputs = Object.fromEntries(
      wait.outputBindings.map((binding) => [
        binding.stepOutputId,
        structuredClone(durableReceipt.fields[binding.fieldId]),
      ]),
    );
    const output = strictJsonPack(outputs, "external wait output");
    const update = db
      .prepare(
        `UPDATE workflow_execution_external_waits
         SET status = 'matched', terminal_reason = NULL, matched_receipt_id = ?,
             matched_fact_id = ?, matched_fact_digest = ?, matched_observed_at = ?,
             matched_accepted_at = ?, output_json = ?, output_digest = ?,
             resolved_at = ?, updated_at = ?
         WHERE id = ? AND controller_digest = ? AND status = 'open'
           AND resume_state = 'eligible' AND matched_receipt_id IS NULL`,
      )
      .run(
        durableReceipt.id,
        durableReceipt.factId,
        durableReceipt.factDigest,
        durableReceipt.observedAt,
        durableReceipt.acceptedAt,
        output.json,
        output.digest,
        resolvedAt,
        resolvedAt,
        wait.id,
        wait.controllerDigest,
      );
    return { wait: requireWait(wait.id), applied: update.changes === 1 };
  };

  const earliestEligibleReceipt = (
    wait: WorkflowExternalWaitController,
    receipts: readonly WorkflowTriggerReceipt[],
    acceptedThroughAt: string,
  ) =>
    receipts
      .flatMap((receipt) => {
        const durable = waitEligible(wait, receipt, acceptedThroughAt);
        return durable ? [durable] : [];
      })
      .sort(
        (left, right) =>
          Date.parse(left.observedAt) - Date.parse(right.observedAt) ||
          Date.parse(left.acceptedAt) - Date.parse(right.acceptedAt) ||
          left.id.localeCompare(right.id),
      )[0];

  const openExternalWaitAndScan = (input: {
    wait: OpenWorkflowExternalWaitInput;
    receipts: readonly WorkflowTriggerReceipt[];
  }): { wait: WorkflowExternalWaitController; created: boolean; matched: boolean } => {
    requireTransaction();
    const definition = input.wait;
    requireId(definition.rootRunId, "rootRunId");
    requireId(definition.runId, "runId");
    requireId(definition.stepId, "stepId");
    requireId(definition.eventContract.capabilityId, "eventContract.capabilityId");
    positiveInteger(definition.eventContract.version, "eventContract.version");
    requireId(definition.integrationId, "integrationId");
    requireId(definition.ingressAuthority.definitionId, "ingressAuthority.definitionId");
    positiveInteger(
      definition.ingressAuthority.definitionVersion,
      "ingressAuthority.definitionVersion",
    );
    requireId(definition.ingressAuthority.bindingDigest, "ingressAuthority.bindingDigest");
    for (const predicate of definition.predicates) {
      const values = predicate.operator === "equals" ? [predicate.value] : predicate.values;
      values.forEach((value) => strictJsonPack(value, `predicate ${predicate.fieldId}`));
    }
    timestamp(definition.notBeforeAt, "notBeforeAt");
    const deadlineAt = effectiveDeadline(definition);
    const correlation = buildWorkflowExternalWaitCorrelation(
      definition.correlation.kind,
      definition.correlation.value,
    );
    const immutable = {
      rootRunId: definition.rootRunId,
      runId: definition.runId,
      stepId: definition.stepId,
      eventContract: definition.eventContract,
      integrationId: definition.integrationId,
      ingressAuthority: definition.ingressAuthority,
      predicates: definition.predicates,
      correlation,
      ...(definition.correlation.kind === "subject"
        ? { subjectFieldId: definition.correlation.subjectFieldId }
        : {}),
      applicability: definition.applicability,
      outputBindings: definition.outputBindings,
      onTimeout: definition.onTimeout,
      notBeforeAt: definition.notBeforeAt,
      deadlineAt,
      openedAt: definition.openedAt,
    };
    const controllerDigest = strictJsonPack(immutable, "external wait controller").digest;
    const id = waitId(definition);
    let current = getWait(id);
    let created = false;
    if (current) {
      if (current.controllerDigest !== controllerDigest) {
        throw new WorkflowControlRuntimeError(
          "controller_collision",
          `External wait ${id} already has different immutable bytes.`,
        );
      }
    } else {
      db.prepare(
        `INSERT INTO workflow_execution_external_waits
         (id, root_run_id, run_id, step_id, controller_digest, event_capability_id,
          event_contract_version, integration_id, ingress_definition_id,
          ingress_definition_version, ingress_binding_digest, predicates_json,
          correlation_kind, correlation_key_json, correlation_key_digest, subject_field_id,
          applicability_json, output_bindings_json, status, on_timeout, not_before_at,
          deadline_at, resume_state, opened_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?,
                 'eligible', ?, ?)`,
      ).run(
        id,
        definition.rootRunId,
        definition.runId,
        definition.stepId,
        controllerDigest,
        definition.eventContract.capabilityId,
        definition.eventContract.version,
        definition.integrationId,
        definition.ingressAuthority.definitionId,
        definition.ingressAuthority.definitionVersion,
        definition.ingressAuthority.bindingDigest,
        canonicalWorkflowJson(definition.predicates),
        correlation.kind,
        correlation.keyJson,
        correlation.keyDigest,
        definition.correlation.kind === "subject" ? definition.correlation.subjectFieldId : null,
        canonicalWorkflowJson(definition.applicability),
        canonicalWorkflowJson(definition.outputBindings),
        definition.onTimeout,
        definition.notBeforeAt,
        deadlineAt,
        definition.openedAt,
        definition.openedAt,
      );
      current = requireWait(id);
      created = true;
    }
    const receipt = earliestEligibleReceipt(current, input.receipts, definition.openedAt);
    if (!receipt) return { wait: current, created, matched: current.status === "matched" };
    const matched = applyReceipt(current, receipt, definition.openedAt);
    return {
      wait: matched.wait,
      created,
      matched: matched.applied || matched.wait.status === "matched",
    };
  };

  const matchReceiptAgainstOpenWaits = (
    receipt: WorkflowTriggerReceipt,
  ): readonly WorkflowExternalWaitController[] => {
    requireTransaction();
    const durableReceipt = corroborateDurableReceipt(receipt);
    if (!durableReceipt) return [];
    receiptAuthority(durableReceipt, receipt.ingressAuthority);
    const rows = db
      .prepare(
        `SELECT * FROM workflow_execution_external_waits
         WHERE status = 'open' AND resume_state = 'eligible'
           AND event_capability_id = ? AND event_contract_version = ? AND integration_id = ?
         ORDER BY opened_at, id`,
      )
      .all(
        durableReceipt.contract.capabilityId,
        durableReceipt.contract.version,
        durableReceipt.integrationId,
      ) as Record<string, unknown>[];
    return rows.flatMap((row) => {
      const matched = applyReceipt(waitFromRow(row), durableReceipt, durableReceipt.acceptedAt);
      return matched.applied ? [matched.wait] : [];
    });
  };

  const reconcileExternalWait = (input: {
    id: string;
    receipts: readonly WorkflowTriggerReceipt[];
    at: string;
  }): {
    wait: WorkflowExternalWaitController;
    disposition: ControllerDisposition;
    applied: boolean;
  } => {
    requireTransaction();
    const current = requireWait(input.id);
    timestamp(input.at, "at");
    if (current.status !== "open" || current.resumeState !== "eligible") {
      return { wait: current, disposition: "none", applied: false };
    }
    const receipt = earliestEligibleReceipt(current, input.receipts, input.at);
    if (receipt) {
      const matched = applyReceipt(current, receipt, input.at);
      return {
        wait: matched.wait,
        disposition: matched.applied ? "succeed" : "none",
        applied: matched.applied,
      };
    }
    if (Date.parse(input.at) < Date.parse(current.deadlineAt)) {
      return { wait: current, disposition: "none", applied: false };
    }
    const status = current.onTimeout === "needs_attention" ? "needs_attention" : "timed_out";
    const disposition = current.onTimeout === "needs_attention" ? "needs_attention" : "fail";
    const update = db
      .prepare(
        `UPDATE workflow_execution_external_waits
         SET status = ?, terminal_reason = 'control_timeout', resolved_at = ?, updated_at = ?
         WHERE id = ? AND status = 'open' AND resume_state = 'eligible'
           AND deadline_at <= ?`,
      )
      .run(status, input.at, input.at, current.id, input.at);
    return {
      wait: requireWait(current.id),
      disposition: update.changes === 1 ? disposition : "none",
      applied: update.changes === 1,
    };
  };

  const cancelExternalWait = (input: { id: string; reason: string; cancelledAt: string }) => {
    requireTransaction();
    const current = requireWait(input.id);
    requireId(input.reason, "reason");
    timestamp(input.cancelledAt, "cancelledAt");
    if (current.resumeState !== "eligible") {
      return { wait: current, applied: false };
    }
    if (current.status !== "open" && current.status !== "needs_attention") {
      return { wait: current, applied: false };
    }
    const update = db
      .prepare(
        `UPDATE workflow_execution_external_waits
         SET status = 'cancelled', terminal_reason = ?, resolved_at = ?, cancelled_at = ?,
             updated_at = ?
         WHERE id = ? AND status IN ('open', 'needs_attention')
           AND resume_state = 'eligible'`,
      )
      .run(input.reason, input.cancelledAt, input.cancelledAt, input.cancelledAt, current.id);
    return { wait: requireWait(current.id), applied: update.changes === 1 };
  };

  const interruptImportedControllers = (input: { interruptedAt: string }) => {
    requireTransaction();
    timestamp(input.interruptedAt, "interruptedAt");
    const repeats = db
      .prepare(
        `UPDATE workflow_execution_repeats
         SET resume_state = 'imported_interrupted', interrupted_at = ?, updated_at = ?
         WHERE resume_state = 'eligible' AND status IN ('running', 'needs_attention')`,
      )
      .run(input.interruptedAt, input.interruptedAt).changes;
    const waits = db
      .prepare(
        `UPDATE workflow_execution_external_waits
         SET resume_state = 'imported_interrupted', interrupted_at = ?, updated_at = ?
         WHERE resume_state = 'eligible' AND status IN ('open', 'needs_attention')`,
      )
      .run(input.interruptedAt, input.interruptedAt).changes;
    return { repeats, waits };
  };

  const listRecoverableControllers = (rootRunId?: string): WorkflowExecutionRecovery[] => {
    const recoveries: WorkflowExecutionRecovery[] = [];
    for (const repeat of listRepeats(rootRunId)) {
      if (repeat.resumeState !== "eligible" || repeat.status !== "needs_attention") continue;
      const kind =
        repeat.terminalReason === "repeat_exhausted"
          ? "repeat_exhausted"
          : repeat.terminalReason === "control_timeout"
            ? "control_timeout"
            : "child_unknown_completion";
      const base = {
        id: `workflow-control-recovery-${stableId(`${repeat.id}:${kind}`)}`,
        rootRunId: repeat.rootRunId,
        runId: repeat.runId,
        stepId: repeat.stepId,
        status: "open" as const,
        reason: repeat.terminalReason ?? "Repeat controller needs attention.",
        openedAt: repeat.updatedAt,
      };
      if (kind === "child_unknown_completion") {
        recoveries.push({
          ...base,
          kind,
          target: { kind: "controller", controllerKind: "repeat", controllerId: repeat.id },
          allowedActions: ["cancel", "fail", "retry_after_reconciliation"],
        });
      } else if (kind === "repeat_exhausted") {
        recoveries.push({
          ...base,
          kind,
          target: { kind: "controller", controllerKind: "repeat", controllerId: repeat.id },
          allowedActions: ["cancel", "fail"],
        });
      } else {
        recoveries.push({
          ...base,
          kind,
          target: { kind: "controller", controllerKind: "repeat", controllerId: repeat.id },
          allowedActions: ["cancel", "fail"],
        });
      }
    }
    for (const wait of listWaits(rootRunId)) {
      if (wait.resumeState !== "eligible" || wait.status !== "needs_attention") continue;
      recoveries.push({
        id: `workflow-control-recovery-${stableId(`${wait.id}:control_timeout`)}`,
        rootRunId: wait.rootRunId,
        runId: wait.runId,
        stepId: wait.stepId,
        target: { kind: "controller", controllerKind: "external_wait", controllerId: wait.id },
        kind: "control_timeout",
        status: "open",
        allowedActions: ["cancel", "fail"],
        reason: wait.terminalReason ?? "External wait needs attention.",
        openedAt: wait.updatedAt,
      });
    }
    return recoveries.sort(
      (left, right) =>
        left.openedAt.localeCompare(right.openedAt) || left.id.localeCompare(right.id),
    );
  };

  const listRecoverableRepeats = () =>
    listRepeats().filter(
      (repeat) =>
        repeat.resumeState === "eligible" &&
        (repeat.status === "running" || repeat.status === "needs_attention"),
    );

  const listRecoverableWaits = () =>
    listWaits().filter(
      (wait) =>
        wait.resumeState === "eligible" &&
        (wait.status === "open" || wait.status === "needs_attention"),
    );

  return {
    getRepeat,
    listRepeats,
    listRepeatResults,
    openRepeat,
    reserveNextIteration,
    foldIterationResult,
    expireRepeat,
    cancelRepeat,
    getWait,
    listWaits,
    recordReceiptIngressAuthority,
    openExternalWaitAndScan,
    matchReceiptAgainstOpenWaits,
    reconcileExternalWait,
    cancelExternalWait,
    interruptImportedControllers,
    listRecoverableControllers,
    listRecoverableRepeats,
    listRecoverableWaits,
  };
}

export type WorkflowControlRuntimeStore = ReturnType<typeof createWorkflowControlRuntimeStore>;
