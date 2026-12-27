import type {
  MutateWorkflowDraftResult,
  WorkflowActor,
  WorkflowDraftMutation,
} from "./workflow-authoring";
import { canonicalWorkflowJson } from "./workflow-domain";
import type { RuntimeAdapter } from "./runtime";
import type { SessionRuntimeMode } from "./sessions";

export type WorkflowImprovementSourceReference =
  | { kind: "session"; sessionId: string; revision: string; digest: string }
  | {
      kind: "workflow_run";
      runId: string;
      workflowId: string;
      version: number;
      executableDigest: string;
      digest: string;
    }
  | { kind: "artifact"; artifactId: string; runId: string; digest: string }
  | { kind: "event"; eventId: string; sessionId: string; digest: string };

/** Sanitized, immutable extraction input. Never stores credentials or raw transcript dumps. */
export type WorkflowImprovementSourceSnapshot = {
  id: string;
  digest: string;
  sources: readonly WorkflowImprovementSourceReference[];
  facts: readonly { key: string; value: string }[];
  summary: string;
  createdBy: WorkflowActor;
  createdAt: string;
  provenanceState: WorkflowImprovementProvenanceState;
};

export type WorkflowImprovementProvenanceState =
  | "resolved"
  | "computed"
  | "validated"
  | "grounded"
  | "unverified_legacy";

export type WorkflowImprovementSourceSelection =
  | { kind: "session"; sessionId: string }
  | { kind: "workflow_run"; runId: string };

export type ResolveWorkflowImprovementSourcesRequest = {
  selections: readonly WorkflowImprovementSourceSelection[];
};

export type ResolveWorkflowImprovementSourcesResponse = {
  /** Portable evidence contains only allowlisted structural metadata and exact content digests. */
  snapshot: WorkflowImprovementSourceSnapshot;
  /** Authorized, bounded source material. Ephemeral: callers must not persist it into proposals. */
  context: WorkflowImprovementTransientContext;
};

export type WorkflowImprovementTransientSource = {
  selection: WorkflowImprovementSourceSelection;
  contentDigest: string;
  content: Record<string, unknown>;
  redactions: readonly string[];
  truncated: boolean;
};

export type WorkflowImprovementTransientContext = {
  ephemeral: true;
  sources: readonly WorkflowImprovementTransientSource[];
  limitations: readonly string[];
};

export type WorkflowStructuralDiff = {
  addedStepIds: readonly string[];
  removedStepIds: readonly string[];
  changedStepIds: readonly string[];
  addedBindingIds: readonly string[];
  removedBindingIds: readonly string[];
  changedBindingIds: readonly string[];
  addedLayoutStepIds: readonly string[];
  removedLayoutStepIds: readonly string[];
  changedLayoutStepIds: readonly string[];
  addedLayoutGroupIds: readonly string[];
  removedLayoutGroupIds: readonly string[];
  changedLayoutGroupIds: readonly string[];
  policiesChanged: boolean;
};

export type WorkflowImprovementProposal = {
  id: string;
  workflowId: string;
  baseDraftRevision: number;
  baseLayoutRevision: number;
  baseVersion?: number;
  baseExecutableDigest?: string;
  /** Store-computed digest of the exact pre-mutation draft executable. */
  baseDraftExecutableDigest?: string;
  /** Missing only on provisional records created before provenance hardening. */
  proposedExecutableDigest?: string;
  sourceSnapshotIds: readonly string[];
  mutations: readonly WorkflowDraftMutation[];
  structuralDiff: WorkflowStructuralDiff;
  rationale: string;
  createdBy: WorkflowActor;
  createdAt: string;
  provenanceState: WorkflowImprovementProvenanceState;
};

export type WorkflowProposalApplicability =
  | { applicable: true }
  | { applicable: false; reason: "draft_changed" | "layout_changed" | "version_changed" };

export function workflowProposalApplicability(
  proposal: WorkflowImprovementProposal,
  current: {
    draftRevision: number;
    layoutRevision: number;
    version?: number;
    executableDigest?: string;
  },
): WorkflowProposalApplicability {
  if (proposal.baseDraftRevision !== current.draftRevision)
    return { applicable: false, reason: "draft_changed" };
  if (proposal.baseLayoutRevision !== current.layoutRevision)
    return { applicable: false, reason: "layout_changed" };
  if (proposal.baseVersion !== current.version)
    return { applicable: false, reason: "version_changed" };
  if (
    proposal.baseExecutableDigest !== undefined &&
    proposal.baseExecutableDigest !== current.executableDigest
  )
    return { applicable: false, reason: "version_changed" };
  return { applicable: true };
}

export type WorkflowEvaluationCase = {
  id: string;
  workflowId: string;
  revision: number;
  title: string;
  inputs: Record<string, unknown>;
  expected: Record<string, unknown>;
  sourceSnapshotIds: readonly string[];
  createdBy: WorkflowActor;
  createdAt: string;
  provenanceState: WorkflowImprovementProvenanceState;
};

export const WORKFLOW_OUTPUT_ASSERTION_EVALUATOR = {
  id: "workflow-output-assertions",
  version: 1,
} as const;

export type WorkflowEvaluationAssertion =
  | {
      id: string;
      operator: "equals";
      target:
        | { kind: "run_output"; path: readonly string[] }
        | { kind: "step_output"; stepId: string; path: readonly string[] }
        | { kind: "step_status"; stepId: string };
      expected: unknown;
    }
  | {
      id: string;
      operator: "exists";
      target:
        | { kind: "run_output"; path: readonly string[] }
        | { kind: "step_output"; stepId: string; path: readonly string[] };
    }
  | {
      id: string;
      operator: "count_at_least";
      target: {
        kind: "artifacts";
        stepId?: string;
        artifactKind?: string;
        mediaType?: string;
      };
      expected: number;
    };

export type WorkflowEvaluationExpectation = {
  evaluator: typeof WORKFLOW_OUTPUT_ASSERTION_EVALUATOR;
  assertions: readonly WorkflowEvaluationAssertion[];
};

export type WorkflowEvaluationObservation = {
  runId: string;
  executableDigest: string;
  outputs: Record<string, unknown>;
  steps: readonly {
    stepId: string;
    status: string;
    outputs: Record<string, unknown>;
  }[];
  artifacts: readonly {
    id: string;
    stepId: string;
    kind: string;
    mediaType?: string;
    digest: string;
  }[];
};

export type WorkflowCanonicalEvaluatorResult = {
  evaluator: typeof WORKFLOW_OUTPUT_ASSERTION_EVALUATOR;
  proposalId: string;
  caseId: string;
  caseRevision: number;
  executableDigest: string;
  runId: string;
  observationDigest: string;
  accepted: boolean;
  assertions: readonly { id: string; passed: boolean; reason?: string }[];
};

function valueAtPath(root: unknown, path: readonly string[]) {
  if (root === undefined) return { exists: false as const, value: undefined };
  let value: unknown = root;
  for (const segment of path) {
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      !Object.prototype.hasOwnProperty.call(value, segment)
    ) {
      return { exists: false as const, value: undefined };
    }
    value = (value as Record<string, unknown>)[segment];
  }
  return { exists: true as const, value };
}

/** Closed deterministic evaluator: no expressions, functions, coercion, or arbitrary code. */
export function evaluateWorkflowOutputAssertions(input: {
  expectation: WorkflowEvaluationExpectation;
  observation: WorkflowEvaluationObservation;
  observationDigest: string;
  proposalId: string;
  caseId: string;
  caseRevision: number;
}): WorkflowCanonicalEvaluatorResult {
  const results = input.expectation.assertions.map((assertion) => {
    if (assertion.operator === "count_at_least") {
      const count = input.observation.artifacts.filter(
        (artifact) =>
          (assertion.target.stepId === undefined || artifact.stepId === assertion.target.stepId) &&
          (assertion.target.artifactKind === undefined ||
            artifact.kind === assertion.target.artifactKind) &&
          (assertion.target.mediaType === undefined ||
            artifact.mediaType === assertion.target.mediaType),
      ).length;
      const passed = count >= assertion.expected;
      return {
        id: assertion.id,
        passed,
        ...(passed ? {} : { reason: `artifact_count_${count}_below_${assertion.expected}` }),
      };
    }
    if (assertion.operator === "exists") {
      const target = assertion.target;
      const root =
        target.kind === "run_output"
          ? input.observation.outputs
          : input.observation.steps.find((item) => item.stepId === target.stepId)?.outputs;
      const observed = valueAtPath(root, target.path);
      return {
        id: assertion.id,
        passed: observed.exists,
        ...(observed.exists ? {} : { reason: "value_missing" }),
      };
    }
    const target = assertion.target;
    if (target.kind === "step_status") {
      const step = input.observation.steps.find((item) => item.stepId === target.stepId);
      const passed = Boolean(
        step && canonicalWorkflowJson(step.status) === canonicalWorkflowJson(assertion.expected),
      );
      return { id: assertion.id, passed, ...(passed ? {} : { reason: "step_status_mismatch" }) };
    }
    const root =
      target.kind === "run_output"
        ? input.observation.outputs
        : input.observation.steps.find((item) => item.stepId === target.stepId)?.outputs;
    const observed = valueAtPath(root, target.path);
    const passed =
      observed.exists &&
      canonicalWorkflowJson(observed.value) === canonicalWorkflowJson(assertion.expected);
    return { id: assertion.id, passed, ...(passed ? {} : { reason: "value_mismatch" }) };
  });
  return {
    evaluator: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
    proposalId: input.proposalId,
    caseId: input.caseId,
    caseRevision: input.caseRevision,
    executableDigest: input.observation.executableDigest,
    runId: input.observation.runId,
    observationDigest: input.observationDigest,
    accepted: results.length > 0 && results.every((result) => result.passed),
    assertions: results,
  };
}

export type SubmitWorkflowImprovementProposalRequest = {
  baseDraftRevision: number;
  baseLayoutRevision: number;
  baseVersion?: number;
  baseExecutableDigest?: string;
  sourceSnapshotIds: readonly string[];
  mutations: readonly WorkflowDraftMutation[];
  rationale: string;
  evaluationCases: readonly Omit<
    WorkflowEvaluationCase,
    "workflowId" | "createdBy" | "createdAt" | "provenanceState"
  >[];
};

export type SubmitWorkflowImprovementProposalResponse = {
  proposal: WorkflowImprovementProposal;
  evaluationCases: readonly WorkflowEvaluationCase[];
};

export type WorkflowImprovementProposalsResponse = {
  proposals: readonly WorkflowImprovementProposal[];
  sourceSnapshots: readonly WorkflowImprovementSourceSnapshot[];
  evaluationCases: readonly WorkflowEvaluationCase[];
};

export type WorkflowImprovementProposalResponse = {
  proposal: WorkflowImprovementProposal;
  applicability: WorkflowProposalApplicability;
  sourceSnapshots: readonly WorkflowImprovementSourceSnapshot[];
  evaluationCases: readonly WorkflowEvaluationCase[];
};

export type ApplyWorkflowImprovementProposalRequest = {
  expectedRevision: number;
  expectedLayoutRevision: number;
  clientMutationId: string;
};

export type ApplyWorkflowImprovementProposalResponse = {
  proposalId: string;
  mutation: MutateWorkflowDraftResult;
};

export type WorkflowEvaluationMode = "recorded_replay" | "isolated" | "real_provider";
export type WorkflowEvaluationMetrics = {
  durationMs?: number;
  costUsd?: number;
  interventionCount?: number;
};

/** Append-only evidence; absent metrics remain absent rather than becoming zero. */
export type WorkflowEvaluationAttempt = {
  id: string;
  /** Host-local orchestration link. Missing legacy/imported links cannot certify new acceptance. */
  evaluationJobId?: string;
  proposalId: string;
  executableDigest: string;
  caseId: string;
  caseRevision: number;
  mode: WorkflowEvaluationMode;
  attemptIdentity: string;
  providerInstanceId?: string;
  harness?: string;
  status: "completed" | "failed" | "inconclusive";
  outcome: Record<string, unknown>;
  metrics: WorkflowEvaluationMetrics;
  artifactIds: readonly string[];
  missingEvidence: readonly string[];
  evaluatorId?: string;
  evaluatorVersion?: number;
  observationDigest?: string;
  evaluatorResultDigest?: string;
  observedAt: string;
  provenanceState: WorkflowImprovementProvenanceState;
};

export type WorkflowEvaluationExecutionSelection = {
  contextId: string;
  providerInstanceId: string;
  runtimeMode: SessionRuntimeMode;
  runtimeAdapter?: RuntimeAdapter;
  contextRevisionId?: string;
};

export type WorkflowEvaluationContextRevisionQuery = {
  hostId: string;
  contextId: string;
};

export type WorkflowEvaluationContextRevisionUnavailableReason =
  | "host_unavailable"
  | "context_unavailable"
  | "context_not_repository"
  | "context_dirty"
  | "revision_unavailable";

export type WorkflowEvaluationContextRevisionResponse =
  | {
      hostId: string;
      contextId: string;
      eligible: true;
      contextRevisionId: string;
    }
  | {
      hostId: string;
      contextId: string;
      eligible: false;
      reason: WorkflowEvaluationContextRevisionUnavailableReason;
      contextRevisionId?: never;
    };

type StartWorkflowEvaluationBase = {
  caseId: string;
  caseRevision: number;
  idempotencyKey: string;
};

export type StartWorkflowEvaluationRequest = StartWorkflowEvaluationBase &
  (
    | { mode: "recorded_replay"; sourceRunId: string }
    | {
        mode: "isolated" | "real_provider";
        execution: WorkflowEvaluationExecutionSelection;
      }
  );

export type WorkflowEvaluationJobState =
  | "created"
  | "running"
  | "waiting_human"
  | "completed"
  | "failed"
  | "inconclusive";

export type WorkflowEvaluationJob = {
  id: string;
  proposalId: string;
  executableDigest: string;
  caseId: string;
  caseRevision: number;
  mode: WorkflowEvaluationMode;
  state: WorkflowEvaluationJobState;
  evaluator: typeof WORKFLOW_OUTPUT_ASSERTION_EVALUATOR;
  sourceRunId?: string;
  runId?: string;
  execution?: WorkflowEvaluationExecutionSelection;
  isolationContextId?: string;
  inputsDigest: string;
  observationDigest?: string;
  evaluatorResult?: WorkflowCanonicalEvaluatorResult;
  evaluatorResultDigest?: string;
  evaluationAttemptId?: string;
  limitations: readonly string[];
  createdBy: WorkflowActor;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  comparisonId?: string;
  comparisonSubject?: WorkflowEvaluationComparisonSubject;
};

export type StartWorkflowEvaluationResponse = { job: WorkflowEvaluationJob };
export type WorkflowEvaluationJobResponse = { job: WorkflowEvaluationJob };

export type WorkflowEvaluationComparisonSubject = "baseline" | "candidate";
export type WorkflowEvaluationComparisonState = WorkflowEvaluationJobState;

export type WorkflowEvaluationEnvironmentSeal = {
  baselinePreparedSnapshotDigest: string;
  candidatePreparedSnapshotDigest: string;
  commonEnvironmentDigest: string;
  declaredDifferences: readonly string[];
};

export type WorkflowEvaluationComparison = {
  id: string;
  workflowId: string;
  proposalId: string;
  baselineExecutableDigest: string;
  candidateExecutableDigest: string;
  caseId: string;
  caseRevision: number;
  inputsDigest: string;
  evaluator: typeof WORKFLOW_OUTPUT_ASSERTION_EVALUATOR;
  mode: WorkflowEvaluationMode;
  execution?: WorkflowEvaluationExecutionSelection;
  baselineSourceRunId?: string;
  candidateSourceRunId?: string;
  baselineJobId: string;
  candidateJobId: string;
  state: WorkflowEvaluationComparisonState;
  limitations: readonly string[];
  createdBy: WorkflowActor;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  provenanceState: "computed" | "restored";
  environmentSeal?: WorkflowEvaluationEnvironmentSeal;
};

type StartWorkflowEvaluationComparisonBase = {
  caseId: string;
  caseRevision: number;
  idempotencyKey: string;
};

export type StartWorkflowEvaluationComparisonRequest = StartWorkflowEvaluationComparisonBase &
  (
    | {
        mode: "recorded_replay";
        baselineSourceRunId: string;
        candidateSourceRunId: string;
      }
    | {
        mode: "isolated" | "real_provider";
        execution: WorkflowEvaluationExecutionSelection;
      }
  );

export type WorkflowEvaluationComparisonSourceReference = {
  snapshotId: string;
  digest: string;
  summary: string;
  sources: readonly WorkflowImprovementSourceReference[];
};

export type WorkflowEvaluationResolvedStepSummary = {
  stepId: string;
  kind: "agent" | "action";
  hostId: string;
  contextId: string;
  contextRevisionId?: string;
  runtimeAdapter?: RuntimeAdapter;
  runtimeMode?: SessionRuntimeMode;
  providerInstanceId?: string;
  providerTransport?: string;
  providerConfigDigest?: string;
  profileId?: string;
  profileVersion?: number;
  profileDigest?: string;
  model?: string;
  capabilityReferences: readonly string[];
  skillReferences?: readonly string[];
  mcpReferences?: readonly string[];
};

export type WorkflowEvaluationComparisonSubjectDetail = {
  resolvedConfig?: { steps: readonly WorkflowEvaluationResolvedStepSummary[] };
  sourceReferences: readonly WorkflowEvaluationComparisonSourceReference[];
};

export type WorkflowEvaluationSemanticDiffEntry = {
  subject: "workflow" | "step" | "binding" | "policy";
  id: string;
  field: string;
  before?: unknown;
  after?: unknown;
};

export type WorkflowEvaluationSemanticDiff = {
  truncated: boolean;
  entries: readonly WorkflowEvaluationSemanticDiffEntry[];
  source: {
    baselineExecutableDigest: string;
    candidateExecutableDigest: string;
  };
};

export type StartWorkflowEvaluationComparisonResponse = {
  comparison: WorkflowEvaluationComparison;
  baselineJob: WorkflowEvaluationJob;
  candidateJob: WorkflowEvaluationJob;
  baselineAttempt?: WorkflowEvaluationAttempt;
  candidateAttempt?: WorkflowEvaluationAttempt;
  subjects: {
    baseline: WorkflowEvaluationComparisonSubjectDetail;
    candidate: WorkflowEvaluationComparisonSubjectDetail;
  };
  semanticDiff: WorkflowEvaluationSemanticDiff;
};

export type WorkflowEvaluationComparisonResponse = StartWorkflowEvaluationComparisonResponse;
export type WorkflowEvaluationComparisonsResponse = {
  comparisons: readonly WorkflowEvaluationComparison[];
};

export type WorkflowEvaluationApplicability =
  | { applicable: true }
  | { applicable: false; reason: "executable_changed" | "case_changed" };

/** Evaluation evidence only applies to the exact executable bytes and case revision it ran. */
export function workflowEvaluationApplicability(
  attempt: Pick<WorkflowEvaluationAttempt, "executableDigest" | "caseRevision">,
  current: { executableDigest: string; caseRevision: number },
): WorkflowEvaluationApplicability {
  if (attempt.executableDigest !== current.executableDigest) {
    return { applicable: false, reason: "executable_changed" };
  }
  if (attempt.caseRevision !== current.caseRevision) {
    return { applicable: false, reason: "case_changed" };
  }
  return { applicable: true };
}
