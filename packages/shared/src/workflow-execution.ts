import type { RuntimeAdapter } from "./runtime";
import type { SessionRuntimeMode } from "./sessions";
import type {
  WorkflowActor,
  WorkflowAgentAuthority,
  WorkflowAgentLimits,
  WorkflowAssetReference,
  WorkflowCapabilityReference,
  WorkflowDecisionOutcome,
  WorkflowAuthoredExecutableDocument,
} from "./workflow-authoring";
import type {
  WorkflowExecutionProfileReference,
  WorkflowActionEvaluationMode,
  WorkflowActionRunPurpose,
  WorkflowResolvedActionCapabilitySnapshot,
  WorkflowResolvedActionProfileSnapshot,
  WorkflowResolvedAssetSnapshot,
  WorkflowResolvedCapabilitySnapshot,
} from "./workflow-execution-profiles";
import type { WorkflowExecutionControlProjection } from "./workflow-control";

export const WORKFLOW_EXECUTION_RUN_STATUSES = [
  "running",
  "waiting_human",
  "waiting_external",
  "waiting_child",
  "needs_attention",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type WorkflowExecutionRunStatus = (typeof WORKFLOW_EXECUTION_RUN_STATUSES)[number];

export const WORKFLOW_EXECUTION_STEP_STATUSES = [
  "pending",
  "running",
  "waiting_human",
  "waiting_external",
  "waiting_child",
  "needs_attention",
  "succeeded",
  "failed",
  "cancelled",
  "skipped",
] as const;
export type WorkflowExecutionStepStatus = (typeof WORKFLOW_EXECUTION_STEP_STATUSES)[number];

export const WORKFLOW_EXECUTION_ATTEMPT_STATUSES = [
  "running",
  "succeeded",
  "failed",
  "unknown_completion",
  "cancelled",
] as const;
export type WorkflowExecutionAttemptStatus = (typeof WORKFLOW_EXECUTION_ATTEMPT_STATUSES)[number];

/** Immutable activated behavior copied into each run, including its exact bytes. */
export type WorkflowExecutionVersionSnapshot = {
  workflowId: string;
  version: number;
  digest: string;
  sourceDraftRevision: number;
  executableSnapshot: string;
  executable: WorkflowAuthoredExecutableDocument;
};

/** Sanitized daemon-resolved execution identity. Credential values are forbidden. */
export type WorkflowResolvedExecutionSnapshot = {
  hostId: string;
  contextId: string;
  runtimeAdapter: RuntimeAdapter;
  providerInstanceId: string;
  providerTransport: string;
  providerConfigDigest: string;
  runtimeMode: SessionRuntimeMode;
  profileId: string;
  profile?: WorkflowExecutionProfileReference;
  profileDigest?: string;
  model?: string;
  capabilityReferences: readonly WorkflowCapabilityReference[];
  capabilities?: readonly WorkflowResolvedCapabilitySnapshot[];
  skillReferences: readonly WorkflowAssetReference[];
  mcpReferences: readonly WorkflowAssetReference[];
  assets?: readonly WorkflowResolvedAssetSnapshot[];
  authority: WorkflowAgentAuthority;
  limits: WorkflowAgentLimits;
  contextRevisionId?: string;
};

/** Trusted, daemon-resolved action implementation copied into an immutable run. */
export type WorkflowResolvedActionSnapshot = {
  capability: WorkflowResolvedActionCapabilitySnapshot;
  context: {
    hostId: string;
    contextId: string;
    contextRevisionId?: string;
  };
  runPurpose: WorkflowActionRunPurpose;
  evaluationMode?: WorkflowActionEvaluationMode;
  profile?: WorkflowResolvedActionProfileSnapshot;
};

export type WorkflowExecutionSelection = {
  contextId: string;
  providerInstanceId: string;
  runtimeMode: SessionRuntimeMode;
  runtimeAdapter?: RuntimeAdapter;
  contextRevisionId?: string;
};

export type StartWorkflowExecutionRequest = {
  workflowId: string;
  /** Omit to pin the workflow's currently selected active version. */
  version?: number;
  inputs: Record<string, unknown>;
  execution: WorkflowExecutionSelection;
};

export type WorkflowExecutionStep = {
  runId: string;
  stepId: string;
  kind:
    | "action"
    | "agent"
    | "decision"
    | "invoke"
    | "repeat"
    | "external_wait"
    | "branch"
    | "script"
    | "event_loop";
  status: WorkflowExecutionStepStatus;
  attempt: number;
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
  summary?: string;
  error?: string;
  startedAt?: string;
  completedAt?: string;
  updatedAt: string;
};

export const WORKFLOW_EXECUTION_FAILURE_CLASSES = [
  "known_transient",
  "known_terminal",
  "invalid_result",
  "unknown_completion",
  "missing_dependency",
  "missing_credential",
] as const;
export type WorkflowExecutionFailureClass = (typeof WORKFLOW_EXECUTION_FAILURE_CLASSES)[number];

export type WorkflowExecutionFailureEvidenceReference = {
  kind: string;
  id: string;
  digest?: string;
};

export type WorkflowExecutionDependencyReference = {
  kind: "capability" | "skill" | "mcp" | "profile" | "provider" | "credential";
  id: string;
  version?: string;
  digest?: string;
  scopes?: readonly string[];
};

/** Sanitized source-owned reason for a terminal attempt or a recoverable pause. */
export type WorkflowExecutionFailure = {
  class: WorkflowExecutionFailureClass;
  code: string;
  message: string;
  evidence: readonly WorkflowExecutionFailureEvidenceReference[];
  dependency?: WorkflowExecutionDependencyReference;
};

export const WORKFLOW_EXECUTION_RECOVERY_ACTIONS = ["retry", "reconcile", "fail"] as const;
export type WorkflowExecutionRecoveryAction = (typeof WORKFLOW_EXECUTION_RECOVERY_ACTIONS)[number];

export const WORKFLOW_EXECUTION_RECOVERY_OUTCOMES = [
  "retry_enqueued",
  "still_unknown",
  "confirmed_not_started",
  "confirmed_failed",
  "confirmed_succeeded",
  "failed_by_human",
] as const;
export type WorkflowExecutionRecoveryOutcome =
  (typeof WORKFLOW_EXECUTION_RECOVERY_OUTCOMES)[number];

export type WorkflowExecutionRecoveryReceipt = {
  kind: "reconciliation" | "dependency_recheck";
  source: string;
  reference: string;
  digest: string;
  observedAt: string;
};

/** Append-only audit event for an explicitly fenced recovery command. */
export type WorkflowExecutionRecoveryEvent = {
  id: string;
  idempotencyKey: string;
  requestDigest: string;
  runId: string;
  stepId: string;
  attemptId: string;
  attempt: number;
  effectId: string;
  expectedAttemptFence: string;
  action: WorkflowExecutionRecoveryAction;
  outcome: WorkflowExecutionRecoveryOutcome;
  actor: WorkflowActor;
  reason: string;
  receipt?: WorkflowExecutionRecoveryReceipt;
  receiptDigest?: string;
  createdAt: string;
};

export type WorkflowExecutionAttempt = {
  id: string;
  runId: string;
  stepId: string;
  attempt: number;
  /** Issued by the action runner or attached from the durable agent runtime. */
  attemptFence?: string;
  effectId: string;
  status: WorkflowExecutionAttemptStatus;
  execution?: WorkflowResolvedExecutionSnapshot;
  /** Durable executor receipt id, e.g. `workflow_agent_executions.id`. */
  executorId?: string;
  resultDigest?: string;
  result?: WorkflowAgentReportedResult | WorkflowActionResult;
  failure?: WorkflowExecutionFailure;
  error?: string;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
};

export type WorkflowExecutionDecision = {
  id: string;
  runId: string;
  stepId: string;
  status: "open" | "resolved" | "cancelled";
  question: string;
  inputSchema: Record<string, unknown>;
  outcomes: readonly WorkflowDecisionOutcome[];
  selectedOutcomeId?: string;
  response?: Record<string, unknown>;
  decidedBy?: WorkflowActor;
  reason?: string;
  requestedAt: string;
  resolvedAt?: string;
  snapshotApproval?: { revision: number; snapshotDigest: string; refreshing: boolean };
};

export type WorkflowEvidenceApplicability =
  | { kind: "run" }
  | { kind: "workflow_version"; workflowId: string; version: number; digest: string }
  | { kind: "context_revision"; contextId: string; revisionId: string };

export type WorkflowExecutionEvidence = {
  id: string;
  runId: string;
  stepId: string;
  attempt?: number;
  kind: string;
  state: "valid" | "stale";
  value: Record<string, unknown>;
  applicability: WorkflowEvidenceApplicability;
  observedAt: string;
  invalidatedAt?: string;
  invalidationReason?: string;
};

export type WorkflowExecutionArtifact = {
  id: string;
  runId: string;
  stepId: string;
  attempt?: number;
  kind: "structured_output" | "markdown" | "file" | "url" | "screenshot" | "video";
  name: string;
  mediaType?: string;
  uri?: string;
  content?: string;
  digest: string;
  applicability: WorkflowEvidenceApplicability;
  createdAt: string;
};

export type WorkflowExecutionRun = {
  id: string;
  workflowId: string;
  workflowVersion: number;
  workflowDigest: string;
  status: WorkflowExecutionRunStatus;
  versionSnapshot: WorkflowExecutionVersionSnapshot;
  resolvedExecutions: Readonly<Record<string, WorkflowResolvedExecutionSnapshot>>;
  resolvedActions: Readonly<Record<string, WorkflowResolvedActionSnapshot>>;
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
  steps: readonly WorkflowExecutionStep[];
  attempts: readonly WorkflowExecutionAttempt[];
  decisions: readonly WorkflowExecutionDecision[];
  evidence: readonly WorkflowExecutionEvidence[];
  artifacts: readonly WorkflowExecutionArtifact[];
  /** Present on schema-v3 runs after daemon control-node support is admitted. */
  control?: WorkflowExecutionControlProjection;
  startedBy: WorkflowActor;
  /** Present only for runs admitted by the trusted external-trigger handshake. */
  triggerProvenance?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  cancelledAt?: string;
  cancellationReason?: string;
  cancelledBy?: WorkflowActor;
};

export type WorkflowAgentReportedResult = {
  version: 1;
  status: "succeeded" | "failed" | "needs_decision";
  summary: string;
  outputs: Record<string, unknown>;
  error?: string;
  decision?: {
    question: string;
    options: readonly { id: string; label: string }[];
  };
};

export type WorkflowActionResult = {
  status: "succeeded" | "failed" | "unknown_completion";
  summary: string;
  outputs: Record<string, unknown>;
  error?: string;
  /** Required for affirmative retry eligibility; omission fails closed as known_terminal. */
  failure?: WorkflowExecutionFailure;
  artifacts?: readonly Omit<
    WorkflowExecutionArtifact,
    "id" | "runId" | "stepId" | "attempt" | "createdAt" | "applicability"
  >[];
  evidence?: readonly {
    kind: string;
    value: Record<string, unknown>;
    applicability?: WorkflowEvidenceApplicability;
  }[];
};

export type WorkflowAgentOutcome = {
  executionId: string;
  runId: string;
  stepId: string;
  attempt: number;
  attemptFence: string;
  effectId: string;
  resultDigest: string;
  outcome: "succeeded" | "failed";
  result: WorkflowAgentReportedResult;
  /** Required for affirmative retry eligibility; omission fails closed as known_terminal. */
  failure?: WorkflowExecutionFailure;
  observedAt: string;
};

export type WorkflowDecisionResponseRequest = {
  outcomeId: string;
  response: Record<string, unknown>;
  expectedRevision?: number;
  snapshotDigest?: string;
  reason?: string;
};

export type CancelWorkflowExecutionRequest = {
  reason: string;
};

export type RecoverWorkflowExecutionRequest = {
  action: WorkflowExecutionRecoveryAction;
  attempt: number;
  attemptFence: string;
  effectId: string;
  idempotencyKey: string;
  reason: string;
};

/** Durable link from an attempt executor receipt to the provider session it launched. */
export type WorkflowExecutionSessionLink = {
  executorId: string;
  sessionId: string;
};

export type WorkflowExecutionListResponse = {
  runs: WorkflowExecutionRun[];
  executorSessions: WorkflowExecutionSessionLink[];
};
/** The newest run of each workflow, for lists that only need "last run". */
export type WorkflowLatestRunSummary = {
  workflowId: string;
  runId: string;
  status: WorkflowExecutionRunStatus;
  createdAt: string;
};
export type WorkflowLatestRunsResponse = { runs: WorkflowLatestRunSummary[] };
export type WorkflowExecutionResponse = {
  run: WorkflowExecutionRun;
  executorSessions: WorkflowExecutionSessionLink[];
};
export type WorkflowExecutionAttemptsResponse = { attempts: WorkflowExecutionAttempt[] };
export type WorkflowExecutionDecisionsResponse = { decisions: WorkflowExecutionDecision[] };
export type WorkflowExecutionEvidenceResponse = { evidence: WorkflowExecutionEvidence[] };
export type WorkflowExecutionArtifactsResponse = { artifacts: WorkflowExecutionArtifact[] };
export type WorkflowExecutionRecoveryResponse = {
  run: WorkflowExecutionRun;
  event: WorkflowExecutionRecoveryEvent;
  executorSessions: WorkflowExecutionSessionLink[];
};
export type WorkflowExecutionRecoveryEventsResponse = {
  events: WorkflowExecutionRecoveryEvent[];
};
