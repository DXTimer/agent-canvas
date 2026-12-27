import type {
  RuntimeAdapter,
  SessionRuntimeMode,
  WorkflowAgentAuthority,
  WorkflowAgentLimits,
  WorkflowAssetReference,
  WorkflowEffect,
  WorkflowEffectRecord,
  WorkflowExecutionProfileReference,
  WorkflowResolvedAssetSnapshot,
  WorkflowResolvedCapabilitySnapshot,
} from "@agent-canvas/shared";

export const WORKFLOW_AGENT_RESULT_VERSION = 1 as const;

export type WorkflowAgentResult = {
  version: typeof WORKFLOW_AGENT_RESULT_VERSION;
  status: "succeeded" | "failed" | "needs_decision";
  summary: string;
  outputs: Record<string, unknown>;
  error?: string;
  decision?: {
    question: string;
    options: readonly { id: string; label: string }[];
  };
};

export type WorkflowAgentResultContract = {
  /** Capture preserves the report but never advances the workflow. */
  acceptance: "capture_only" | "accept_valid_report";
  /** Closed JSON schema from the activated workflow version, not from a caller. */
  outputSchema?: Record<string, unknown>;
};

/** Sanitized, immutable execution identity. No credential values are allowed. */
export type WorkflowAgentExecutionSnapshot = {
  hostId: string;
  contextId: string;
  runtimeAdapter: RuntimeAdapter;
  providerInstanceId: string;
  providerTransport: string;
  providerConfigDigest: string;
  runtimeMode: SessionRuntimeMode;
  profileId?: string;
  profile?: WorkflowExecutionProfileReference;
  profileDigest?: string;
  model?: string;
  capabilityReferences: readonly { capabilityId: string; version: number }[];
  capabilities?: readonly WorkflowResolvedCapabilitySnapshot[];
  skillReferences: readonly WorkflowAssetReference[];
  mcpReferences: readonly WorkflowAssetReference[];
  assets?: readonly WorkflowResolvedAssetSnapshot[];
  authority: WorkflowAgentAuthority;
  limits: WorkflowAgentLimits;
  contextRevisionId?: string;
};

/** Trusted input produced from an immutable activated version plus run inputs. */
export type ResolvedWorkflowAgentEffect = {
  /** Immutable logical effect; mutable outbox lease/status fields are excluded. */
  effect: Pick<WorkflowEffectRecord, "id" | "runId" | "stepId"> & {
    effect: WorkflowEffect;
  };
  stepId: string;
  attempt: number;
  objective: string;
  inputs: Record<string, unknown>;
  execution: WorkflowAgentExecutionSnapshot;
  resultContract: WorkflowAgentResultContract;
};

export type WorkflowAgentExecutionState =
  | "prepared"
  | "launching"
  | "running"
  | "awaiting_result"
  | "waiting_human"
  | "reported"
  | "succeeded"
  | "failed"
  | "unknown_completion"
  | "cancelled";

export type WorkflowAgentExecutionFailureClass =
  | "known_failure"
  | "invalid_result"
  | "unknown_completion";

export type WorkflowAgentExecutionRecord = {
  id: string;
  effectId: string;
  runId: string;
  stepId: string;
  attempt: number;
  /** Opaque daemon-issued nonce; every result transition must present it. */
  attemptFence: string;
  state: WorkflowAgentExecutionState;
  request: ResolvedWorkflowAgentEffect;
  execution: WorkflowAgentExecutionSnapshot;
  launchId?: string;
  sessionId?: string;
  boundaryEvent?: {
    type: string;
    timestamp: string;
  };
  result?: WorkflowAgentResult;
  resultDigest?: string;
  failureClass?: WorkflowAgentExecutionFailureClass;
  error?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
};

export type DispatchWorkflowAgentEffectRequest = {
  contextId: string;
  providerInstanceId: string;
  runtimeMode: SessionRuntimeMode;
  runtimeAdapter?: RuntimeAdapter;
};

export type DispatchWorkflowAgentEffectResponse = {
  execution: WorkflowAgentExecutionRecord;
  message: string;
};
