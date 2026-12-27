import { describe, expect, test } from "bun:test";
import {
  defineProcedure,
  type Evidence,
  type ProcedureDefinition,
  type ProcedureRun,
  type WorkflowEffect,
  type WorkflowSignal,
  type WorkflowSubject,
  workflowSignalKey,
} from "./workflow-domain";
import {
  PR_READINESS_PROCEDURE,
  reduceProcedureRun,
  replayProcedureRun,
  startProcedureRun,
} from "./workflow-pr-readiness";

const SUBJECT: WorkflowSubject = { kind: "pull_request", pullRequestId: "pr-1" };
const HEAD_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const T0 = "2026-08-16T12:00:00.000Z";

function at(offsetMs: number): string {
  return new Date(Date.parse(T0) + offsetMs).toISOString();
}

function open(headSha = HEAD_A) {
  return startProcedureRun(PR_READINESS_PROCEDURE, {
    runId: "run-1",
    workstreamId: "ws-1",
    subject: SUBJECT,
    headSha,
    startedAt: T0,
  });
}

/** Every `WorkflowSignal` variant with `subject` defaulted rather than required. */
type SubjectlessSignal<T> = T extends WorkflowSignal
  ? Omit<T, "subject"> & { subject?: WorkflowSubject }
  : never;
type SignalInput = SubjectlessSignal<WorkflowSignal>;

function signal(input: SignalInput): WorkflowSignal {
  return { subject: SUBJECT, ...input } as WorkflowSignal;
}

/**
 * Signals reach the reducer as parsed JSON from webhooks, pollers, and executor
 * IPC, so the `WorkflowSignal` union constrains callers but cannot constrain the
 * wire. This helper deliberately fabricates shapes the union forbids so the
 * reducer's runtime correlation checks can be exercised.
 */
function untrusted(input: Record<string, unknown>): WorkflowSignal {
  return { subject: SUBJECT, ...input } as unknown as WorkflowSignal;
}

function apply(run: ProcedureRun, input: SignalInput) {
  return reduceProcedureRun(PR_READINESS_PROCEDURE, run, signal(input));
}

function stepStatus(run: ProcedureRun, stepId: string) {
  return run.steps.find((step) => step.stepId === stepId)?.status;
}

function attemptsOf(run: ProcedureRun, stepId: string) {
  return run.steps.find((step) => step.stepId === stepId)?.attempts ?? [];
}

function evidenceFor(run: ProcedureRun, kind: Evidence["kind"], headSha: string) {
  return run.evidence.find(
    (item) =>
      item.kind === kind && item.scope.kind === "head_sha" && item.scope.headSha === headSha,
  );
}

function effectKinds(effects: readonly WorkflowEffect[]) {
  return effects.map((effect) => effect.kind);
}

/** The armed timer on a parked step. Throws rather than silently passing `undefined`. */
function armedTimer(run: ProcedureRun, stepId: string): { timerId: string; eligibleAt: string } {
  const step = run.steps.find((item) => item.stepId === stepId);
  if (!step?.timerId || !step.eligibleAt) throw new Error(`step ${stepId} has no armed timer`);
  return { timerId: step.timerId, eligibleAt: step.eligibleAt };
}

function openDecisionId(run: ProcedureRun): string {
  const decision = run.decisions.find((item) => item.status === "open");
  if (!decision) throw new Error("run has no open decision");
  return decision.id;
}

// The signal log that drives a fresh run all the way to an open merge gate.
const SYNC_DONE: SignalInput = {
  type: "step.succeeded",
  source: "executor",
  sourceEventId: "sync-attempt-1",
  stepId: "sync_pull_request",
  attempt: 1,
  headSha: HEAD_A,
  observedAt: at(1_000),
};

const CHECKS_PASSED_A: SignalInput = {
  type: "pull_request.checks_completed",
  source: "github",
  sourceEventId: "check-suite-501",
  deliveredBy: "webhook",
  headSha: HEAD_A,
  outcome: "success",
  observedAt: at(2_000),
};

const REVIEW_APPROVED_A: SignalInput = {
  type: "pull_request.review_submitted",
  source: "github",
  sourceEventId: "review-77",
  deliveredBy: "webhook",
  headSha: HEAD_A,
  outcome: "approved",
  observedAt: at(3_000),
};

const PREVIEW_DONE_A: SignalInput = {
  type: "step.succeeded",
  source: "executor",
  sourceEventId: "preview-attempt-1",
  stepId: "preview_smoke",
  attempt: 1,
  headSha: HEAD_A,
  observedAt: at(4_000),
};

const CHECKS_PASSED_B: SignalInput = {
  type: "pull_request.checks_completed",
  source: "github",
  sourceEventId: "check-suite-777",
  headSha: HEAD_B,
  outcome: "success",
  observedAt: at(5_000),
};

const HEAD_MOVED_TO_B: SignalInput = {
  type: "pull_request.head_changed",
  source: "github",
  sourceEventId: HEAD_B,
  headSha: HEAD_B,
  observedAt: at(6_000),
};

const SYNC_DONE_AT_B: SignalInput = {
  type: "step.succeeded",
  source: "executor",
  sourceEventId: "sync-attempt-2",
  stepId: "sync_pull_request",
  attempt: 2,
  headSha: HEAD_B,
  observedAt: at(7_000),
};

const PATH_TO_GATE: SignalInput[] = [SYNC_DONE, CHECKS_PASSED_A, REVIEW_APPROVED_A, PREVIEW_DONE_A];

function driveToGate(): ProcedureRun {
  let run = open().run;
  for (const input of PATH_TO_GATE) run = apply(run, input).run;
  return run;
}

describe("pr-readiness procedure shape", () => {
  test("opens by running the deterministic sync step and nothing else", () => {
    const { run, effects } = open();
    expect(run.status).toBe("running");
    expect(effectKinds(effects)).toEqual(["run_deterministic_step"]);
    expect(stepStatus(run, "sync_pull_request")).toBe("running");
    expect(stepStatus(run, "checks")).toBe("pending");
    expect(run.procedureDigest).toBe(PR_READINESS_PROCEDURE.digest);
  });

  test("records waiting, gated, and terminal statuses explicitly", () => {
    let run = open().run;
    run = apply(run, SYNC_DONE).run;
    // Both evidence-gathering branches are armed, nothing is executing.
    expect(run.status).toBe("waiting");
    expect(stepStatus(run, "checks")).toBe("waiting_signal");
    expect(stepStatus(run, "review")).toBe("waiting_signal");

    run = apply(run, CHECKS_PASSED_A).run;
    expect(run.status).toBe("running");
    expect(stepStatus(run, "preview_smoke")).toBe("running");

    run = apply(run, REVIEW_APPROVED_A).run;
    run = apply(run, PREVIEW_DONE_A).run;
    expect(run.status).toBe("gated");

    const approved = apply(run, {
      type: "human.decision_recorded",
      source: "human_control",
      sourceEventId: "decision-1",
      decisionRequestId: openDecisionId(run),
      optionId: "ready",
      decidedBy: "developer",
      observedAt: at(8_000),
    });
    expect(approved.run.status).toBe("succeeded");
    expect(effectKinds(approved.effects)).toContain("finalize_run");
  });

  test("refuses to advance a step whose dependencies are unsatisfied", () => {
    // Checks pass before the sync step reports, so `checks` must stay pending.
    const result = apply(open().run, CHECKS_PASSED_A);
    expect(result.applied).toBe(true);
    expect(evidenceFor(result.run, "tests_passed", HEAD_A)?.state).toBe("valid");
    expect(stepStatus(result.run, "checks")).toBe("pending");
    expect(result.effects).toEqual([]);
  });

  test("rejects a run replayed against a drifted definition", () => {
    const drifted: ProcedureDefinition = { ...PR_READINESS_PROCEDURE, digest: "fnv1a64:deadbeef" };
    expect(() => reduceProcedureRun(drifted, open().run, signal(SYNC_DONE))).toThrow(
      /definition drift/u,
    );
  });
});

describe("duplicate signal delivery", () => {
  test("collapses the same fact delivered by webhook and by reconciliation poll", () => {
    let run = apply(open().run, SYNC_DONE).run;
    const first = apply(run, CHECKS_PASSED_A);
    expect(first.applied).toBe(true);
    run = first.run;

    // Same check suite, seen again by the polling reconciler. Different
    // transport, different observation time — same underlying fact.
    const second = apply(run, {
      ...CHECKS_PASSED_A,
      deliveredBy: "poll",
      observedAt: at(9_000),
    });
    expect(second.applied).toBe(false);
    expect(second.ignoredReason).toBe("duplicate_delivery");
    expect(second.effects).toEqual([]);
    // The run is returned untouched, by reference.
    expect(second.run).toBe(run);
    expect(run.evidence.filter((item) => item.kind === "tests_passed")).toHaveLength(1);
    expect(run.appliedSignalKeys.filter((key) => key.includes("check-suite-501"))).toHaveLength(1);
  });

  test("a distinct fact from the same source is not deduplicated", () => {
    let run = apply(open().run, SYNC_DONE).run;
    run = apply(run, CHECKS_PASSED_A).run;
    const other = apply(run, { ...CHECKS_PASSED_A, sourceEventId: "check-suite-502" });
    expect(other.applied).toBe(true);
  });

  test("drops signals for another subject and signals after the run is terminal", () => {
    const foreign = apply(open().run, {
      ...SYNC_DONE,
      subject: { kind: "pull_request", pullRequestId: "pr-2" },
    });
    expect(foreign.applied).toBe(false);
    expect(foreign.ignoredReason).toBe("subject_mismatch");

    const gated = driveToGate();
    const done = apply(gated, {
      type: "human.decision_recorded",
      source: "human_control",
      sourceEventId: "decision-1",
      decisionRequestId: openDecisionId(gated),
      optionId: "ready",
      observedAt: at(5_000),
    }).run;
    const late = apply(done, { ...CHECKS_PASSED_A, sourceEventId: "check-suite-999" });
    expect(late.applied).toBe(false);
    expect(late.ignoredReason).toBe("run_terminal");
  });

  test("after terminal, a redelivered fact is still a duplicate and only a NEW fact is late", () => {
    const gated = driveToGate();
    const decision: SignalInput = {
      type: "human.decision_recorded",
      source: "human_control",
      sourceEventId: "control-decision:merge:ready",
      decisionRequestId: openDecisionId(gated),
      optionId: "ready",
      observedAt: at(5_000),
    };
    const resolved = apply(gated, decision);
    expect(resolved.applied).toBe(true);
    expect(resolved.run.status).toBe("succeeded");

    // Redelivering the EXACT signal that closed the run — the lost-response
    // retry. It is a fact the run provably holds, so it must report duplicate,
    // not "too late": a caller has to be able to tell "you already have this"
    // from "something else happened after you".
    const retried = apply(resolved.run, decision);
    expect(retried.applied).toBe(false);
    expect(retried.ignoredReason).toBe("duplicate_delivery");
    expect(retried.effects).toEqual([]);
    expect(retried.run).toBe(resolved.run);

    // Every earlier fact in the ledger answers the same way after terminal.
    for (const earlier of PATH_TO_GATE) {
      expect(apply(resolved.run, earlier).ignoredReason).toBe("duplicate_delivery");
    }

    // A genuinely new fact after terminal is still refused as late.
    const newFact = apply(resolved.run, {
      ...CHECKS_PASSED_A,
      sourceEventId: "check-suite-after-terminal",
    });
    expect(newFact.ignoredReason).toBe("run_terminal");

    // Routing still wins over both.
    const foreign = apply(resolved.run, {
      ...decision,
      subject: { kind: "pull_request", pullRequestId: "pr-other" },
    });
    expect(foreign.ignoredReason).toBe("subject_mismatch");
  });

  test("the same distinction holds for a rejected gate that failed the run", () => {
    const gated = driveToGate();
    const decision: SignalInput = {
      type: "human.decision_recorded",
      source: "human_control",
      sourceEventId: "control-decision:merge:hold",
      decisionRequestId: openDecisionId(gated),
      optionId: "hold",
      observedAt: at(5_000),
    };
    const held = apply(gated, decision);
    expect(held.run.status).toBe("failed");
    expect(apply(held.run, decision).ignoredReason).toBe("duplicate_delivery");
    expect(apply(held.run, { ...CHECKS_PASSED_A, sourceEventId: "later" }).ignoredReason).toBe(
      "run_terminal",
    );
  });
});

describe("head-SHA evidence invalidation", () => {
  test("invalidates exactly the evidence not scoped to the new head", () => {
    let run = driveToGate();
    // A check suite completes for a SHA the overseer has not yet been told is
    // the head. It is recorded at that SHA and must survive the head change.
    run = apply(run, CHECKS_PASSED_B).run;
    expect(evidenceFor(run, "tests_passed", HEAD_B)?.state).toBe("valid");

    const moved = apply(run, HEAD_MOVED_TO_B);
    run = moved.run;

    expect(run.headSha).toBe(HEAD_B);
    for (const kind of ["tests_passed", "review_approved", "preview_verified"] as const) {
      const stale = evidenceFor(run, kind, HEAD_A);
      expect(stale?.state).toBe("invalidated");
      expect(stale?.invalidationReason).toBe("head_changed");
    }
    // Evidence already recorded at the incoming head is untouched.
    expect(evidenceFor(run, "tests_passed", HEAD_B)?.state).toBe("valid");

    // The open gate is withdrawn and the graph restarts from the sync step.
    expect(effectKinds(moved.effects)).toEqual([
      "withdraw_decision_request",
      "run_deterministic_step",
    ]);
    expect(run.decisions.every((item) => item.status !== "open")).toBe(true);
    expect(stepStatus(run, "sync_pull_request")).toBe("running");
    expect(stepStatus(run, "checks")).toBe("pending");
    expect(run.status).toBe("running");

    // Re-syncing at the new head completes `checks` straight from the surviving
    // evidence — no new wait is armed for it — while `review` must be redone.
    const resynced = apply(run, SYNC_DONE_AT_B);
    expect(stepStatus(resynced.run, "checks")).toBe("succeeded");
    expect(effectKinds(resynced.effects)).not.toContain("await_signal");
    expect(effectKinds(resynced.effects)).toEqual(["request_review", "run_agent_step"]);
    expect(stepStatus(resynced.run, "review")).toBe("waiting_signal");
  });

  test("abandons the in-flight attempt when the head moves under it", () => {
    let run = apply(open().run, SYNC_DONE).run;
    run = apply(run, CHECKS_PASSED_A).run;
    expect(stepStatus(run, "preview_smoke")).toBe("running");

    const moved = apply(run, HEAD_MOVED_TO_B);
    expect(effectKinds(moved.effects)).toContain("abandon_attempt");
    expect(attemptsOf(moved.run, "preview_smoke")[0]?.status).toBe("abandoned");

    // The superseded executor reports success late; it must not resurrect the step.
    const late = apply(moved.run, PREVIEW_DONE_A);
    expect(late.applied).toBe(true);
    expect(stepStatus(late.run, "preview_smoke")).toBe("pending");
    expect(evidenceFor(late.run, "preview_verified", HEAD_B)).toBeUndefined();
  });

  test("a head_changed redelivery reporting the tracked head invalidates nothing", () => {
    const run = driveToGate();
    const same = apply(run, {
      type: "pull_request.head_changed",
      source: "github",
      sourceEventId: `${HEAD_A}-reconcile`,
      headSha: HEAD_A,
      observedAt: at(6_000),
    });
    expect(same.applied).toBe(true);
    expect(same.effects).toEqual([]);
    expect(same.run.status).toBe("gated");
    expect(evidenceFor(same.run, "tests_passed", HEAD_A)?.state).toBe("valid");
  });
});

describe("executor outcome correlation", () => {
  /**
   * The acceptance-review repro: the head moved to B, the graph restarted, and
   * `preview_smoke` is now running attempt 2 against head B while a stale
   * executor from the head-A run is still talking.
   */
  function previewRunningAtHeadB(): ProcedureRun {
    let run = driveToGate();
    run = apply(run, CHECKS_PASSED_B).run;
    run = apply(run, HEAD_MOVED_TO_B).run;
    run = apply(run, SYNC_DONE_AT_B).run;
    const attempts = attemptsOf(run, "preview_smoke");
    expect(stepStatus(run, "preview_smoke")).toBe("running");
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toMatchObject({ attempt: 2, status: "running", headSha: HEAD_B });
    return run;
  }

  /** An uncorrelated report must leave step status, evidence, and effects alone. */
  function expectInert(before: ProcedureRun, result: ReturnType<typeof apply>) {
    expect(result.effects).toEqual([]);
    expect(stepStatus(result.run, "preview_smoke")).toBe("running");
    expect(result.run.status).toBe(before.status);
    expect(evidenceFor(result.run, "preview_verified", HEAD_A)?.state).not.toBe("valid");
    expect(evidenceFor(result.run, "preview_verified", HEAD_B)).toBeUndefined();
    expect(attemptsOf(result.run, "preview_smoke")[1]).toMatchObject({
      attempt: 2,
      status: "running",
      headSha: HEAD_B,
    });
  }

  test("rejects a success report that omits attempt identity", () => {
    const before = previewRunningAtHeadB();
    const malformed = untrusted({
      type: "step.succeeded",
      source: "executor",
      sourceEventId: "stale-no-attempt",
      stepId: "preview_smoke",
      headSha: HEAD_A,
      observedAt: at(8_000),
    });
    const result = reduceProcedureRun(PR_READINESS_PROCEDURE, before, malformed);
    expect(result.applied).toBe(true);
    expectInert(before, result);
    // Accepted into the dedup ledger: the fact is permanently inert, so a
    // redelivery must stay cheap and must never be reconsidered.
    expect(result.run.appliedSignalKeys).toContain(workflowSignalKey(malformed));
  });

  test("rejects a success report that omits the head SHA", () => {
    const before = previewRunningAtHeadB();
    const malformed = untrusted({
      type: "step.succeeded",
      source: "executor",
      sourceEventId: "stale-no-head",
      stepId: "preview_smoke",
      attempt: 2,
      observedAt: at(8_000),
    });
    const result = reduceProcedureRun(PR_READINESS_PROCEDURE, before, malformed);
    expect(result.applied).toBe(true);
    expectInert(before, result);
    expect(result.run.appliedSignalKeys).toContain(workflowSignalKey(malformed));
  });

  test("rejects an old head even when the attempt number matches the current attempt", () => {
    const before = previewRunningAtHeadB();
    // Attempt 2 is genuinely in flight — but against head B, not head A. Work
    // done on head A can never become head-B evidence.
    const result = apply(before, {
      type: "step.succeeded",
      source: "executor",
      sourceEventId: "stale-old-head",
      stepId: "preview_smoke",
      attempt: 2,
      headSha: HEAD_A,
      observedAt: at(8_000),
    });
    expect(result.applied).toBe(true);
    expectInert(before, result);
  });

  test("rejects a superseded attempt reporting against the current head", () => {
    const before = previewRunningAtHeadB();
    const result = apply(before, {
      type: "step.succeeded",
      source: "executor",
      sourceEventId: "stale-old-attempt",
      stepId: "preview_smoke",
      attempt: 1,
      headSha: HEAD_B,
      observedAt: at(8_000),
    });
    expect(result.applied).toBe(true);
    expectInert(before, result);
  });

  test("accepts only an exact attempt-and-head match", () => {
    const before = previewRunningAtHeadB();
    const result = apply(before, {
      type: "step.succeeded",
      source: "executor",
      sourceEventId: "preview-attempt-2",
      stepId: "preview_smoke",
      attempt: 2,
      headSha: HEAD_B,
      observedAt: at(8_000),
    });
    expect(stepStatus(result.run, "preview_smoke")).toBe("succeeded");
    expect(attemptsOf(result.run, "preview_smoke")[1]?.status).toBe("succeeded");
    expect(evidenceFor(result.run, "preview_verified", HEAD_B)?.state).toBe("valid");
    // Head-A preview evidence stays invalidated; it is not revived.
    expect(evidenceFor(result.run, "preview_verified", HEAD_A)?.state).toBe("invalidated");
    // The gate still cannot open: the head-A approval was invalidated too, so
    // `review` is back to waiting and nothing else moves.
    expect(result.effects).toEqual([]);
    expect(stepStatus(result.run, "review")).toBe("waiting_signal");
    expect(result.run.status).toBe("waiting");

    // Re-approving at the new head assembles the full head-B evidence set.
    const reapproved = apply(result.run, {
      type: "pull_request.review_submitted",
      source: "github",
      sourceEventId: "review-78",
      headSha: HEAD_B,
      outcome: "approved",
      observedAt: at(9_000),
    });
    expect(effectKinds(reapproved.effects)).toEqual(["open_decision_request"]);
    expect(reapproved.run.status).toBe("gated");
    expect(reapproved.run.decisions.find((item) => item.status === "open")?.headSha).toBe(HEAD_B);
  });

  test("an uncorrelated failure report does not consume the retry budget", () => {
    const before = previewRunningAtHeadB();
    const result = apply(before, {
      type: "step.failed",
      source: "executor",
      sourceEventId: "stale-failure",
      stepId: "preview_smoke",
      attempt: 2,
      headSha: HEAD_A,
      reason: "preview_unreachable",
      observedAt: at(8_000),
    });
    expect(result.effects).toEqual([]);
    expect(stepStatus(result.run, "preview_smoke")).toBe("running");
    expect(attemptsOf(result.run, "preview_smoke")).toHaveLength(2);
    expect(attemptsOf(result.run, "preview_smoke")[1]?.status).toBe("running");
  });
});

describe("human gate", () => {
  test("pauses on an open decision and resumes on the recorded answer", () => {
    const gated = driveToGate();
    expect(gated.status).toBe("gated");
    const decision = gated.decisions.find((item) => item.status === "open");
    expect(decision).toBeDefined();
    expect(decision?.headSha).toBe(HEAD_A);

    // Nothing external moves the run while the gate is open.
    const nudged = apply(gated, {
      ...CHECKS_PASSED_A,
      sourceEventId: "check-suite-502",
      observedAt: at(4_500),
    });
    expect(nudged.run.status).toBe("gated");
    expect(nudged.effects).toEqual([]);

    const resumed = apply(gated, {
      type: "human.decision_recorded",
      source: "human_control",
      sourceEventId: "decision-1",
      decisionRequestId: openDecisionId(gated),
      optionId: "ready",
      decidedBy: "developer",
      observedAt: at(5_000),
    });
    expect(resumed.run.status).toBe("succeeded");
    expect(stepStatus(resumed.run, "merge_gate")).toBe("succeeded");
    expect(evidenceFor(resumed.run, "merge_ready", HEAD_A)?.state).toBe("valid");
    expect(resumed.run.decisions[0]?.selectedOptionId).toBe("ready");
    expect(resumed.run.decisions[0]?.decidedBy).toBe("developer");
    expect(resumed.effects).toEqual([
      { kind: "finalize_run", runId: "run-1", status: "succeeded", reason: undefined },
    ]);
  });

  test("a rejecting answer fails the run with an explicit reason", () => {
    const gated = driveToGate();
    const held = apply(gated, {
      type: "human.decision_recorded",
      source: "human_control",
      sourceEventId: "decision-1",
      decisionRequestId: openDecisionId(gated),
      optionId: "hold",
      observedAt: at(5_000),
    });
    expect(held.run.status).toBe("failed");
    expect(held.run.terminalReason).toBe("decision_rejected:merge_gate");
    expect(effectKinds(held.effects)).toEqual(["finalize_run"]);
  });

  test("ignores an answer to a decision that is no longer open", () => {
    const gated = driveToGate();
    const decisionId = openDecisionId(gated);
    const withdrawn = apply(gated, HEAD_MOVED_TO_B).run;
    const stale = apply(withdrawn, {
      type: "human.decision_recorded",
      source: "human_control",
      sourceEventId: "decision-1",
      decisionRequestId: decisionId,
      optionId: "ready",
      observedAt: at(7_000),
    });
    expect(stale.applied).toBe(true);
    expect(stepStatus(stale.run, "merge_gate")).toBe("pending");
    expect(stale.run.decisions[0]?.status).toBe("withdrawn");
  });
});

describe("retry timers", () => {
  function driveToPreviewFailure() {
    let run = apply(open().run, SYNC_DONE).run;
    run = apply(run, CHECKS_PASSED_A).run;
    return apply(run, {
      type: "step.failed",
      source: "executor",
      sourceEventId: "preview-attempt-1",
      stepId: "preview_smoke",
      attempt: 1,
      headSha: HEAD_A,
      reason: "preview_unreachable",
      observedAt: at(4_000),
    });
  }

  test("schedules backoff instead of failing while retries remain", () => {
    const failed = driveToPreviewFailure();
    expect(stepStatus(failed.run, "preview_smoke")).toBe("waiting_timer");
    expect(failed.run.status).toBe("waiting");
    const scheduled = failed.effects.find((effect) => effect.kind === "schedule_timer");
    expect(scheduled).toMatchObject({ purpose: "retry", fireAt: at(64_000) });
  });

  test("ignores a fire before the step is eligible, and honours the eligible one", () => {
    const failed = driveToPreviewFailure();
    const armed = armedTimer(failed.run, "preview_smoke");
    expect(armed.eligibleAt).toBe(at(64_000));

    const early = apply(failed.run, {
      type: "timer.fired",
      source: "daemon",
      sourceEventId: "fire-1",
      timerId: armed.timerId,
      stepId: "preview_smoke",
      observedAt: at(30_000),
    });
    expect(early.applied).toBe(true);
    expect(early.effects).toEqual([]);
    expect(stepStatus(early.run, "preview_smoke")).toBe("waiting_timer");
    expect(attemptsOf(early.run, "preview_smoke")).toHaveLength(1);

    // A fire carrying some other timer's id never resumes the step either.
    const foreign = apply(early.run, {
      type: "timer.fired",
      source: "daemon",
      sourceEventId: "fire-2",
      timerId: "run-1:preview_smoke:timer:0",
      stepId: "preview_smoke",
      observedAt: at(70_000),
    });
    expect(foreign.effects).toEqual([]);
    expect(stepStatus(foreign.run, "preview_smoke")).toBe("waiting_timer");

    const eligible = apply(foreign.run, {
      type: "timer.fired",
      source: "daemon",
      sourceEventId: "fire-3",
      timerId: armed.timerId,
      stepId: "preview_smoke",
      observedAt: at(64_000),
    });
    expect(stepStatus(eligible.run, "preview_smoke")).toBe("running");
    expect(eligible.effects).toEqual([
      {
        kind: "run_agent_step",
        runId: "run-1",
        stepId: "preview_smoke",
        attempt: 2,
        objective: "Smoke-test the preview deployment for this head and report pass or fail.",
        runtimeAdapter: "claude-code",
        providerInstanceId: undefined,
        headSha: HEAD_A,
      },
    ]);
  });

  test("fails the run once the per-head retry budget is exhausted", () => {
    let run = driveToPreviewFailure().run;
    for (let attempt = 2; attempt <= 3; attempt += 1) {
      const armed = armedTimer(run, "preview_smoke");
      run = apply(run, {
        type: "timer.fired",
        source: "daemon",
        sourceEventId: `fire-${attempt}`,
        timerId: armed.timerId,
        stepId: "preview_smoke",
        observedAt: armed.eligibleAt,
      }).run;
      const failure = apply(run, {
        type: "step.failed",
        source: "executor",
        sourceEventId: `preview-attempt-${attempt}`,
        stepId: "preview_smoke",
        attempt,
        headSha: HEAD_A,
        reason: "preview_unreachable",
        observedAt: at(100_000 * attempt),
      });
      run = failure.run;
      if (attempt === 3) {
        expect(run.status).toBe("failed");
        expect(run.terminalReason).toBe("step_failed:preview_smoke");
        expect(effectKinds(failure.effects)).toEqual(["finalize_run"]);
      }
    }
    const attempts = attemptsOf(run, "preview_smoke");
    expect(attempts).toHaveLength(3);
    expect(attempts.every((item) => item.headSha === HEAD_A)).toBe(true);
  });
});

describe("crash-safe replay determinism", () => {
  const LOG: SignalInput[] = [
    SYNC_DONE,
    CHECKS_PASSED_A,
    { ...CHECKS_PASSED_A, deliveredBy: "poll", observedAt: at(2_500) },
    REVIEW_APPROVED_A,
    PREVIEW_DONE_A,
    HEAD_MOVED_TO_B,
    SYNC_DONE_AT_B,
  ];

  function replayFromScratch() {
    return replayProcedureRun(PR_READINESS_PROCEDURE, open().run, LOG.map(signal));
  }

  test("replaying the same log yields the same run and the same effects", () => {
    const first = replayFromScratch();
    const second = replayFromScratch();
    expect(second.run).toEqual(first.run);
    expect(second.effects).toEqual(first.effects);
    // The log carries one poll redelivery, which never bumps the revision.
    expect(first.run.revision).toBe(LOG.length - 1);
    expect(first.run.headSha).toBe(HEAD_B);
  });

  test("resuming from a persisted snapshot matches an uninterrupted replay", () => {
    const whole = replayFromScratch();
    // Simulate a crash after the fourth signal: the daemon has the run on disk
    // and the tail of the signal log, nothing else.
    const prefix = replayProcedureRun(
      PR_READINESS_PROCEDURE,
      open().run,
      LOG.slice(0, 4).map(signal),
    );
    const persisted = JSON.parse(JSON.stringify(prefix.run)) as ProcedureRun;
    const resumed = replayProcedureRun(PR_READINESS_PROCEDURE, persisted, LOG.slice(4).map(signal));

    expect(resumed.run).toEqual(whole.run);
    expect([...prefix.effects, ...resumed.effects]).toEqual(whole.effects);
  });

  test("re-delivering the whole log after recovery is a no-op", () => {
    const whole = replayFromScratch();
    const again = replayProcedureRun(PR_READINESS_PROCEDURE, whole.run, LOG.map(signal));
    expect(again.run).toBe(whole.run);
    expect(again.effects).toEqual([]);
  });
});

describe("step kinds not used by pr-readiness", () => {
  // The graph walk is generic over any definition; this fixture covers the two
  // kinds the pull-request procedure has no use for yet.
  const FIXTURE: ProcedureDefinition = defineProcedure({
    id: "fixture-procedure",
    version: 1,
    title: "Fixture",
    steps: [
      {
        kind: "timer_wait",
        id: "settle",
        title: "Settle",
        dependsOn: [],
        delayMs: 30_000,
      },
      {
        kind: "subprocedure",
        id: "child",
        title: "Child procedure",
        dependsOn: ["settle"],
        procedureId: "pull-request-readiness",
        procedureVersion: 1,
      },
    ],
  });

  test("a timer_wait step parks then completes on its own timer", () => {
    const opened = startProcedureRun(FIXTURE, {
      runId: "run-2",
      workstreamId: "ws-1",
      subject: SUBJECT,
      headSha: HEAD_A,
      startedAt: T0,
    });
    expect(opened.run.status).toBe("waiting");
    const armed = armedTimer(opened.run, "settle");
    expect(opened.run.steps[0]?.status).toBe("waiting_timer");
    expect(armed.eligibleAt).toBe(at(30_000));
    expect(effectKinds(opened.effects)).toEqual(["schedule_timer"]);

    const fired = reduceProcedureRun(
      FIXTURE,
      opened.run,
      signal({
        type: "timer.fired",
        source: "daemon",
        sourceEventId: "fire-1",
        timerId: armed.timerId,
        stepId: "settle",
        observedAt: at(30_000),
      }),
    );
    expect(fired.run.steps[0]?.status).toBe("succeeded");
    expect(fired.run.status).toBe("running");
    expect(fired.effects).toEqual([
      {
        kind: "start_subprocedure",
        runId: "run-2",
        stepId: "child",
        attempt: 1,
        procedureId: "pull-request-readiness",
        procedureVersion: 1,
        headSha: HEAD_A,
      },
    ]);
  });
});
