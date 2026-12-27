import { WORKFLOW_SCRIPT_RUNTIME_RECONCILER } from "./script-runtime-recovery-contract";
import type {
  WorkflowAttentionAction,
  WorkflowAttentionAgentExecutionState,
  WorkflowAttentionEvidenceReference,
  WorkflowAttentionItem,
  WorkflowAttentionListQuery,
  WorkflowAttentionListResponse,
  WorkflowAttentionRecovery,
  WorkflowAttentionRecoveryOption,
  WorkflowExecutionAttempt,
  WorkflowExecutionRecoveryAction,
  WorkflowExecutionRecoveryEvent,
  WorkflowExecutionRun,
} from "@agent-canvas/shared";
import type { WorkflowAgentExecutionRecord } from "./agent-runtime-contract";
import type { WorkflowAgentExecutionStore } from "./agent-runtime-store";
import type { WorkflowExecutionStore } from "./execution-store";

export type WorkflowAttentionProjectionSources = {
  runs: readonly WorkflowExecutionRun[];
  agentExecutions: readonly WorkflowAgentExecutionRecord[];
  recoveryEvents?: readonly WorkflowExecutionRecoveryEvent[];
  recoverySupport?: WorkflowAttentionRecoverySupport;
};

export type WorkflowAttentionRecoverySupport = {
  commands: true;
  dependencyRecheck: boolean;
  reconcilers: readonly { id: string; version: number }[];
};

const TITLE_MAX_LENGTH = 1_000;
const DETAIL_MAX_LENGTH = 8_000;
const QUESTION_MAX_LENGTH = 4_000;
const OPTION_ID_MAX_LENGTH = 500;
const OPTION_LABEL_MAX_LENGTH = 500;

function boundedText(value: string | undefined, maxLength: number) {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  return normalized.length <= maxLength ? normalized : normalized.slice(0, maxLength).trimEnd();
}

function titleText(value: string | undefined, fallback: string) {
  return boundedText(value, TITLE_MAX_LENGTH) ?? fallback;
}

function isCancellable(run: WorkflowExecutionRun) {
  return run.status === "running" || run.status === "waiting_human";
}

function cancelAction(run: WorkflowExecutionRun): WorkflowAttentionAction[] {
  return isCancellable(run) ? [{ kind: "cancel_run", runId: run.id }] : [];
}

function attemptEvidence(attempt: WorkflowExecutionAttempt): WorkflowAttentionEvidenceReference {
  return {
    kind: "attempt",
    attemptId: attempt.id,
    effectId: attempt.effectId,
    attempt: attempt.attempt,
    status: attempt.status,
    ...(attempt.attemptFence ? { attemptFence: attempt.attemptFence } : {}),
    ...(attempt.resultDigest ? { resultDigest: attempt.resultDigest } : {}),
  };
}

function executionEvidence(
  execution: WorkflowAgentExecutionRecord,
  state: WorkflowAttentionAgentExecutionState,
): WorkflowAttentionEvidenceReference {
  return {
    kind: "agent_execution",
    executionId: execution.id,
    attemptFence: execution.attemptFence,
    state,
    ...(execution.failureClass ? { failureClass: execution.failureClass } : {}),
    ...(execution.resultDigest ? { resultDigest: execution.resultDigest } : {}),
  };
}

function isAttentionExecutionState(
  state: WorkflowAgentExecutionRecord["state"],
): state is WorkflowAttentionAgentExecutionState {
  return (
    state === "waiting_human" ||
    state === "awaiting_result" ||
    state === "failed" ||
    state === "unknown_completion"
  );
}

function openSessionAction(execution: WorkflowAgentExecutionRecord): WorkflowAttentionAction[] {
  return execution.sessionId
    ? [
        {
          kind: "open_session",
          sessionId: execution.sessionId,
          executionId: execution.id,
          attemptFence: execution.attemptFence,
        },
      ]
    : [];
}

function detailFor(execution: WorkflowAgentExecutionRecord) {
  return (
    boundedText(execution.error, DETAIL_MAX_LENGTH) ??
    boundedText(execution.result?.summary, DETAIL_MAX_LENGTH)
  );
}

function stepTitle(run: WorkflowExecutionRun, stepId: string) {
  return titleText(
    run.versionSnapshot.executable.steps.find((step) => step.id === stepId)?.title,
    stepId,
  );
}

function isLatestAttempt(run: WorkflowExecutionRun, attempt: WorkflowExecutionAttempt) {
  return !run.attempts.some(
    (candidate) => candidate.stepId === attempt.stepId && candidate.attempt > attempt.attempt,
  );
}

function isResolvedByRecovery(
  run: WorkflowExecutionRun,
  attempt: WorkflowExecutionAttempt,
  recoveryEvents: readonly WorkflowExecutionRecoveryEvent[] | undefined,
) {
  const step = run.steps.find((candidate) => candidate.stepId === attempt.stepId);
  if (!step) return false;
  return Boolean(
    recoveryEvents?.some((event) => {
      const exactTarget =
        event.runId === run.id &&
        event.stepId === attempt.stepId &&
        event.attemptId === attempt.id &&
        event.attempt === attempt.attempt &&
        event.effectId === attempt.effectId &&
        event.expectedAttemptFence === attempt.attemptFence;
      if (!exactTarget) return false;
      if (event.outcome === "confirmed_succeeded") return step.status === "succeeded";
      if (event.outcome === "confirmed_failed" || event.outcome === "failed_by_human") {
        return step.status === "failed";
      }
      return false;
    }),
  );
}

function stepDefinition(run: WorkflowExecutionRun, stepId: string) {
  return run.versionSnapshot.executable.steps.find((candidate) => candidate.id === stepId);
}

function retrySafety(run: WorkflowExecutionRun, attempt: WorkflowExecutionAttempt) {
  const definition = stepDefinition(run, attempt.stepId);
  if (definition?.kind === "action") {
    return run.resolvedActions[definition.id]?.capability.recovery?.retrySafety ?? "never";
  }
  if (definition?.kind !== "agent") return "never";
  const capabilities = run.resolvedExecutions[definition.id]?.capabilities;
  if (!capabilities?.length) return "never";
  const policies = capabilities.map((capability) => capability.recovery?.retrySafety ?? "never");
  if (policies.every((policy) => policy === "automatic_safe")) return "automatic_safe";
  return policies.every((policy) => policy !== "never") ? "manual_only" : "never";
}

function frozenReconciler(run: WorkflowExecutionRun, attempt: WorkflowExecutionAttempt) {
  const definition = stepDefinition(run, attempt.stepId);
  if (definition?.kind === "script") return WORKFLOW_SCRIPT_RUNTIME_RECONCILER;
  if (definition?.kind === "action") {
    const policy = run.resolvedActions[definition.id]?.capability.recovery?.reconciliation;
    return policy?.kind === "registered"
      ? { id: policy.reconcilerId, version: policy.version }
      : undefined;
  }
  if (definition?.kind !== "agent") return undefined;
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

function hasExactDependencyIdentity(attempt: WorkflowExecutionAttempt) {
  const dependency = attempt.failure?.dependency;
  if (!dependency || !/^[a-f0-9]{64}$/u.test(dependency.digest ?? "")) return false;
  if (dependency.kind !== "credential" && dependency.scopes !== undefined) return false;
  if (dependency.kind === "provider") return dependency.version === undefined;
  if (dependency.kind === "credential") {
    return dependency.version === undefined && dependency.scopes !== undefined;
  }
  if (dependency.kind === "capability" || dependency.kind === "profile") {
    if (!/^[1-9][0-9]*$/u.test(dependency.version ?? "")) return false;
    return Number.isSafeInteger(Number(dependency.version));
  }
  return Boolean(dependency.version?.trim());
}

function unavailableRecovery(
  action: WorkflowExecutionRecoveryAction,
  reason: Extract<WorkflowAttentionRecoveryOption, { available: false }>["reason"],
): WorkflowAttentionRecoveryOption {
  return { action, available: false, reason };
}

function recoveryProjection(
  run: WorkflowExecutionRun,
  attempt: WorkflowExecutionAttempt,
  sources: Pick<WorkflowAttentionProjectionSources, "recoveryEvents" | "recoverySupport">,
):
  | { recovery: WorkflowAttentionRecovery; actions: WorkflowAttentionItem["allowedActions"] }
  | undefined {
  const failure = attempt.failure;
  const step = run.steps.find((candidate) => candidate.stepId === attempt.stepId);
  if (
    !failure ||
    !attempt.attemptFence ||
    run.status !== "waiting_human" ||
    step?.status !== "waiting_human"
  ) {
    return undefined;
  }
  const support = sources.recoverySupport?.commands === true ? sources.recoverySupport : undefined;
  const fail: WorkflowAttentionRecoveryOption = support
    ? { action: "fail", available: true }
    : unavailableRecovery("fail", "command_not_integrated");
  let retry: WorkflowAttentionRecoveryOption;
  const policy = run.versionSnapshot.executable.policies.defaultRetry;
  if (!support) {
    retry = unavailableRecovery("retry", "command_not_integrated");
  } else if (!policy || attempt.attempt >= policy.maxAttempts) {
    retry = unavailableRecovery("retry", "retry_budget_exhausted");
  } else if (retrySafety(run, attempt) === "never") {
    retry = unavailableRecovery("retry", "retry_forbidden_by_snapshot");
  } else if (failure.class === "unknown_completion") {
    const confirmedNotStarted = sources.recoveryEvents?.some(
      (event) =>
        event.runId === run.id &&
        event.stepId === attempt.stepId &&
        event.attemptId === attempt.id &&
        event.attempt === attempt.attempt &&
        event.effectId === attempt.effectId &&
        event.expectedAttemptFence === attempt.attemptFence &&
        event.action === "reconcile" &&
        event.outcome === "confirmed_not_started" &&
        event.receipt?.kind === "reconciliation",
    );
    retry = confirmedNotStarted
      ? { action: "retry", available: true }
      : unavailableRecovery("retry", "authoritative_not_started_required");
  } else if (failure.class === "missing_dependency" || failure.class === "missing_credential") {
    retry = !hasExactDependencyIdentity(attempt)
      ? unavailableRecovery("retry", "dependency_identity_unpinned")
      : support.dependencyRecheck
        ? { action: "retry", available: true }
        : unavailableRecovery("retry", "dependency_recheck_unavailable");
  } else if (failure.class === "known_transient" || failure.class === "invalid_result") {
    retry = { action: "retry", available: true };
  } else {
    retry = unavailableRecovery("retry", "failure_not_retryable");
  }

  let reconcile: WorkflowAttentionRecoveryOption;
  if (!support) {
    reconcile = unavailableRecovery("reconcile", "command_not_integrated");
  } else if (failure.class !== "unknown_completion") {
    reconcile = unavailableRecovery("reconcile", "failure_not_reconcilable");
  } else {
    const frozen = frozenReconciler(run, attempt);
    reconcile =
      frozen &&
      support.reconcilers.some(
        (candidate) => candidate.id === frozen.id && candidate.version === frozen.version,
      )
        ? { action: "reconcile", available: true }
        : unavailableRecovery("reconcile", "reconciler_unavailable");
  }

  const options = [retry, reconcile, fail];
  const actions = options.flatMap((option) =>
    option.available
      ? [
          {
            kind: "recover_step" as const,
            action: option.action,
            runId: run.id,
            stepId: attempt.stepId,
            attempt: attempt.attempt,
            attemptFence: attempt.attemptFence!,
            effectId: attempt.effectId,
          },
        ]
      : [],
  );
  return { recovery: { failure, options }, actions };
}

function baseItem(
  run: WorkflowExecutionRun,
  stepId: string,
): Pick<
  WorkflowAttentionItem,
  | "state"
  | "workflowId"
  | "workflowVersion"
  | "workflowDigest"
  | "runId"
  | "runStatus"
  | "stepId"
  | "expiry"
> {
  return {
    state: "open",
    workflowId: run.workflowId,
    workflowVersion: run.workflowVersion,
    workflowDigest: run.workflowDigest,
    runId: run.id,
    runStatus: run.status,
    stepId,
    expiry: { kind: "none" },
  };
}

function decisionItems(run: WorkflowExecutionRun): WorkflowAttentionItem[] {
  return run.decisions
    .filter((decision) => decision.status === "open" && !decision.snapshotApproval?.refreshing)
    .map((decision) => ({
      id: `workflow-decision:${decision.id}`,
      ...baseItem(run, decision.stepId),
      decisionId: decision.id,
      reason: "human_decision",
      reasonCode: "decision.open",
      severity: "normal",
      title: titleText(decision.question, "Workflow decision needs human input"),
      requiredInput: {
        kind: "decision_response",
        inputSchema: decision.inputSchema,
        outcomes: decision.outcomes,
        ...(decision.snapshotApproval
          ? {
              snapshotApproval: {
                revision: decision.snapshotApproval.revision,
                snapshotDigest: decision.snapshotApproval.snapshotDigest,
              },
            }
          : {}),
      },
      evidence: [{ kind: "decision", decisionId: decision.id, status: "open" }],
      allowedActions: [
        { kind: "respond_decision", runId: run.id, decisionId: decision.id },
        ...cancelAction(run),
      ],
      createdAt: decision.requestedAt,
      updatedAt: run.updatedAt,
    }));
}

function executionItem(
  run: WorkflowExecutionRun,
  attempt: WorkflowExecutionAttempt,
  execution: WorkflowAgentExecutionRecord,
  sources: Pick<WorkflowAttentionProjectionSources, "recoveryEvents" | "recoverySupport">,
): WorkflowAttentionItem | undefined {
  if (!isAttentionExecutionState(execution.state)) return undefined;
  if (attempt.failure && attempt.failure.class !== "unknown_completion") return undefined;
  const recovery = recoveryProjection(run, attempt, sources);
  const common = {
    ...baseItem(run, execution.stepId),
    attempt: execution.attempt,
    attemptId: attempt.id,
    effectId: execution.effectId,
    executionId: execution.id,
    ...(execution.sessionId ? { sessionId: execution.sessionId } : {}),
    evidence: [attemptEvidence(attempt), executionEvidence(execution, execution.state)],
    expiry: { kind: "none" as const },
    createdAt: execution.createdAt,
    updatedAt: execution.updatedAt,
    ...(recovery ? { recovery: recovery.recovery } : {}),
  };
  const actions = [
    ...openSessionAction(execution),
    ...(recovery?.actions ?? []),
    ...cancelAction(run),
  ];
  const detail = detailFor(execution);

  if (execution.state === "waiting_human") {
    const decision =
      execution.result?.status === "needs_decision" ? execution.result.decision : undefined;
    const question = boundedText(decision?.question, QUESTION_MAX_LENGTH);
    return {
      id: `workflow-agent:${execution.id}:${execution.attemptFence}:human-boundary`,
      ...common,
      reason: "executor_human_boundary",
      reasonCode: "agent.human_boundary",
      severity: "normal",
      title: titleText(decision?.question, "Workflow executor needs human input"),
      ...(detail ? { detail } : {}),
      requiredInput: execution.sessionId
        ? {
            kind: "session_intervention",
            sessionId: execution.sessionId,
            ...(question ? { question } : {}),
            ...(decision?.options
              ? {
                  options: decision.options.flatMap((option) => {
                    const id = boundedText(option.id, OPTION_ID_MAX_LENGTH);
                    const label = boundedText(option.label, OPTION_LABEL_MAX_LENGTH);
                    return id && label ? [{ id, label }] : [];
                  }),
                }
              : {}),
          }
        : { kind: "none" },
      allowedActions: actions,
    };
  }

  if (execution.state === "awaiting_result" && execution.failureClass === "invalid_result") {
    return {
      id: `workflow-agent:${execution.id}:${execution.attemptFence}:invalid-result`,
      ...common,
      reason: "invalid_result",
      reasonCode: "agent.invalid_result",
      severity: "high",
      title: "Workflow executor returned an invalid result",
      ...(detail ? { detail } : {}),
      requiredInput: { kind: "none" },
      allowedActions: actions,
    };
  }

  if (execution.state === "unknown_completion" || execution.failureClass === "unknown_completion") {
    return {
      id: `workflow-agent:${execution.id}:${execution.attemptFence}:unknown-completion`,
      ...common,
      reason: "unknown_effect",
      reasonCode: "agent.unknown_completion",
      severity: "critical",
      title: "Workflow executor completion is unknown",
      ...(detail ? { detail } : {}),
      requiredInput: { kind: "none" },
      allowedActions: actions,
    };
  }

  if (execution.state === "failed" && execution.failureClass === "known_failure") {
    return {
      id: `workflow-agent:${execution.id}:${execution.attemptFence}:known-failure`,
      ...common,
      reason: "known_failure",
      reasonCode: "agent.known_failure",
      severity: "high",
      title: "Workflow executor failed",
      ...(detail ? { detail } : {}),
      requiredInput: { kind: "none" },
      allowedActions: actions,
    };
  }

  return undefined;
}

function agentItems(
  run: WorkflowExecutionRun,
  executions: readonly WorkflowAgentExecutionRecord[],
  sources: Pick<WorkflowAttentionProjectionSources, "recoveryEvents" | "recoverySupport">,
) {
  const items: WorkflowAttentionItem[] = [];
  const projectedAttemptIds = new Set<string>();
  for (const execution of executions) {
    const attempt = run.attempts.find((candidate) =>
      attemptMatchesExecution(run, candidate, execution),
    );
    if (!attempt || !isLatestAttempt(run, attempt)) continue;
    if (attempt.status === "succeeded" || attempt.status === "cancelled") continue;
    if (isResolvedByRecovery(run, attempt, sources.recoveryEvents)) continue;
    const item = executionItem(run, attempt, execution, sources);
    if (!item) continue;
    items.push(item);
    projectedAttemptIds.add(attempt.id);
  }
  return { items, projectedAttemptIds };
}

function attemptMatchesExecution(
  run: WorkflowExecutionRun,
  attempt: WorkflowExecutionAttempt,
  execution: WorkflowAgentExecutionRecord,
) {
  return (
    run.id === attempt.runId &&
    run.id === execution.runId &&
    attempt.runId === execution.runId &&
    attempt.stepId === execution.stepId &&
    attempt.attempt === execution.attempt &&
    attempt.effectId === execution.effectId &&
    attempt.attemptFence === execution.attemptFence &&
    (attempt.executorId === undefined || attempt.executorId === execution.id)
  );
}

function attemptFailureItems(
  run: WorkflowExecutionRun,
  excludedAttemptIds: ReadonlySet<string>,
  sources: Pick<WorkflowAttentionProjectionSources, "recoveryEvents" | "recoverySupport">,
): WorkflowAttentionItem[] {
  return run.attempts
    .filter(
      (attempt) =>
        (attempt.status === "unknown_completion" ||
          attempt.failure?.class === "invalid_result" ||
          attempt.failure?.class === "known_transient" ||
          attempt.failure?.class === "missing_dependency" ||
          attempt.failure?.class === "missing_credential") &&
        !excludedAttemptIds.has(attempt.id) &&
        isLatestAttempt(run, attempt) &&
        !isResolvedByRecovery(run, attempt, sources.recoveryEvents),
    )
    .map((attempt) => {
      const recovery = recoveryProjection(run, attempt, sources);
      const failureClass = attempt.failure?.class;
      const presentation =
        failureClass === "missing_dependency"
          ? {
              reason: "missing_dependency" as const,
              reasonCode: "attempt.missing_dependency" as const,
              severity: "high" as const,
              title: `${stepTitle(run, attempt.stepId)} is missing a required dependency`,
            }
          : failureClass === "missing_credential"
            ? {
                reason: "missing_credential" as const,
                reasonCode: "attempt.missing_credential" as const,
                severity: "high" as const,
                title: `${stepTitle(run, attempt.stepId)} is missing a required credential`,
              }
            : failureClass === "invalid_result"
              ? {
                  reason: "invalid_result" as const,
                  reasonCode: "attempt.invalid_result" as const,
                  severity: "high" as const,
                  title: `${stepTitle(run, attempt.stepId)} returned an invalid result`,
                }
              : failureClass === "known_transient"
                ? {
                    reason: "known_failure" as const,
                    reasonCode: "attempt.known_transient" as const,
                    severity: "high" as const,
                    title: `${stepTitle(run, attempt.stepId)} hit a transient failure`,
                  }
                : {
                    reason: "unknown_effect" as const,
                    reasonCode: "action.unknown_completion" as const,
                    severity: "critical" as const,
                    title: `${stepTitle(run, attempt.stepId)} completion is unknown`,
                  };
      const detail = boundedText(attempt.failure?.message ?? attempt.error, DETAIL_MAX_LENGTH);
      return {
        id: `workflow-attempt:${attempt.id}:${attempt.attemptFence ?? attempt.effectId}:${failureClass ?? "unknown-completion"}`,
        ...baseItem(run, attempt.stepId),
        attempt: attempt.attempt,
        attemptId: attempt.id,
        effectId: attempt.effectId,
        ...presentation,
        title: titleText(presentation.title, "Workflow step needs recovery"),
        ...(detail ? { detail } : {}),
        requiredInput: { kind: "none" },
        evidence: [attemptEvidence(attempt)],
        expiry: { kind: "none" },
        allowedActions: [...(recovery?.actions ?? []), ...cancelAction(run)],
        ...(recovery ? { recovery: recovery.recovery } : {}),
        createdAt: attempt.startedAt,
        updatedAt: attempt.updatedAt,
      };
    });
}

const SEVERITY_ORDER: Record<WorkflowAttentionItem["severity"], number> = {
  critical: 0,
  high: 1,
  normal: 2,
};

export function projectWorkflowAttention(
  sources: WorkflowAttentionProjectionSources,
  query: WorkflowAttentionListQuery = {},
): WorkflowAttentionListResponse {
  const items = sources.runs.flatMap((run) => {
    if (query.workflowId && run.workflowId !== query.workflowId) return [];
    if (query.runId && run.id !== query.runId) return [];
    if (query.reason === "human_decision") return decisionItems(run);
    const scopedRecoveryEvents = sources.recoveryEvents?.filter((event) => event.runId === run.id);
    const recoverySources = {
      recoveryEvents: scopedRecoveryEvents,
      recoverySupport: sources.recoverySupport,
    };
    const agents = agentItems(run, sources.agentExecutions, recoverySources);
    return [
      ...decisionItems(run),
      ...agents.items,
      ...attemptFailureItems(run, agents.projectedAttemptIds, recoverySources),
    ];
  });
  return {
    items: items
      .filter((item) => !query.reason || item.reason === query.reason)
      .sort(
        (left, right) =>
          SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity] ||
          left.createdAt.localeCompare(right.createdAt) ||
          left.id.localeCompare(right.id),
      ),
  };
}

export function createWorkflowAttentionReadModel({
  runs,
  agentExecutions,
  recoverySupport,
}: {
  runs: Pick<WorkflowExecutionStore, "getRun" | "listRuns"> &
    Partial<Pick<WorkflowExecutionStore, "listRecoveryEvents" | "listRunsWithOpenDecisions">>;
  agentExecutions: Pick<WorkflowAgentExecutionStore, "list">;
  recoverySupport?: WorkflowAttentionRecoverySupport;
}) {
  return {
    list(query: WorkflowAttentionListQuery = {}) {
      const decisionsOnly = query.reason === "human_decision";
      const selectedRuns = query.runId
        ? [runs.getRun(query.runId)].filter(
            (run): run is WorkflowExecutionRun =>
              Boolean(run) && (!query.workflowId || run?.workflowId === query.workflowId),
          )
        : decisionsOnly && runs.listRunsWithOpenDecisions
          ? runs.listRunsWithOpenDecisions({ workflowId: query.workflowId })
          : runs.listRuns({ workflowId: query.workflowId });
      return projectWorkflowAttention(
        {
          runs: selectedRuns,
          agentExecutions: decisionsOnly
            ? []
            : selectedRuns.flatMap((run) => agentExecutions.list(run.id)),
          recoveryEvents:
            !decisionsOnly && runs.listRecoveryEvents
              ? selectedRuns.flatMap((run) => runs.listRecoveryEvents!(run.id))
              : [],
          recoverySupport,
        },
        query,
      );
    },
  };
}

export type WorkflowAttentionReadModel = ReturnType<typeof createWorkflowAttentionReadModel>;
