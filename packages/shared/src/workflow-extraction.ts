import type { AgentSessionOrchestrationOperation } from "./context-enabled-work";
import type { RuntimeAdapter } from "./runtime";
import type { SessionLaunchOperation } from "./sessions";
import type {
  WorkflowActor,
  WorkflowDraft,
  WorkflowExecutableDocument,
  WorkflowLayout,
  WorkflowRecord,
} from "./workflow-authoring";
import type {
  WorkflowEvaluationCase,
  WorkflowEvaluationExpectation,
  WorkflowImprovementSourceSelection,
  WorkflowImprovementSourceSnapshot,
  WorkflowImprovementTransientContext,
} from "./workflow-improvement";

export const WORKFLOW_EXTRACTION_AGENT_OPERATIONS = [
  "workflow.extraction.context",
  "workflow.extraction.submit",
] as const satisfies readonly AgentSessionOrchestrationOperation[];

export type WorkflowExtractionSourcePlan = {
  /** Ordered roots provided to the source resolver. */
  included: readonly WorkflowImprovementSourceSelection[];
  /** Ordered, explicit roots that must never enter the extraction context. */
  excluded: readonly WorkflowImprovementSourceSelection[];
};

export type WorkflowExtractionDirectives = {
  retain: readonly string[];
  omit: readonly string[];
};

export type WorkflowExtractionState = "reserved" | "submitted" | "cancelled" | "failed";

export type WorkflowExtractionJob = {
  id: string;
  idempotencyKey: string;
  requestDigest: string;
  targetWorkflowId: string;
  authoringContextId: string;
  launchIdempotencyKey: string;
  state: WorkflowExtractionState;
  generation: number;
  sourcePlan: WorkflowExtractionSourcePlan;
  directives: WorkflowExtractionDirectives;
  requestedBy: WorkflowActor;
  authoringSessionId?: string;
  launchOperationId?: string;
  orchestrationCapabilityId?: string;
  sourceSnapshotId?: string;
  sourceSnapshotDigest?: string;
  submissionIdempotencyKey?: string;
  submissionDigest?: string;
  initialExecutableDigest?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
};

export type ListWorkflowExtractionsQuery = {
  authoringContextId?: string;
  limit?: number;
};

export type ListWorkflowExtractionsResponse = {
  extractions: WorkflowExtractionJob[];
};

export type WorkflowExtractionEvaluationCaseInput = {
  id: string;
  /** A new extracted workflow always starts an evaluation case at revision 1. */
  revision: 1;
  title: string;
  inputs: Record<string, unknown>;
  expected: WorkflowEvaluationExpectation;
};

export type WorkflowExtractionProvenance = {
  extractionId: string;
  workflowId: string;
  sourceSnapshotId: string;
  sourceSnapshotDigest: string;
  sourcePlan: WorkflowExtractionSourcePlan;
  directives: WorkflowExtractionDirectives;
  initialExecutable: WorkflowExecutableDocument;
  initialExecutableDigest: string;
  evaluationCases: readonly { id: string; revision: number }[];
  rationale: string;
  createdBy: WorkflowActor;
  createdAt: string;
  provenanceState: "computed" | "restored";
};

/** Public reservation payload. Actor, session, snapshot, and provenance remain server-owned. */
export type ReserveWorkflowExtractionRequest = {
  idempotencyKey: string;
  targetWorkflowId: string;
  authoringContextId: string;
  sourcePlan: WorkflowExtractionSourcePlan;
  directives: WorkflowExtractionDirectives;
};

export type ReserveWorkflowExtractionResponse = { extraction: WorkflowExtractionJob };

export type StartWorkflowExtractionAuthoringRequest = {
  expectedGeneration: number;
  runtimeAdapter: RuntimeAdapter;
  providerInstanceId?: string;
};

export type StartWorkflowExtractionAuthoringResponse = {
  extraction: WorkflowExtractionJob;
  launch: SessionLaunchOperation;
  authoringState: "launching" | "ready";
};

export type ResolveWorkflowExtractionContextRequest = {
  expectedGeneration: number;
};

export type ResolveWorkflowExtractionContextResponse = {
  extraction: WorkflowExtractionJob;
  snapshot: WorkflowImprovementSourceSnapshot;
  /** Authorized and bounded; callers must never persist this payload. */
  context: WorkflowImprovementTransientContext;
};

export type SubmitWorkflowExtractionDraftRequest = {
  expectedGeneration: number;
  idempotencyKey: string;
  executable: WorkflowExecutableDocument;
  layout?: WorkflowLayout;
  rationale: string;
  evaluationCases: readonly WorkflowExtractionEvaluationCaseInput[];
};

export type SubmitWorkflowExtractionDraftResponse = {
  extraction: WorkflowExtractionJob;
  workflow: WorkflowRecord;
  draft: WorkflowDraft;
  provenance: WorkflowExtractionProvenance;
  evaluationCases: readonly WorkflowEvaluationCase[];
  replayed: boolean;
};
