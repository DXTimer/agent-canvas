import type {
  RecoverWorkflowExecutionRequest,
  WorkflowAttentionAction,
  WorkflowAttentionItem,
  WorkflowAttentionRecoveryUnavailableReason,
  WorkflowExecutionRecoveryAction,
  WorkflowExecutionRecoveryEvent,
  WorkflowExecutionRun,
} from "@agent-canvas/shared";

export type WorkflowRecoveryCommand = Extract<WorkflowAttentionAction, { kind: "recover_step" }>;

export type WorkflowRecoveryPreparation =
  | {
      ok: true;
      runId: string;
      stepId: string;
      request: RecoverWorkflowExecutionRequest;
    }
  | {
      ok: false;
      kind: "invalid_reason" | "invalid_idempotency_key" | "stale";
      error: string;
    };

const ACTION_LABELS: Record<WorkflowExecutionRecoveryAction, string> = {
  retry: "Retry step",
  reconcile: "Reconcile execution",
  fail: "Fail step",
};

const UNAVAILABLE_REASON_LABELS: Record<WorkflowAttentionRecoveryUnavailableReason, string> = {
  command_not_integrated: "The recovery command is not integrated on this daemon.",
  retry_budget_exhausted: "The frozen workflow retry budget is exhausted.",
  retry_forbidden_by_snapshot: "The frozen workflow snapshot forbids retrying this step.",
  failure_not_retryable: "This failure class cannot be retried.",
  dependency_identity_unpinned: "The missing dependency is not pinned to an exact identity.",
  dependency_recheck_unavailable: "Authoritative dependency recheck is unavailable.",
  authoritative_not_started_required:
    "Retry requires an authoritative reconciliation confirming work never started.",
  failure_not_reconcilable: "This failure class cannot be reconciled.",
  reconciler_unavailable: "The frozen workflow reconciler is unavailable.",
};

const OUTCOME_LABELS: Record<WorkflowExecutionRecoveryEvent["outcome"], string> = {
  retry_enqueued: "Retry enqueued",
  still_unknown: "Completion remains unknown",
  confirmed_not_started: "Authoritatively confirmed not started",
  confirmed_failed: "Authoritatively confirmed failed",
  confirmed_succeeded: "Authoritatively confirmed succeeded",
  failed_by_human: "Failed by human decision",
};

export function workflowRecoveryActionLabel(action: WorkflowExecutionRecoveryAction) {
  return ACTION_LABELS[action];
}

export function workflowRecoveryUnavailableReasonLabel(
  reason: WorkflowAttentionRecoveryUnavailableReason,
) {
  return UNAVAILABLE_REASON_LABELS[reason];
}

export function workflowRecoveryOutcomeLabel(outcome: WorkflowExecutionRecoveryEvent["outcome"]) {
  return OUTCOME_LABELS[outcome];
}

function commandMatchesItem(item: WorkflowAttentionItem, command: WorkflowRecoveryCommand) {
  if (
    command.runId !== item.runId ||
    command.stepId !== item.stepId ||
    command.attempt !== item.attempt ||
    command.effectId !== item.effectId
  ) {
    return false;
  }
  return item.evidence.some(
    (evidence) =>
      evidence.kind === "attempt" &&
      evidence.attempt === command.attempt &&
      evidence.effectId === command.effectId &&
      evidence.attemptFence === command.attemptFence,
  );
}

/**
 * Recovery controls are fail-closed: a command must be present in both the source-owned
 * availability table and the exact allowed-action projection, with one matching fenced tuple.
 */
export function availableWorkflowRecoveryCommands(item: WorkflowAttentionItem) {
  if (!item.recovery) return [];
  return (["retry", "reconcile", "fail"] as const).flatMap((action) => {
    const options = item.recovery!.options.filter((option) => option.action === action);
    if (options.length !== 1 || !options[0]?.available) return [];
    const commands = item.allowedActions.filter(
      (candidate): candidate is WorkflowRecoveryCommand =>
        candidate.kind === "recover_step" &&
        candidate.action === action &&
        commandMatchesItem(item, candidate),
    );
    return commands.length === 1 ? [commands[0]!] : [];
  });
}

export function workflowRecoveryEventsForItem(
  item: Pick<WorkflowAttentionItem, "runId" | "stepId">,
  events: readonly WorkflowExecutionRecoveryEvent[],
) {
  return events
    .filter((event) => event.runId === item.runId && event.stepId === item.stepId)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export function workflowRecoveryReasonError(reason: string) {
  const normalized = reason.trim();
  if (!normalized) return "Enter a reason for this recovery action.";
  if (normalized.length > 4_000) return "Recovery reasons may not exceed 4,000 characters.";
  return undefined;
}

function latestAttemptForStep(run: WorkflowExecutionRun, stepId: string) {
  const attempts = run.attempts.filter((attempt) => attempt.stepId === stepId);
  if (!attempts.length) return undefined;
  const latestAttemptNumber = Math.max(...attempts.map((attempt) => attempt.attempt));
  const latest = attempts.filter((attempt) => attempt.attempt === latestAttemptNumber);
  return latest.length === 1 ? latest[0] : undefined;
}

export function prepareWorkflowRecoveryCommand(input: {
  command: WorkflowRecoveryCommand;
  currentRun: WorkflowExecutionRun;
  idempotencyKey: string;
  reason: string;
}): WorkflowRecoveryPreparation {
  const reason = input.reason.trim();
  const idempotencyKey = input.idempotencyKey.trim();
  const reasonError = workflowRecoveryReasonError(input.reason);
  if (reasonError) {
    return {
      ok: false,
      kind: "invalid_reason",
      error: reasonError,
    };
  }
  if (!idempotencyKey || idempotencyKey.length > 200) {
    return {
      ok: false,
      kind: "invalid_idempotency_key",
      error: "A valid recovery idempotency key is required.",
    };
  }

  const command = input.command;
  const step = input.currentRun.steps.find((candidate) => candidate.stepId === command.stepId);
  const latest = latestAttemptForStep(input.currentRun, command.stepId);
  if (
    input.currentRun.id !== command.runId ||
    input.currentRun.status !== "waiting_human" ||
    step?.status !== "waiting_human" ||
    !latest ||
    latest.attempt !== command.attempt ||
    latest.effectId !== command.effectId ||
    latest.attemptFence !== command.attemptFence
  ) {
    return {
      ok: false,
      kind: "stale",
      error: "This recovery item is stale. Refresh Attention before acting.",
    };
  }

  return {
    ok: true,
    runId: command.runId,
    stepId: command.stepId,
    request: {
      action: command.action,
      attempt: latest.attempt,
      attemptFence: latest.attemptFence,
      effectId: latest.effectId,
      idempotencyKey,
      reason,
    },
  };
}

export function workflowRecoveryRequestError(status: number | undefined, message: string) {
  if (status === 409) return "The recovery target changed. Refresh Attention and try again.";
  if (status === 422) return "The daemon no longer allows this recovery action. Refresh Attention.";
  return message;
}
