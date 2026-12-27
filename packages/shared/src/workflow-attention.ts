import type { WorkflowDecisionOutcome } from "./workflow-authoring";
import type {
  WorkflowExecutionAttemptStatus,
  WorkflowExecutionFailure,
  WorkflowExecutionRecoveryAction,
  WorkflowExecutionRunStatus,
} from "./workflow-execution";

export const WORKFLOW_ATTENTION_REASONS = [
  "human_decision",
  "executor_human_boundary",
  "invalid_result",
  "known_failure",
  "unknown_effect",
  "missing_dependency",
  "missing_credential",
] as const;
export type WorkflowAttentionReason = (typeof WORKFLOW_ATTENTION_REASONS)[number];

export const WORKFLOW_ATTENTION_REASON_CODES = [
  "decision.open",
  "agent.human_boundary",
  "agent.invalid_result",
  "agent.known_failure",
  "agent.unknown_completion",
  "action.unknown_completion",
  "attempt.invalid_result",
  "attempt.known_transient",
  "attempt.missing_dependency",
  "attempt.missing_credential",
] as const;
export type WorkflowAttentionReasonCode = (typeof WORKFLOW_ATTENTION_REASON_CODES)[number];

export const WORKFLOW_ATTENTION_SEVERITIES = ["normal", "high", "critical"] as const;
export type WorkflowAttentionSeverity = (typeof WORKFLOW_ATTENTION_SEVERITIES)[number];

export const WORKFLOW_ATTENTION_AGENT_EXECUTION_STATES = [
  "waiting_human",
  "awaiting_result",
  "failed",
  "unknown_completion",
] as const;
export type WorkflowAttentionAgentExecutionState =
  (typeof WORKFLOW_ATTENTION_AGENT_EXECUTION_STATES)[number];

export type WorkflowAttentionRequiredInput =
  | {
      kind: "decision_response";
      inputSchema: Record<string, unknown>;
      outcomes: readonly WorkflowDecisionOutcome[];
      snapshotApproval?: { revision: number; snapshotDigest: string };
    }
  | {
      kind: "session_intervention";
      sessionId: string;
      question?: string;
      options?: readonly { id: string; label: string }[];
    }
  | { kind: "none" };

export type WorkflowAttentionEvidenceReference =
  | {
      kind: "decision";
      decisionId: string;
      status: "open";
    }
  | {
      kind: "attempt";
      attemptId: string;
      effectId: string;
      attempt: number;
      status: WorkflowExecutionAttemptStatus;
      attemptFence?: string;
      resultDigest?: string;
    }
  | {
      kind: "agent_execution";
      executionId: string;
      attemptFence: string;
      state: WorkflowAttentionAgentExecutionState;
      failureClass?: "known_failure" | "invalid_result" | "unknown_completion";
      resultDigest?: string;
    };

export type WorkflowAttentionAction =
  | { kind: "respond_decision"; runId: string; decisionId: string }
  | {
      kind: "open_session";
      sessionId: string;
      executionId: string;
      attemptFence: string;
    }
  | { kind: "cancel_run"; runId: string }
  | {
      kind: "recover_step";
      action: WorkflowExecutionRecoveryAction;
      runId: string;
      stepId: string;
      attempt: number;
      attemptFence: string;
      effectId: string;
    };

export const WORKFLOW_ATTENTION_RECOVERY_UNAVAILABLE_REASONS = [
  "command_not_integrated",
  "retry_budget_exhausted",
  "retry_forbidden_by_snapshot",
  "failure_not_retryable",
  "dependency_identity_unpinned",
  "dependency_recheck_unavailable",
  "authoritative_not_started_required",
  "failure_not_reconcilable",
  "reconciler_unavailable",
] as const;
export type WorkflowAttentionRecoveryUnavailableReason =
  (typeof WORKFLOW_ATTENTION_RECOVERY_UNAVAILABLE_REASONS)[number];

export type WorkflowAttentionRecoveryOption =
  | { action: WorkflowExecutionRecoveryAction; available: true }
  | {
      action: WorkflowExecutionRecoveryAction;
      available: false;
      reason: WorkflowAttentionRecoveryUnavailableReason;
    };

export type WorkflowAttentionRecovery = {
  /** Sanitized source-owned failure; credential payloads are never part of this value. */
  failure: WorkflowExecutionFailure;
  /**
   * Closed command-support table. Only `available: true` entries may become controls; a
   * dependency retry still performs its authoritative live recheck when the command runs.
   */
  options: readonly WorkflowAttentionRecoveryOption[];
};

export type WorkflowAttentionItem = {
  /** Stable projection key. The source record, not this item, owns closure. */
  id: string;
  state: "open";
  workflowId: string;
  workflowVersion: number;
  workflowDigest: string;
  runId: string;
  runStatus: WorkflowExecutionRunStatus;
  stepId: string;
  attempt?: number;
  attemptId?: string;
  effectId?: string;
  executionId?: string;
  sessionId?: string;
  decisionId?: string;
  reason: WorkflowAttentionReason;
  reasonCode: WorkflowAttentionReasonCode;
  severity: WorkflowAttentionSeverity;
  title: string;
  detail?: string;
  requiredInput: WorkflowAttentionRequiredInput;
  evidence: readonly WorkflowAttentionEvidenceReference[];
  /** Phase A sources have no durable deadline/default policy. */
  expiry: { kind: "none" };
  allowedActions: readonly WorkflowAttentionAction[];
  recovery?: WorkflowAttentionRecovery;
  createdAt: string;
  updatedAt: string;
};

export type WorkflowAttentionListQuery = {
  workflowId?: string;
  runId?: string;
  reason?: WorkflowAttentionReason;
};

export type WorkflowAttentionListResponse = {
  items: WorkflowAttentionItem[];
};
