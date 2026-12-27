/**
 * Pure projection of the durable workflow kernel into what an operator needs to
 * see. No fetching, no component imports: grouping, labels, and the two identity
 * rules the UI must not get wrong (stable decision delivery, stale-response
 * ordering).
 */
import {
  isTerminalProcedureRunStatus,
  type DecisionRequest,
  type Evidence,
  type GitHubPullRequestRecord,
  type ProcedureRun,
  type ProcedureRunStatus,
  type StepRun,
  type Workstream,
} from "@agent-canvas/shared";

/**
 * Whether a run still occupies its subject's active slot.
 *
 * Deliberately delegated to the kernel rather than restated here: the store's
 * active-run uniqueness index and this UI must agree on exactly one definition
 * of terminal, or the view hides a pull request the daemon would happily accept
 * a new run for. `cancelled` is terminal too.
 */
export function isActiveRun(run: ProcedureRun): boolean {
  return !isTerminalProcedureRunStatus(run.status);
}

/**
 * The durable outcomes an operator groups by. This is the question "what does
 * this need from me?", not the raw status enum: `gated` needs a person, `failed`
 * needs a decision about the work, `waiting` needs the world to move.
 */
export const WORKSTREAM_OUTCOMES = ["gated", "running", "waiting", "succeeded", "failed"] as const;
export type WorkstreamOutcome = (typeof WORKSTREAM_OUTCOMES)[number];

export type WorkstreamOutcomeGroup = {
  outcome: WorkstreamOutcome;
  label: string;
  runs: ProcedureRun[];
};

const OUTCOME_LABELS: Record<WorkstreamOutcome, string> = {
  gated: "Needs a decision",
  running: "Executing",
  waiting: "Waiting on the world",
  succeeded: "Ready",
  failed: "Stopped",
};

const OUTCOME_OF_STATUS: Record<ProcedureRunStatus, WorkstreamOutcome> = {
  gated: "gated",
  running: "running",
  waiting: "waiting",
  succeeded: "succeeded",
  failed: "failed",
  cancelled: "failed",
};

export function runOutcome(run: ProcedureRun): WorkstreamOutcome {
  return OUTCOME_OF_STATUS[run.status];
}

export function outcomeLabel(outcome: WorkstreamOutcome): string {
  return OUTCOME_LABELS[outcome];
}

/**
 * Group runs by durable outcome, most-urgent group first, dropping empty groups
 * so the list never shows a heading with nothing under it.
 */
export function groupRunsByOutcome(runs: readonly ProcedureRun[]): WorkstreamOutcomeGroup[] {
  return WORKSTREAM_OUTCOMES.map((outcome) => ({
    outcome,
    label: OUTCOME_LABELS[outcome],
    runs: runs.filter((run) => runOutcome(run) === outcome),
  })).filter((group) => group.runs.length > 0);
}

/** A short, readable identifier. Full ids remain available as supporting detail. */
export function shortId(value: string, length = 8): string {
  return value.length <= length ? value : value.slice(0, length);
}

export function shortSha(headSha: string): string {
  return shortId(headSha, 7);
}

/**
 * The step an operator should look at: the one currently blocking progress, and
 * why. Prefers an open gate, then in-flight work, then whatever is parked.
 */
export type RunFrontier = {
  step?: StepRun;
  label: string;
  reason: string;
};

const FRONTIER_ORDER: StepRun["status"][] = [
  "waiting_decision",
  "running",
  "waiting_timer",
  "waiting_signal",
  "pending",
  "failed",
];

export function runFrontier(run: ProcedureRun): RunFrontier {
  for (const status of FRONTIER_ORDER) {
    const step = run.steps.find((candidate) => candidate.status === status);
    if (!step) continue;
    return { step, label: stepLabel(step), reason: frontierReason(run, step) };
  }
  const allDone = run.steps.every((step) => step.status === "succeeded");
  return {
    label: allDone ? "All steps complete" : "No active step",
    reason: allDone ? "Every step of the procedure succeeded." : "Nothing is currently runnable.",
  };
}

export function stepLabel(step: StepRun): string {
  return step.stepId.replaceAll("_", " ");
}

function frontierReason(run: ProcedureRun, step: StepRun): string {
  switch (step.status) {
    case "waiting_decision": {
      const decision = run.decisions.find((item) => item.id === step.decisionRequestId);
      return decision?.question ?? "A human decision is open on this step.";
    }
    case "running": {
      const attempt = step.attempts[step.attempts.length - 1];
      return attempt
        ? `Attempt ${attempt.attempt} is in flight against ${shortSha(attempt.headSha)}.`
        : "An attempt is in flight.";
    }
    case "waiting_timer":
      return step.eligibleAt ? `Parked until ${step.eligibleAt}.` : "Parked on a timer.";
    case "waiting_signal":
      return "Waiting for an external signal to produce its evidence.";
    case "failed":
      return run.terminalReason ?? "The step failed.";
    default:
      return "Dependencies or required evidence are not satisfied yet.";
  }
}

export type EvidenceRow = {
  evidence: Evidence;
  scopeLabel: string;
  isValidHere: boolean;
};

/**
 * Evidence with its scope made explicit. "Valid" alone is misleading: evidence
 * can be valid but scoped to a SHA this run no longer tracks, which is exactly
 * the state a head change creates.
 */
export function evidenceRows(run: ProcedureRun): EvidenceRow[] {
  return run.evidence.map((evidence) => {
    const scopeLabel =
      evidence.scope.kind === "head_sha" ? `head ${shortSha(evidence.scope.headSha)}` : "whole run";
    const appliesHere = evidence.scope.kind === "run" || evidence.scope.headSha === run.headSha;
    return { evidence, scopeLabel, isValidHere: evidence.state === "valid" && appliesHere };
  });
}

export function openDecisions(run: ProcedureRun): DecisionRequest[] {
  return run.decisions.filter((decision) => decision.status === "open");
}

export function resolvedDecisions(run: ProcedureRun): DecisionRequest[] {
  return run.decisions.filter((decision) => decision.status !== "open");
}

/**
 * The stable delivery identity for resolving a decision.
 *
 * Derived from the decision and the chosen option rather than generated, so the
 * SAME operator intent always produces the SAME `sourceEventId`. Retrying after
 * a lost response, a reload, or a daemon restart therefore lands on the kernel's
 * dedup ledger as the identical fact and comes back `duplicate_delivery` instead
 * of resolving the gate twice. A fresh random id per click would defeat exactly
 * the guarantee the kernel provides.
 */
export function decisionDeliveryId(decisionRequestId: string, optionId: string): string {
  return `control-decision:${decisionRequestId}:${optionId}`;
}

export type RetryableDelivery = {
  decisionRequestId: string;
  optionId: string;
  optionLabel: string;
  deliveryId: string;
};

/**
 * The redelivery an operator may safely re-issue for an already-resolved
 * decision.
 *
 * This exists because idempotency is only trustworthy if it can be exercised.
 * Once a gate resolves the option buttons disappear, so without this there is no
 * way to re-send the exact same durable delivery and see the kernel refuse it as
 * a duplicate — the guarantee would be asserted but never demonstrated.
 *
 * Returns nothing unless the resolved choice maps back to a real option on the
 * decision: a withdrawn decision, a missing `selectedOptionId`, or an option id
 * that is not among the decision's own options cannot be re-issued safely,
 * because the delivery id would name an intent the operator never expressed.
 */
export function retryableDelivery(decision: DecisionRequest): RetryableDelivery | undefined {
  if (decision.status !== "resolved") return undefined;
  if (!decision.selectedOptionId) return undefined;
  const option = decision.options.find((candidate) => candidate.id === decision.selectedOptionId);
  if (!option) return undefined;
  return {
    decisionRequestId: decision.id,
    optionId: option.id,
    optionLabel: option.label,
    deliveryId: decisionDeliveryId(decision.id, option.id),
  };
}

/** A human-readable PR choice. The durable id and SHA travel internally. */
export type PullRequestChoice = {
  id: string;
  label: string;
  description: string;
  headSha: string;
};

/**
 * Pull request states worth driving to readiness.
 *
 * `merged` and `closed` are excluded: readiness asks "may this be merged?", and
 * that question is already answered for them. A run against one would gather
 * evidence nobody can act on and would occupy the subject's active slot for a
 * pull request that no longer exists as work.
 */
const LAUNCHABLE_PULL_REQUEST_STATES: readonly GitHubPullRequestRecord["state"][] = [
  "draft",
  "open",
];

export function isLaunchablePullRequest(pullRequest: GitHubPullRequestRecord): boolean {
  return LAUNCHABLE_PULL_REQUEST_STATES.includes(pullRequest.state);
}

/**
 * The pull requests an operator may start readiness for.
 *
 * Two independent filters, deliberately not conflated:
 *  - state: only actionable (draft/open) records can be launched at all.
 *  - governance: a run still holding the subject's active slot hides its PR,
 *    because the daemon would refuse a second one. A TERMINAL run does not hide
 *    it — the daemon accepts a new run, so an otherwise actionable PR must stay
 *    offerable.
 *
 * This filters launch choices only. Runs for merged or closed pull requests
 * remain fully inspectable in the list; history is not hidden, only new work.
 */
export function pullRequestChoices(
  pullRequests: readonly GitHubPullRequestRecord[],
  runs: readonly ProcedureRun[],
): PullRequestChoice[] {
  const governed = new Set(runs.filter(isActiveRun).map((run) => run.subject.pullRequestId));
  return pullRequests
    .filter((pullRequest) => isLaunchablePullRequest(pullRequest))
    .filter((pullRequest) => !governed.has(pullRequest.id))
    .map((pullRequest) => ({
      id: pullRequest.id,
      label: `${pullRequest.repositoryFullName} #${pullRequest.number}`,
      description: `${pullRequest.state} · ${pullRequest.title} · ${pullRequest.headRef} @ ${shortSha(pullRequest.headSha)}`,
      headSha: pullRequest.headSha,
    }));
}

export function findPullRequest(
  pullRequests: readonly GitHubPullRequestRecord[],
  pullRequestId: string,
): GitHubPullRequestRecord | undefined {
  return pullRequests.find((pullRequest) => pullRequest.id === pullRequestId);
}

/** Subject identity for a run, preferring the PR's own labels over its id. */
export function subjectLabel(
  run: ProcedureRun,
  pullRequests: readonly GitHubPullRequestRecord[],
): string {
  const pullRequest = findPullRequest(pullRequests, run.subject.pullRequestId);
  return pullRequest
    ? `${pullRequest.repositoryFullName} #${pullRequest.number}`
    : `Pull request ${shortId(run.subject.pullRequestId, 12)}`;
}

export function workstreamOf(
  workstreams: readonly Workstream[],
  run: ProcedureRun,
): Workstream | undefined {
  return workstreams.find((workstream) => workstream.id === run.workstreamId);
}

/**
 * Executor references a step attempt actually recorded. The overseer links to
 * sessions; it never claims to own them, so a reference with no session id
 * yields no link rather than a fabricated one.
 */
export type ExecutorLink = {
  stepId: string;
  attempt: number;
  sessionId: string;
};

export function executorLinks(run: ProcedureRun): ExecutorLink[] {
  const links: ExecutorLink[] = [];
  for (const step of run.steps) {
    for (const attempt of step.attempts) {
      if (attempt.executor?.kind === "session") {
        links.push({
          stepId: step.stepId,
          attempt: attempt.attempt,
          sessionId: attempt.executor.sessionId,
        });
      }
    }
  }
  return links;
}

/**
 * Guard against a slower refresh overwriting a newer selection's data.
 *
 * Every load is stamped with the selection it was issued for and a monotonic
 * request number; a response is only applied when it is both for the CURRENT
 * selection and not older than what has already landed. Without both checks a
 * refresh issued before the operator moved on would clobber the newer run.
 */
export function shouldApplyResponse(
  current: { selectionKey: string; appliedRequest: number },
  incoming: { selectionKey: string; request: number },
): boolean {
  if (incoming.selectionKey !== current.selectionKey) return false;
  return incoming.request > current.appliedRequest;
}

export type SelectionGuard = {
  /** Point the guard at the selection now on screen. */
  select: (selectionKey: string) => void;
  /** Stamp a request as it is issued. */
  issue: () => number;
  /** Whether a landed response may be applied, recording it when it may. */
  accept: (selectionKey: string, request: number) => boolean;
};

/**
 * The live ordering guard the view uses.
 *
 * The subtlety this exists to prevent: a per-request closure that captures the
 * selection it was created for can only ever compare that value against itself,
 * which always passes and lets a slow response for run A repaint the inspector
 * after the operator has moved to run B. The guard therefore holds the CURRENT
 * selection by reference and compares landed responses against that, never
 * against whatever was current when the request was issued.
 */
export function createSelectionGuard(initialSelection = ""): SelectionGuard {
  let selectionKey = initialSelection;
  let issued = 0;
  let appliedRequest = 0;
  return {
    select: (next) => {
      selectionKey = next;
    },
    issue: () => (issued += 1),
    accept: (incomingSelection, request) => {
      const allowed = shouldApplyResponse(
        { selectionKey, appliedRequest },
        { selectionKey: incomingSelection, request },
      );
      if (allowed) appliedRequest = request;
      return allowed;
    },
  };
}
