/**
 * The first durable procedure the workflow overseer runs: drive one pull request
 * to a human-confirmed ready-to-merge state.
 *
 * The reducer here is pure and deterministic. It takes (definition, run, signal)
 * and returns the next run plus typed effects; it never reads a clock, never
 * generates randomness, and never performs I/O. Every timestamp and every
 * generated id is derived from the signal being folded in and from state already
 * in the run, so replaying a persisted signal log after a crash reproduces both
 * the run and the exact effect sequence.
 *
 * The graph walk (dependencies, evidence gating, retries, timers, gates) is
 * generic over any `ProcedureDefinition`. What is specific to pull-request
 * readiness is the mapping from normalized signals to evidence — that mapping
 * lives in `applySignal` below.
 */
import {
  defineProcedure,
  findProcedureStep,
  hasValidEvidence,
  isTerminalProcedureRunStatus,
  stepEvidenceScope,
  type DecisionRequest,
  type Evidence,
  type EvidenceKind,
  type ProcedureDefinition,
  type ProcedureRun,
  type ProcedureRunStatus,
  type ProcedureStepDefinition,
  type StepAttempt,
  type StepRun,
  type WorkflowEffect,
  type WorkflowReduction,
  type WorkflowSignal,
  type WorkflowSignalOfType,
  type WorkflowSubject,
  workflowSignalKey,
  isSameWorkflowSubject,
} from "./workflow-domain";

export const PR_READINESS_PROCEDURE_ID = "pull-request-readiness";

/**
 * The smallest procedure that is actually useful: confirm the head is synced,
 * gather the three pieces of head-scoped readiness evidence (checks, review,
 * preview), then ask a human to confirm. Every piece of evidence is SHA-scoped,
 * so a new push invalidates the lot and the procedure re-gathers it.
 */
export const PR_READINESS_PROCEDURE: ProcedureDefinition = defineProcedure({
  id: PR_READINESS_PROCEDURE_ID,
  version: 1,
  title: "Pull request readiness",
  description: "Drive one pull request to a human-confirmed ready-to-merge state.",
  steps: [
    {
      kind: "deterministic",
      id: "sync_pull_request",
      title: "Sync pull request state",
      dependsOn: [],
      operation: "pull_request.sync",
    },
    {
      kind: "signal_wait",
      id: "checks",
      title: "Required checks pass",
      dependsOn: ["sync_pull_request"],
      awaitsSignal: "pull_request.checks_completed",
      producesEvidence: "tests_passed",
    },
    {
      kind: "review",
      id: "review",
      title: "Code review approved",
      dependsOn: ["sync_pull_request"],
      reviewer: "human",
      objective: "Approve the pull request at its current head.",
      producesEvidence: "review_approved",
    },
    {
      kind: "agent",
      id: "preview_smoke",
      title: "Verify the preview deployment",
      dependsOn: ["checks"],
      objective: "Smoke-test the preview deployment for this head and report pass or fail.",
      runtimeAdapter: "claude-code",
      producesEvidence: "preview_verified",
      retry: { maxAttempts: 3, backoffMs: 60_000 },
    },
    {
      kind: "human_gate",
      id: "merge_gate",
      title: "Confirm ready to merge",
      dependsOn: ["checks", "review", "preview_smoke"],
      requiresEvidence: ["tests_passed", "review_approved", "preview_verified"],
      producesEvidence: "merge_ready",
      question: "Readiness evidence is valid for this head. Mark this pull request ready to merge?",
      options: [
        { id: "ready", label: "Mark ready to merge", outcome: "approve" },
        { id: "hold", label: "Hold — not ready", outcome: "reject" },
      ],
    },
  ],
});

// ---------------------------------------------------------------------------
// Mutable draft used inside one reduction
// ---------------------------------------------------------------------------

type DraftStep = Omit<StepRun, "attempts"> & { attempts: StepAttempt[] };

type Draft = Omit<ProcedureRun, "steps" | "evidence" | "decisions" | "appliedSignalKeys"> & {
  steps: DraftStep[];
  evidence: Evidence[];
  decisions: DecisionRequest[];
  appliedSignalKeys: string[];
};

function toDraft(run: ProcedureRun): Draft {
  return {
    ...run,
    steps: run.steps.map((step) => ({ ...step, attempts: step.attempts.map((a) => ({ ...a })) })),
    evidence: run.evidence.map((item) => ({ ...item })),
    decisions: run.decisions.map((decision) => ({ ...decision })),
    appliedSignalKeys: [...run.appliedSignalKeys],
  };
}

function addMs(instant: string, milliseconds: number): string {
  return new Date(Date.parse(instant) + milliseconds).toISOString();
}

function findStep(draft: Draft, stepId: string | undefined): DraftStep | undefined {
  if (!stepId) return undefined;
  return draft.steps.find((step) => step.stepId === stepId);
}

function latestAttempt(step: DraftStep): StepAttempt | undefined {
  return step.attempts[step.attempts.length - 1];
}

function nextEvidenceId(draft: Draft): string {
  return `${draft.id}:evidence:${draft.evidence.length + 1}`;
}

function nextDecisionId(draft: Draft): string {
  return `${draft.id}:decision:${draft.decisions.length + 1}`;
}

function nextTimerId(draft: Draft, step: DraftStep): string {
  return `${draft.id}:${step.stepId}:timer:${draft.revision}`;
}

// ---------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------

type RecordEvidenceInput = {
  kind: EvidenceKind;
  /** Omitted for run-scoped evidence. */
  headSha?: string;
  observedAt: string;
  producedByStepId?: string;
  producedBySignalKey?: string;
  detail?: Record<string, unknown>;
};

/**
 * Append evidence unless an equivalent valid record already exists. Evidence is
 * recorded at the SHA it was observed for, even when that is not the run's
 * current head: a check that lands for a SHA the overseer has not yet been told
 * is the head must survive to satisfy the step once the head moves there.
 */
function recordEvidence(draft: Draft, input: RecordEvidenceInput): void {
  const scope: Evidence["scope"] =
    input.headSha === undefined ? { kind: "run" } : { kind: "head_sha", headSha: input.headSha };
  const duplicate = draft.evidence.some(
    (item) =>
      item.state === "valid" &&
      item.kind === input.kind &&
      item.scope.kind === scope.kind &&
      (scope.kind === "run" ||
        (item.scope.kind === "head_sha" && item.scope.headSha === scope.headSha)),
  );
  if (duplicate) return;
  draft.evidence.push({
    id: nextEvidenceId(draft),
    kind: input.kind,
    scope,
    state: "valid",
    producedByStepId: input.producedByStepId,
    producedBySignalKey: input.producedBySignalKey,
    observedAt: input.observedAt,
    detail: input.detail,
  });
}

// ---------------------------------------------------------------------------
// Step transitions
// ---------------------------------------------------------------------------

function succeedStep(
  draft: Draft,
  stepDef: ProcedureStepDefinition,
  step: DraftStep,
  at: string,
  options?: { headSha?: string; signalKey?: string },
): void {
  step.status = "succeeded";
  step.updatedAt = at;
  delete step.eligibleAt;
  delete step.timerId;
  delete step.decisionRequestId;
  if (!stepDef.producesEvidence) return;
  const scopedToHead = stepEvidenceScope(stepDef) === "head_sha";
  recordEvidence(draft, {
    kind: stepDef.producesEvidence,
    headSha: scopedToHead ? (options?.headSha ?? draft.headSha) : undefined,
    observedAt: at,
    producedByStepId: step.stepId,
    producedBySignalKey: options?.signalKey,
  });
}

/**
 * Return a step to `pending`, abandoning whatever it was parked on. Used when the
 * head SHA moves: work in flight for the old head is no longer meaningful, but
 * its attempt history is kept so the audit trail survives.
 */
function resetStep(
  draft: Draft,
  step: DraftStep,
  at: string,
  reason: string,
  effects: WorkflowEffect[],
): void {
  const attempt = latestAttempt(step);
  if (step.status === "running" && attempt?.status === "running") {
    attempt.status = "abandoned";
    attempt.endedAt = at;
    attempt.reason = reason;
    effects.push({
      kind: "abandon_attempt",
      runId: draft.id,
      stepId: step.stepId,
      attempt: attempt.attempt,
      reason,
    });
  }
  if (step.status === "waiting_timer" && step.timerId) {
    effects.push({
      kind: "cancel_timer",
      runId: draft.id,
      stepId: step.stepId,
      timerId: step.timerId,
      reason,
    });
  }
  if (step.status === "waiting_decision" && step.decisionRequestId) {
    const decision = draft.decisions.find((item) => item.id === step.decisionRequestId);
    if (decision?.status === "open") {
      decision.status = "withdrawn";
      decision.resolvedAt = at;
      decision.note = reason;
      effects.push({
        kind: "withdraw_decision_request",
        runId: draft.id,
        stepId: step.stepId,
        decisionRequestId: decision.id,
        reason,
      });
    }
  }
  step.status = "pending";
  delete step.eligibleAt;
  delete step.timerId;
  delete step.decisionRequestId;
  step.updatedAt = at;
}

function failStep(draft: Draft, step: DraftStep, at: string, reason: string): void {
  step.status = "failed";
  step.updatedAt = at;
  delete step.eligibleAt;
  delete step.timerId;
  delete step.decisionRequestId;
  draft.terminalReason = reason;
}

// ---------------------------------------------------------------------------
// Signal application (pull-request specific)
// ---------------------------------------------------------------------------

function applyHeadChanged(
  definition: ProcedureDefinition,
  draft: Draft,
  signal: WorkflowSignalOfType<"pull_request.head_changed">,
  effects: WorkflowEffect[],
): void {
  const nextHead = signal.headSha;
  // A redelivery that reports the head the run already tracks changes nothing;
  // it is still recorded in the dedup ledger by the caller.
  if (!nextHead || nextHead === draft.headSha) return;
  draft.headSha = nextHead;

  for (const item of draft.evidence) {
    if (item.state !== "valid") continue;
    if (item.scope.kind !== "head_sha") continue;
    // Exact-SHA rule: evidence already recorded for the incoming head survives.
    if (item.scope.headSha === nextHead) continue;
    item.state = "invalidated";
    item.invalidatedAt = signal.observedAt;
    item.invalidationReason = "head_changed";
  }

  for (const step of draft.steps) {
    const stepDef = findProcedureStep(definition, step.stepId);
    if (!stepDef) continue;
    if (step.status === "succeeded" && stepEvidenceScope(stepDef) === "run") continue;
    resetStep(draft, step, signal.observedAt, "head_changed", effects);
  }
}

/**
 * Whether an executor report may be believed about `attempt`.
 *
 * Correlation is exact and every clause is load-bearing. An executor reports
 * asynchronously, so by the time its report lands the head may have moved, the
 * attempt may have been abandoned and restarted, or the report may be a replay
 * of an older attempt. Accepting a report that only *partly* identifies itself
 * would let work performed against one head be recorded as evidence for another
 * — which is precisely the invariant SHA-scoped evidence exists to hold.
 *
 * Signals reach here after crossing a JSON boundary, so the `typeof` checks are
 * not redundant with the `WorkflowSignal` union: they reject malformed input the
 * type system only constrains at compile time.
 */
function correlatesToAttempt(
  signal: WorkflowSignalOfType<"step.succeeded" | "step.failed">,
  attempt: StepAttempt,
): boolean {
  // Attempt identity must be present and must name the in-flight attempt.
  if (typeof signal.attempt !== "number" || signal.attempt !== attempt.attempt) return false;
  // Head identity must be present and must match the head the attempt ran against.
  if (typeof signal.headSha !== "string" || signal.headSha !== attempt.headSha) return false;
  return true;
}

function applyExecutorOutcome(
  definition: ProcedureDefinition,
  draft: Draft,
  signal: WorkflowSignalOfType<"step.succeeded" | "step.failed">,
  effects: WorkflowEffect[],
): void {
  const step = findStep(draft, signal.stepId);
  if (!step || step.status !== "running") return;
  const stepDef = findProcedureStep(definition, step.stepId);
  if (!stepDef) return;
  const attempt = latestAttempt(step);
  if (!attempt || attempt.status !== "running") return;
  // A stale, superseded, or under-identified report is inert: it must not touch
  // the step, its evidence, or the effect list.
  if (!correlatesToAttempt(signal, attempt)) return;

  attempt.endedAt = signal.observedAt;

  if (signal.type === "step.succeeded") {
    attempt.status = "succeeded";
    succeedStep(draft, stepDef, step, signal.observedAt, {
      headSha: attempt.headSha,
      signalKey: workflowSignalKey(signal),
    });
    return;
  }

  attempt.status = "failed";
  attempt.reason = signal.reason ?? "executor_reported_failure";
  const attemptsAtHead = step.attempts.filter((item) => item.headSha === draft.headSha).length;
  const maxAttempts = stepDef.retry?.maxAttempts ?? 1;
  if (stepDef.retry && attemptsAtHead < maxAttempts) {
    const delay = stepDef.retry.backoffMs * 2 ** (attemptsAtHead - 1);
    step.status = "waiting_timer";
    step.eligibleAt = addMs(signal.observedAt, delay);
    step.timerId = nextTimerId(draft, step);
    step.updatedAt = signal.observedAt;
    effects.push({
      kind: "schedule_timer",
      runId: draft.id,
      stepId: step.stepId,
      timerId: step.timerId,
      fireAt: step.eligibleAt,
      purpose: "retry",
    });
    return;
  }
  failStep(draft, step, signal.observedAt, `step_failed:${step.stepId}`);
}

function applyTimerFired(
  definition: ProcedureDefinition,
  draft: Draft,
  signal: WorkflowSignalOfType<"timer.fired">,
): void {
  const step = findStep(draft, signal.stepId);
  if (!step || step.status !== "waiting_timer") return;
  const stepDef = findProcedureStep(definition, step.stepId);
  if (!stepDef) return;
  // A timer that was cancelled and re-armed carries a different id; only a fire
  // naming the currently armed timer may resume the step.
  if (step.timerId !== undefined && signal.timerId !== step.timerId) return;
  // Not yet eligible: the timer fired early, so the step stays parked.
  if (step.eligibleAt && Date.parse(signal.observedAt) < Date.parse(step.eligibleAt)) return;

  delete step.eligibleAt;
  delete step.timerId;
  step.updatedAt = signal.observedAt;
  if (stepDef.kind === "timer_wait") {
    succeedStep(draft, stepDef, step, signal.observedAt, { signalKey: workflowSignalKey(signal) });
    return;
  }
  // Retry backoff elapsed: the advance pass starts the next attempt.
  step.status = "pending";
}

function applyDecisionRecorded(
  definition: ProcedureDefinition,
  draft: Draft,
  signal: WorkflowSignalOfType<"human.decision_recorded">,
): void {
  const decision = draft.decisions.find((item) => item.id === signal.decisionRequestId);
  if (!decision || decision.status !== "open") return;
  const option = decision.options.find((item) => item.id === signal.optionId);
  if (!option) return;

  decision.status = "resolved";
  decision.resolvedAt = signal.observedAt;
  decision.selectedOptionId = option.id;
  if (signal.decidedBy) decision.decidedBy = signal.decidedBy;

  const step = findStep(draft, decision.stepId);
  if (!step || step.status !== "waiting_decision") return;
  const stepDef = findProcedureStep(definition, step.stepId);
  if (!stepDef) return;

  if (option.outcome === "approve") {
    succeedStep(draft, stepDef, step, signal.observedAt, {
      headSha: decision.headSha,
      signalKey: workflowSignalKey(signal),
    });
    return;
  }
  failStep(draft, step, signal.observedAt, `decision_rejected:${step.stepId}`);
}

function applySignal(
  definition: ProcedureDefinition,
  draft: Draft,
  signal: WorkflowSignal,
  effects: WorkflowEffect[],
): void {
  switch (signal.type) {
    case "pull_request.head_changed":
      applyHeadChanged(definition, draft, signal, effects);
      return;
    case "pull_request.checks_completed":
      // Only a successful conclusion is evidence, and only when it names the head
      // it ran against. Everything else is still recorded in the dedup ledger so
      // the same fact is never re-processed.
      if (signal.outcome === "success" && typeof signal.headSha === "string" && signal.headSha) {
        recordEvidence(draft, {
          kind: "tests_passed",
          headSha: signal.headSha,
          observedAt: signal.observedAt,
          producedBySignalKey: workflowSignalKey(signal),
          detail: signal.detail,
        });
      }
      return;
    case "pull_request.review_submitted":
      if (signal.outcome === "approved" && typeof signal.headSha === "string" && signal.headSha) {
        recordEvidence(draft, {
          kind: "review_approved",
          headSha: signal.headSha,
          observedAt: signal.observedAt,
          producedBySignalKey: workflowSignalKey(signal),
          detail: signal.detail,
        });
      }
      return;
    case "step.succeeded":
    case "step.failed":
      applyExecutorOutcome(definition, draft, signal, effects);
      return;
    case "timer.fired":
      applyTimerFired(definition, draft, signal);
      return;
    case "human.decision_recorded":
      applyDecisionRecorded(definition, draft, signal);
      return;
  }
}

// ---------------------------------------------------------------------------
// Graph advance (generic over the definition)
// ---------------------------------------------------------------------------

function dependenciesSatisfied(draft: Draft, stepDef: ProcedureStepDefinition): boolean {
  return stepDef.dependsOn.every(
    (dependencyId) => findStep(draft, dependencyId)?.status === "succeeded",
  );
}

function requiredEvidenceSatisfied(draft: Draft, stepDef: ProcedureStepDefinition): boolean {
  return (stepDef.requiresEvidence ?? []).every((kind) =>
    hasValidEvidence(draft.evidence, kind, draft.headSha),
  );
}

function startAttempt(
  draft: Draft,
  stepDef: ProcedureStepDefinition,
  step: DraftStep,
  at: string,
  effects: WorkflowEffect[],
): void {
  const attempt: StepAttempt = {
    attempt: step.attempts.length + 1,
    status: "running",
    headSha: draft.headSha,
    startedAt: at,
  };
  step.attempts.push(attempt);
  step.status = "running";
  step.updatedAt = at;

  if (stepDef.kind === "deterministic") {
    effects.push({
      kind: "run_deterministic_step",
      runId: draft.id,
      stepId: step.stepId,
      attempt: attempt.attempt,
      operation: stepDef.operation,
      headSha: draft.headSha,
    });
    return;
  }
  if (stepDef.kind === "agent") {
    effects.push({
      kind: "run_agent_step",
      runId: draft.id,
      stepId: step.stepId,
      attempt: attempt.attempt,
      objective: stepDef.objective,
      runtimeAdapter: stepDef.runtimeAdapter,
      providerInstanceId: stepDef.providerInstanceId,
      headSha: draft.headSha,
    });
    return;
  }
  if (stepDef.kind === "subprocedure") {
    effects.push({
      kind: "start_subprocedure",
      runId: draft.id,
      stepId: step.stepId,
      attempt: attempt.attempt,
      procedureId: stepDef.procedureId,
      procedureVersion: stepDef.procedureVersion,
      headSha: draft.headSha,
    });
  }
}

/** Returns true when the step moved, so the advance pass runs again. */
function advanceStep(
  draft: Draft,
  stepDef: ProcedureStepDefinition,
  step: DraftStep,
  at: string,
  effects: WorkflowEffect[],
): boolean {
  switch (stepDef.kind) {
    case "signal_wait":
    case "review": {
      // Evidence first: an approval or a passing check already recorded for the
      // current head completes the step without asking for it again.
      if (hasValidEvidence(draft.evidence, stepDef.producesEvidence, draft.headSha)) {
        succeedStep(draft, stepDef, step, at);
        return true;
      }
      if (step.status !== "pending") return false;
      step.status = "waiting_signal";
      step.updatedAt = at;
      effects.push(
        stepDef.kind === "signal_wait"
          ? {
              kind: "await_signal",
              runId: draft.id,
              stepId: step.stepId,
              signalType: stepDef.awaitsSignal,
              headSha: draft.headSha,
            }
          : {
              kind: "request_review",
              runId: draft.id,
              stepId: step.stepId,
              reviewer: stepDef.reviewer,
              objective: stepDef.objective,
              headSha: draft.headSha,
            },
      );
      return true;
    }
    case "timer_wait": {
      if (step.status !== "pending") return false;
      step.status = "waiting_timer";
      step.eligibleAt = addMs(at, stepDef.delayMs);
      step.timerId = nextTimerId(draft, step);
      step.updatedAt = at;
      effects.push({
        kind: "schedule_timer",
        runId: draft.id,
        stepId: step.stepId,
        timerId: step.timerId,
        fireAt: step.eligibleAt,
        purpose: "timer_wait",
      });
      return true;
    }
    case "human_gate": {
      if (step.status !== "pending") return false;
      const decision: DecisionRequest = {
        id: nextDecisionId(draft),
        stepId: step.stepId,
        question: stepDef.question,
        options: stepDef.options,
        status: "open",
        headSha: draft.headSha,
        requestedAt: at,
      };
      draft.decisions.push(decision);
      step.status = "waiting_decision";
      step.decisionRequestId = decision.id;
      step.updatedAt = at;
      effects.push({
        kind: "open_decision_request",
        runId: draft.id,
        stepId: step.stepId,
        decisionRequestId: decision.id,
        question: decision.question,
        options: decision.options,
        headSha: draft.headSha,
      });
      return true;
    }
    default: {
      if (step.status !== "pending") return false;
      startAttempt(draft, stepDef, step, at, effects);
      return true;
    }
  }
}

function advance(
  definition: ProcedureDefinition,
  draft: Draft,
  at: string,
  effects: WorkflowEffect[],
): void {
  // Each pass can only move a step forward, and a step has a bounded number of
  // forward moves per reduction, so this terminates; the guard is structural.
  const maxPasses = definition.steps.length + 2;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    let progressed = false;
    for (const stepDef of definition.steps) {
      const step = findStep(draft, stepDef.id);
      if (!step) continue;
      if (step.status === "succeeded" || step.status === "failed") continue;
      if (!dependenciesSatisfied(draft, stepDef)) continue;
      if (!requiredEvidenceSatisfied(draft, stepDef)) continue;
      if (advanceStep(draft, stepDef, step, at, effects)) progressed = true;
    }
    if (!progressed) return;
  }
}

function deriveStatus(draft: Draft): ProcedureRunStatus {
  if (draft.steps.some((step) => step.status === "failed")) return "failed";
  if (draft.steps.every((step) => step.status === "succeeded")) return "succeeded";
  // A waiting human outranks background execution: the run needs a person.
  if (draft.steps.some((step) => step.status === "waiting_decision")) return "gated";
  if (draft.steps.some((step) => step.status === "running")) return "running";
  if (
    draft.steps.some((step) => step.status === "waiting_signal" || step.status === "waiting_timer")
  )
    return "waiting";
  return "running";
}

function finish(
  draft: Draft,
  previousStatus: ProcedureRunStatus,
  at: string,
  effects: WorkflowEffect[],
): ProcedureRun {
  draft.status = deriveStatus(draft);
  draft.updatedAt = at;
  if (
    isTerminalProcedureRunStatus(draft.status) &&
    !isTerminalProcedureRunStatus(previousStatus) &&
    draft.status !== "cancelled"
  ) {
    effects.push({
      kind: "finalize_run",
      runId: draft.id,
      status: draft.status,
      reason: draft.terminalReason,
    });
  }
  return draft;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export type StartProcedureRunInput = {
  runId: string;
  workstreamId: string;
  subject: WorkflowSubject;
  /** Head SHA the run is opened against. */
  headSha: string;
  startedAt: string;
};

/**
 * Open a run for a definition and advance it to its first parked state. Returns
 * the run plus the effects the host must perform to get work moving.
 */
export function startProcedureRun(
  definition: ProcedureDefinition,
  input: StartProcedureRunInput,
): WorkflowReduction {
  const draft: Draft = {
    id: input.runId,
    workstreamId: input.workstreamId,
    procedureId: definition.id,
    procedureVersion: definition.version,
    procedureDigest: definition.digest,
    subject: input.subject,
    headSha: input.headSha,
    status: "running",
    steps: definition.steps.map((step) => ({
      stepId: step.id,
      kind: step.kind,
      status: "pending",
      attempts: [],
      updatedAt: input.startedAt,
    })),
    evidence: [],
    decisions: [],
    appliedSignalKeys: [],
    revision: 0,
    createdAt: input.startedAt,
    updatedAt: input.startedAt,
  };
  const effects: WorkflowEffect[] = [];
  advance(definition, draft, input.startedAt, effects);
  return { run: finish(draft, "running", input.startedAt, effects), effects, applied: true };
}

/**
 * Fold one normalized signal into a run.
 *
 * Pure: the same (definition, run, signal) always yields the same run and the
 * same effects. Duplicate deliveries, signals for another subject, and signals
 * arriving after the run is terminal are dropped with the input run returned
 * unchanged by reference.
 */
export function reduceProcedureRun(
  definition: ProcedureDefinition,
  run: ProcedureRun,
  signal: WorkflowSignal,
): WorkflowReduction {
  if (definition.id !== run.procedureId || definition.version !== run.procedureVersion) {
    throw new Error(
      `procedure mismatch: run ${run.id} expects ${run.procedureId}@${run.procedureVersion}, got ${definition.id}@${definition.version}`,
    );
  }
  if (definition.digest !== run.procedureDigest) {
    throw new Error(
      `procedure definition drift: run ${run.id} was started against ${run.procedureDigest}, definition is ${definition.digest}`,
    );
  }
  // Routing first: a signal for another subject was never this run's to consider.
  if (!isSameWorkflowSubject(run.subject, signal.subject)) {
    return { run, effects: [], applied: false, ignoredReason: "subject_mismatch" };
  }

  // Deduplication BEFORE terminality, deliberately.
  //
  // A key already in the ledger is a fact this run has provably folded in, and
  // that stays true forever — including after the very signal that terminalized
  // the run. Checking terminal first would answer `run_terminal` to a caller
  // redelivering the exact fact it already delivered, which is the redelivery
  // the durable-delivery guarantee exists to make safe: a lost response would
  // become indistinguishable from an unrelated late event, and a client could
  // not tell "you already have this" from "too late, something else happened".
  const key = workflowSignalKey(signal);
  if (run.appliedSignalKeys.includes(key)) {
    return { run, effects: [], applied: false, ignoredReason: "duplicate_delivery" };
  }

  // A genuinely NEW fact arriving after the run closed is late, not duplicate.
  if (isTerminalProcedureRunStatus(run.status)) {
    return { run, effects: [], applied: false, ignoredReason: "run_terminal" };
  }

  const draft = toDraft(run);
  draft.appliedSignalKeys.push(key);
  draft.revision += 1;
  const effects: WorkflowEffect[] = [];
  applySignal(definition, draft, signal, effects);
  advance(definition, draft, signal.observedAt, effects);
  return { run: finish(draft, run.status, signal.observedAt, effects), effects, applied: true };
}

/**
 * Replay a persisted signal log over a starting run. This is the crash-recovery
 * path: the daemon durably records the run it opened and every signal it
 * accepted, then rebuilds current state — and the effects still owed — by
 * replaying them here.
 */
export function replayProcedureRun(
  definition: ProcedureDefinition,
  run: ProcedureRun,
  signals: readonly WorkflowSignal[],
): { run: ProcedureRun; effects: WorkflowEffect[] } {
  let current = run;
  const effects: WorkflowEffect[] = [];
  for (const signal of signals) {
    const reduction = reduceProcedureRun(definition, current, signal);
    current = reduction.run;
    effects.push(...reduction.effects);
  }
  return { run: current, effects };
}
