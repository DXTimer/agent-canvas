/**
 * Provider-neutral vocabulary for Agent Canvas's durable workflow overseer.
 *
 * The overseer owns long-running work that outlives any single agent turn: a
 * `Workstream` names the durable subject (today, one pull request), a versioned
 * `ProcedureDefinition` describes how that subject is driven to a conclusion,
 * and a `ProcedureRun` is the durable state of one execution of that definition.
 *
 * Executors are linked, never owners. A `StepAttempt` may point at a session, a
 * context-enabled Work run, or a plain daemon operation via `WorkflowExecutorRef`,
 * but the authoritative record of "what has happened and what may happen next"
 * lives entirely in the `ProcedureRun`. Losing an executor loses work in flight,
 * never durable procedure state; the overseer can always re-derive the next move
 * by replaying its signal log through a pure reducer.
 *
 * Nothing here performs side effects. Reducers return typed `WorkflowEffect`
 * values that a host (the daemon, in a later increment) is responsible for
 * running.
 */

/** Runtime adapters an agent step may be pinned to. */
import type { RuntimeAdapter } from "./runtime";

// ---------------------------------------------------------------------------
// Subjects
// ---------------------------------------------------------------------------

/**
 * The durable thing a workstream governs. Deliberately a closed union: the
 * overseer only understands subjects it can normalize signals for, and today
 * that is a single pull request.
 */
export type WorkflowSubject = {
  kind: "pull_request";
  /** `GitHubPullRequestRecord.id` — stable across head-SHA changes. */
  pullRequestId: string;
};

/** True when two subjects name the same durable thing. */
export function isSameWorkflowSubject(a: WorkflowSubject, b: WorkflowSubject): boolean {
  return a.kind === b.kind && a.pullRequestId === b.pullRequestId;
}

// ---------------------------------------------------------------------------
// Procedure definitions (immutable, versioned)
// ---------------------------------------------------------------------------

export const WORKFLOW_STEP_KINDS = [
  /** Runs a scripted, side-effecting operation the daemon owns end to end. */
  "deterministic",
  /** Delegates to an agent harness; the executor reports back as a step signal. */
  "agent",
  /** Requests a review (agent or human) and waits for a review verdict signal. */
  "review",
  /** Parks until a normalized external signal produces the evidence it needs. */
  "signal_wait",
  /** Parks until wall-clock time reaches an eligibility instant. */
  "timer_wait",
  /** Parks on an explicit human decision; the run reports `gated` while open. */
  "human_gate",
  /** Delegates to another versioned procedure run. */
  "subprocedure",
] as const;

export type WorkflowStepKind = (typeof WORKFLOW_STEP_KINDS)[number];

export const EVIDENCE_KINDS = [
  "tests_passed",
  "review_approved",
  "preview_verified",
  "merge_ready",
] as const;

export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/**
 * What a piece of evidence — and the step progress that produced it — is tied to.
 * `head_sha` evidence is invalidated the moment the subject's head SHA moves;
 * `run` evidence survives head changes (a policy acknowledgement, say).
 */
export const EVIDENCE_SCOPE_KINDS = ["head_sha", "run"] as const;
export type EvidenceScopeKind = (typeof EVIDENCE_SCOPE_KINDS)[number];

export type EvidenceScope = { kind: "head_sha"; headSha: string } | { kind: "run" };

export type RetryPolicy = {
  /** Attempts allowed per head SHA, inclusive of the first. */
  maxAttempts: number;
  /** Base backoff; the reducer doubles it per prior attempt at the same head. */
  backoffMs: number;
};

type ProcedureStepCommon = {
  id: string;
  title: string;
  /** Step ids that must have succeeded before this step may activate. */
  dependsOn: readonly string[];
  /** Evidence that must be valid at the run's current head before activation. */
  requiresEvidence?: readonly EvidenceKind[];
  /** Evidence recorded when this step succeeds. */
  producesEvidence?: EvidenceKind;
  /**
   * Whether this step's progress is tied to the head SHA (the default) or to the
   * run as a whole. Head-scoped progress is reset when the head SHA changes.
   */
  evidenceScope?: EvidenceScopeKind;
  retry?: RetryPolicy;
};

export type ProcedureStepDefinition =
  | (ProcedureStepCommon & {
      kind: "deterministic";
      /** Host-resolved operation name, e.g. `pull_request.sync`. */
      operation: string;
    })
  | (ProcedureStepCommon & {
      kind: "agent";
      objective: string;
      runtimeAdapter?: RuntimeAdapter;
      providerInstanceId?: string;
    })
  | (ProcedureStepCommon & {
      kind: "review";
      reviewer: "agent" | "human";
      objective: string;
      /** Evidence-driven completion: a review step must declare what it yields. */
      producesEvidence: EvidenceKind;
    })
  | (ProcedureStepCommon & {
      kind: "signal_wait";
      /** The normalized signal expected to produce this step's evidence. */
      awaitsSignal: WorkflowSignalType;
      producesEvidence: EvidenceKind;
    })
  | (ProcedureStepCommon & {
      kind: "timer_wait";
      /** Delay measured from the instant the step activates. */
      delayMs: number;
    })
  | (ProcedureStepCommon & {
      kind: "human_gate";
      question: string;
      options: readonly DecisionOption[];
    })
  | (ProcedureStepCommon & {
      kind: "subprocedure";
      procedureId: string;
      procedureVersion: number;
    });

export type DecisionOption = {
  id: string;
  label: string;
  /** Whether choosing this option lets the gate pass or fails the run. */
  outcome: "approve" | "reject";
};

/**
 * A frozen, versioned procedure. Definitions are never edited in place: a change
 * publishes a new `version`, so historical runs keep replaying against the exact
 * graph that produced them. `digest` is a content digest over the canonical
 * serialization, used to detect drift between a persisted run and the definition
 * it is replayed against — it is a consistency check, not a security boundary.
 */
export type ProcedureDefinition = {
  id: string;
  version: number;
  digest: string;
  title: string;
  description?: string;
  steps: readonly ProcedureStepDefinition[];
};

// ---------------------------------------------------------------------------
// Workstreams
// ---------------------------------------------------------------------------

export const WORKSTREAM_STATUSES = ["active", "paused", "closed"] as const;
export type WorkstreamStatus = (typeof WORKSTREAM_STATUSES)[number];

/**
 * The durable unit of oversight for one subject. A workstream outlives the
 * procedure runs it owns (a PR may be driven to readiness more than once) and is
 * the object a human reasons about in the UI.
 */
export type Workstream = {
  id: string;
  title: string;
  subject: WorkflowSubject;
  status: WorkstreamStatus;
  /** Procedure runs owned by this workstream, oldest first. */
  procedureRunIds: readonly string[];
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
};

// ---------------------------------------------------------------------------
// Executors (linked, never owners)
// ---------------------------------------------------------------------------

/**
 * A reference to whatever actually did the work for one attempt. These are
 * pointers for observability and cancellation only; the overseer never reads
 * durable procedure state back out of them.
 */
export type WorkflowExecutorRef =
  | { kind: "session"; sessionId: string; hostId?: string }
  | { kind: "context_work_run"; runId: string }
  | { kind: "daemon_operation"; operationId: string }
  | { kind: "procedure_run"; runId: string };

// ---------------------------------------------------------------------------
// Runs, steps, attempts
// ---------------------------------------------------------------------------

export const STEP_ATTEMPT_STATUSES = ["running", "succeeded", "failed", "abandoned"] as const;
export type StepAttemptStatus = (typeof STEP_ATTEMPT_STATUSES)[number];

export type StepAttempt = {
  /** 1-based, monotonic across the whole life of the step. */
  attempt: number;
  status: StepAttemptStatus;
  /** Head SHA this attempt was started against; retry budgets are per head. */
  headSha: string;
  executor?: WorkflowExecutorRef;
  startedAt: string;
  endedAt?: string;
  /** Set on `failed` (executor-reported) or `abandoned` (superseded by the overseer). */
  reason?: string;
};

export const STEP_RUN_STATUSES = [
  /** Dependencies or required evidence are not satisfied yet. */
  "pending",
  /** An attempt is in flight with a linked executor. */
  "running",
  /** Parked until a normalized signal produces this step's evidence. */
  "waiting_signal",
  /** Parked until `eligibleAt`; covers both retry backoff and `timer_wait`. */
  "waiting_timer",
  /** Parked on an open `DecisionRequest`. */
  "waiting_decision",
  "succeeded",
  "failed",
] as const;
export type StepRunStatus = (typeof STEP_RUN_STATUSES)[number];

export type StepRun = {
  stepId: string;
  kind: WorkflowStepKind;
  status: StepRunStatus;
  /** Full attempt history, including attempts abandoned by a head change. */
  attempts: readonly StepAttempt[];
  /** Earliest instant this step may resume; set while `waiting_timer`. */
  eligibleAt?: string;
  /** Timer armed for `eligibleAt`; set while `waiting_timer`. */
  timerId?: string;
  /** The open decision; set while `waiting_decision`. */
  decisionRequestId?: string;
  updatedAt: string;
};

export type Evidence = {
  id: string;
  kind: EvidenceKind;
  scope: EvidenceScope;
  state: "valid" | "invalidated";
  /** Step whose success recorded this evidence, when it came from a step. */
  producedByStepId?: string;
  /** Signal that recorded this evidence, when it came from outside. */
  producedBySignalKey?: string;
  observedAt: string;
  invalidatedAt?: string;
  invalidationReason?: string;
  detail?: Record<string, unknown>;
};

export const DECISION_REQUEST_STATUSES = ["open", "resolved", "withdrawn"] as const;
export type DecisionRequestStatus = (typeof DECISION_REQUEST_STATUSES)[number];

export type DecisionRequest = {
  id: string;
  stepId: string;
  question: string;
  options: readonly DecisionOption[];
  status: DecisionRequestStatus;
  /** Head SHA the decision was asked about; a head change withdraws it. */
  headSha: string;
  requestedAt: string;
  resolvedAt?: string;
  selectedOptionId?: string;
  decidedBy?: string;
  note?: string;
};

export const PROCEDURE_RUN_STATUSES = [
  /** At least one step is executing. */
  "running",
  /** Nothing to run; parked on a signal or a timer. */
  "waiting",
  /** Parked on a human decision. */
  "gated",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type ProcedureRunStatus = (typeof PROCEDURE_RUN_STATUSES)[number];

export type TerminalProcedureRunStatus = Extract<
  ProcedureRunStatus,
  "succeeded" | "failed" | "cancelled"
>;

export const TERMINAL_PROCEDURE_RUN_STATUSES: readonly TerminalProcedureRunStatus[] = [
  "succeeded",
  "failed",
  "cancelled",
];

export function isTerminalProcedureRunStatus(
  status: ProcedureRunStatus,
): status is TerminalProcedureRunStatus {
  return TERMINAL_PROCEDURE_RUN_STATUSES.includes(status as TerminalProcedureRunStatus);
}

/**
 * The durable state of one execution of a procedure. This record plus the
 * definition it names is sufficient to decide every subsequent move, which is
 * what makes crash-safe replay possible: reducing the same signal sequence over
 * the same starting run always yields the same run and the same effects.
 */
export type ProcedureRun = {
  id: string;
  workstreamId: string;
  procedureId: string;
  procedureVersion: number;
  /** `ProcedureDefinition.digest` at the time the run started. */
  procedureDigest: string;
  subject: WorkflowSubject;
  /** The head SHA all head-scoped progress is currently measured against. */
  headSha: string;
  status: ProcedureRunStatus;
  steps: readonly StepRun[];
  evidence: readonly Evidence[];
  decisions: readonly DecisionRequest[];
  /**
   * Dedup ledger: the `workflowSignalKey` of every signal already folded in.
   * Re-delivering a signal already listed here is a no-op.
   */
  appliedSignalKeys: readonly string[];
  /** Bumped once per applied signal; also seeds deterministic record ids. */
  revision: number;
  createdAt: string;
  updatedAt: string;
  /** Set when the run reaches a terminal status. */
  terminalReason?: string;
};

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

export const WORKFLOW_SIGNAL_TYPES = [
  "pull_request.head_changed",
  "pull_request.checks_completed",
  "pull_request.review_submitted",
  "step.succeeded",
  "step.failed",
  "human.decision_recorded",
  "timer.fired",
] as const;
export type WorkflowSignalType = (typeof WORKFLOW_SIGNAL_TYPES)[number];

/**
 * The system of record that observed the fact. This is deliberately NOT the
 * transport: a GitHub review is `github` whether it arrived by webhook or by
 * poll, so both deliveries collapse to one entry in the dedup ledger.
 */
export const WORKFLOW_SIGNAL_SOURCES = ["github", "executor", "human_control", "daemon"] as const;
export type WorkflowSignalSource = (typeof WORKFLOW_SIGNAL_SOURCES)[number];

/** How the observation reached the overseer. Never part of the dedup key. */
export const WORKFLOW_SIGNAL_DELIVERIES = ["webhook", "poll", "internal", "manual"] as const;
export type WorkflowSignalDelivery = (typeof WORKFLOW_SIGNAL_DELIVERIES)[number];

/** Provider-neutral conclusion of a required-checks run. */
export const PULL_REQUEST_CHECK_CONCLUSIONS = [
  "success",
  "failure",
  "cancelled",
  "timed_out",
  "neutral",
] as const;
export type PullRequestCheckConclusion = (typeof PULL_REQUEST_CHECK_CONCLUSIONS)[number];

/** Provider-neutral verdict of a submitted review. */
export const PULL_REQUEST_REVIEW_OUTCOMES = [
  "approved",
  "changes_requested",
  "commented",
  "dismissed",
] as const;
export type PullRequestReviewOutcome = (typeof PULL_REQUEST_REVIEW_OUTCOMES)[number];

/**
 * Fields carried by every normalized observation, whatever it is about.
 */
type WorkflowSignalCommon = {
  source: WorkflowSignalSource;
  /**
   * Stable identity of the OBSERVED FACT inside `source` — a review id, a check
   * suite id, a head SHA, a decision id, one timer fire. NOT a delivery/webhook
   * id: using a delivery id here would defeat deduplication, because the same
   * fact redelivered would look new.
   */
  sourceEventId: string;
  deliveredBy?: WorkflowSignalDelivery;
  subject: WorkflowSubject;
  observedAt: string;
  detail?: Record<string, unknown>;
};

/**
 * A normalized observation about a subject. Every provider-specific payload is
 * flattened into one of these variants before it reaches a reducer, so
 * procedures never learn provider vocabulary.
 *
 * This is a discriminated union rather than one wide optional-field record so
 * that correlation identity is a type-level fact. An executor outcome carries
 * BOTH the attempt it is reporting on and the head SHA that attempt ran against;
 * neither is optional, because a report that cannot be correlated exactly is not
 * evidence of anything. Signals still cross a JSON boundary before reaching the
 * reducer, so the reducer re-checks correlation at runtime — the union removes
 * whole classes of caller mistakes, it does not remove the need to validate
 * untrusted input.
 */
export type WorkflowSignal =
  | (WorkflowSignalCommon & {
      type: "pull_request.head_changed";
      /** The head the subject now points at. */
      headSha: string;
    })
  | (WorkflowSignalCommon & {
      type: "pull_request.checks_completed";
      /** The head the checks ran against — never assumed to be the current head. */
      headSha: string;
      outcome: PullRequestCheckConclusion;
    })
  | (WorkflowSignalCommon & {
      type: "pull_request.review_submitted";
      /** The head the review was submitted against. */
      headSha: string;
      outcome: PullRequestReviewOutcome;
    })
  | (WorkflowSignalCommon & {
      type: "step.succeeded";
      stepId: string;
      /** The attempt being reported on. Must be the step's in-flight attempt. */
      attempt: number;
      /** The head that attempt was started against. Must match it exactly. */
      headSha: string;
    })
  | (WorkflowSignalCommon & {
      type: "step.failed";
      stepId: string;
      attempt: number;
      headSha: string;
      /** Executor-supplied failure detail, recorded on the attempt. */
      reason?: string;
    })
  | (WorkflowSignalCommon & {
      type: "human.decision_recorded";
      decisionRequestId: string;
      optionId: string;
      decidedBy?: string;
    })
  | (WorkflowSignalCommon & {
      type: "timer.fired";
      stepId: string;
      /**
       * The armed timer this fire belongs to. Distinct from `sourceEventId`,
       * which identifies the individual fire: one armed timer may be fired more
       * than once by a host, and each fire must dedup separately while only the
       * currently armed timer is allowed to resume the step.
       */
      timerId: string;
    });

/** Narrow `WorkflowSignal` to the variant(s) for one or more signal types. */
export type WorkflowSignalOfType<T extends WorkflowSignalType> = Extract<
  WorkflowSignal,
  { type: T }
>;

/**
 * The dedup key for a signal: source system + fact type + stable fact id. Two
 * deliveries of the same underlying fact — webhook then reconciliation poll —
 * produce the same key and are folded in exactly once.
 */
export function workflowSignalKey(signal: WorkflowSignal): string {
  return `${signal.source}:${signal.type}:${encodeURIComponent(signal.sourceEventId)}`;
}

// ---------------------------------------------------------------------------
// Effects
// ---------------------------------------------------------------------------

/**
 * Work the host must perform on the reducer's behalf. Reducers are pure: they
 * describe side effects, they never run them. Replaying a signal log therefore
 * reproduces both the state and the exact effect sequence.
 */
export type WorkflowEffect =
  | {
      kind: "run_deterministic_step";
      runId: string;
      stepId: string;
      attempt: number;
      operation: string;
      headSha: string;
    }
  | {
      kind: "run_agent_step";
      runId: string;
      stepId: string;
      attempt: number;
      objective: string;
      runtimeAdapter?: RuntimeAdapter;
      providerInstanceId?: string;
      headSha: string;
    }
  | {
      kind: "start_subprocedure";
      runId: string;
      stepId: string;
      attempt: number;
      procedureId: string;
      procedureVersion: number;
      headSha: string;
    }
  | {
      kind: "request_review";
      runId: string;
      stepId: string;
      reviewer: "agent" | "human";
      objective: string;
      headSha: string;
    }
  | {
      kind: "await_signal";
      runId: string;
      stepId: string;
      signalType: WorkflowSignalType;
      headSha: string;
    }
  | {
      kind: "schedule_timer";
      runId: string;
      stepId: string;
      timerId: string;
      fireAt: string;
      purpose: "retry" | "timer_wait";
    }
  | { kind: "cancel_timer"; runId: string; stepId: string; timerId: string; reason: string }
  | {
      kind: "open_decision_request";
      runId: string;
      stepId: string;
      decisionRequestId: string;
      question: string;
      options: readonly DecisionOption[];
      headSha: string;
    }
  | {
      kind: "withdraw_decision_request";
      runId: string;
      stepId: string;
      decisionRequestId: string;
      reason: string;
    }
  | { kind: "abandon_attempt"; runId: string; stepId: string; attempt: number; reason: string }
  | {
      kind: "finalize_run";
      runId: string;
      status: Extract<ProcedureRunStatus, "succeeded" | "failed">;
      reason?: string;
    };

/** The result of folding one signal into a run. */
export type WorkflowReduction = {
  /** The next run. Referentially identical to the input when `applied` is false. */
  run: ProcedureRun;
  effects: readonly WorkflowEffect[];
  /**
   * Whether the signal was ACCEPTED into the run's dedup ledger — not whether it
   * changed anything. An accepted signal always bumps `revision` and records its
   * key, so it can never be processed twice; a signal that is accepted but
   * uncorrelatable (a stale executor report, an early timer fire, a check for a
   * SHA no step needs) leaves step statuses, evidence, and effects untouched.
   * Recording those in the ledger is deliberate: they are permanently inert
   * facts, so redelivering them must stay cheap and must never resurrect them.
   */
  applied: boolean;
  /** Why the signal was dropped, when `applied` is false. */
  ignoredReason?: "duplicate_delivery" | "subject_mismatch" | "run_terminal";
};

// ---------------------------------------------------------------------------
// Evidence queries
// ---------------------------------------------------------------------------

/** Valid evidence of `kind` that applies at `headSha` (head-scoped or run-scoped). */
export function findValidEvidence(
  evidence: readonly Evidence[],
  kind: EvidenceKind,
  headSha: string,
): Evidence | undefined {
  return evidence.find(
    (item) =>
      item.kind === kind &&
      item.state === "valid" &&
      (item.scope.kind === "run" || item.scope.headSha === headSha),
  );
}

export function hasValidEvidence(
  evidence: readonly Evidence[],
  kind: EvidenceKind,
  headSha: string,
): boolean {
  return findValidEvidence(evidence, kind, headSha) !== undefined;
}

// ---------------------------------------------------------------------------
// Definition helpers
// ---------------------------------------------------------------------------

/**
 * Stable serialization for workflow values: object keys sorted, `undefined`
 * dropped. Used for definition digests and for the outbox's stable logical
 * effect identity, so both sides of the daemon boundary agree byte for byte.
 */
export function canonicalWorkflowJson(value: unknown): string {
  return canonicalJson(value);
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(",")}}`;
}

/**
 * Content digest over a definition's canonical serialization. Non-cryptographic
 * (FNV-1a, 64-bit) and used only to notice that a persisted run is being
 * replayed against a definition whose bytes changed under it.
 */
export function procedureDefinitionDigest(definition: Omit<ProcedureDefinition, "digest">): string {
  const text = canonicalJson({
    id: definition.id,
    version: definition.version,
    title: definition.title,
    description: definition.description,
    steps: definition.steps,
  });
  const mask = 0xffffffffffffffffn;
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash ^ BigInt(text.charCodeAt(index))) * 0x100000001b3n) & mask;
  }
  return `fnv1a64:${hash.toString(16).padStart(16, "0")}`;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  return Object.freeze(value);
}

/**
 * Stamp a definition with its content digest and freeze it. Definitions are
 * immutable by contract; freezing makes accidental in-place edits fail loudly.
 */
export function defineProcedure(
  definition: Omit<ProcedureDefinition, "digest">,
): ProcedureDefinition {
  return deepFreeze({ ...definition, digest: procedureDefinitionDigest(definition) });
}

export function findProcedureStep(
  definition: ProcedureDefinition,
  stepId: string,
): ProcedureStepDefinition | undefined {
  return definition.steps.find((step) => step.id === stepId);
}

/** The head SHA a step's progress is measured against, or `undefined` when run-scoped. */
export function stepEvidenceScope(step: ProcedureStepDefinition): EvidenceScopeKind {
  return step.evidenceScope ?? "head_sha";
}
