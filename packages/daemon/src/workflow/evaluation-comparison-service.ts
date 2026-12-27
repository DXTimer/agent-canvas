import { createHash } from "node:crypto";
import {
  WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type FilesystemContextRecord,
  type StartWorkflowEvaluationComparisonRequest,
  type StartWorkflowEvaluationComparisonResponse,
  type WorkflowActor,
  type WorkflowEvaluationComparison,
  type WorkflowEvaluationComparisonState,
  type WorkflowEvaluationComparisonSubject,
  type WorkflowEvaluationExecutionSelection,
  type WorkflowEvaluationJob,
  type WorkflowEvaluationResolvedStepSummary,
  type WorkflowEvaluationSemanticDiff,
  type WorkflowEvaluationSemanticDiffEntry,
  type WorkflowExecutableDocument,
  type WorkflowExecutionVersionSnapshot,
  type WorkflowImprovementSourceSelection,
} from "@agent-canvas/shared";
import { workflowEvaluationExpectationSchema } from "@agent-canvas/shared/schemas/workflow-improvement";
import {
  assertManagedWorkflowEvaluationIsolation,
  WorkflowEvaluationServiceError,
  type WorkflowEvaluationService,
} from "./evaluation-service";
import type { WorkflowExecutionStore } from "./execution-store";
import type { WorkflowImprovementDatabase, WorkflowImprovementStore } from "./improvement-store";
import type { WorkflowPreparedSnapshot } from "./scheduler";

export class WorkflowEvaluationComparisonServiceError extends Error {
  constructor(
    readonly code:
      | "proposal_unknown"
      | "proposal_unverifiable"
      | "case_unknown"
      | "case_invalid"
      | "mode_unavailable"
      | "comparison_unknown"
      | "comparison_conflict",
    message: string,
  ) {
    super(message);
    this.name = "WorkflowEvaluationComparisonServiceError";
  }
}

function digest(value: unknown) {
  return `sha256:${createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex")}`;
}

function parseJson<T>(value: unknown): T {
  return JSON.parse(String(value)) as T;
}

function optionalText(value: unknown) {
  return typeof value === "string" && value.length ? value : undefined;
}

export function preparedEnvironmentSeal(
  execution: WorkflowEvaluationExecutionSelection,
  subjects: readonly {
    version: WorkflowExecutionVersionSnapshot;
    prepared: WorkflowPreparedSnapshot;
  }[],
) {
  if (!execution.contextRevisionId?.trim()) {
    throw new WorkflowEvaluationComparisonServiceError(
      "mode_unavailable",
      "Paired execution requires an exact filesystem context revision.",
    );
  }
  const contexts: string[] = [];
  const providers: string[] = [];
  const sharedResolutions = new Map<string, string>();
  const declaredDifferences = new Set<string>();
  const remember = (kind: string, authored: unknown, resolved: unknown) => {
    const key = `${kind}:${canonicalWorkflowJson(authored)}`;
    const value = canonicalWorkflowJson(resolved);
    const existing = sharedResolutions.get(key);
    if (existing !== undefined && existing !== value) {
      throw new WorkflowEvaluationComparisonServiceError(
        "mode_unavailable",
        `The same authored ${kind} resolved to different immutable bytes across comparison subjects.`,
      );
    }
    sharedResolutions.set(key, value);
  };

  for (const { version, prepared } of subjects) {
    for (const step of version.executable.steps) {
      if (step.kind === "agent") {
        const resolved = prepared.resolvedExecutions[step.id];
        if (!resolved) {
          throw new WorkflowEvaluationComparisonServiceError(
            "mode_unavailable",
            `Agent step ${step.id} is missing its prepared execution snapshot.`,
          );
        }
        if (
          resolved.contextId !== execution.contextId ||
          resolved.contextRevisionId !== execution.contextRevisionId
        ) {
          throw new WorkflowEvaluationComparisonServiceError(
            "mode_unavailable",
            `Agent step ${step.id} did not resolve the selected exact context revision.`,
          );
        }
        contexts.push(
          canonicalWorkflowJson({
            hostId: resolved.hostId,
            contextId: resolved.contextId,
            contextRevisionId: resolved.contextRevisionId,
          }),
        );
        providers.push(
          canonicalWorkflowJson({
            providerInstanceId: resolved.providerInstanceId,
            providerTransport: resolved.providerTransport,
            providerConfigDigest: resolved.providerConfigDigest,
            runtimeAdapter: resolved.runtimeAdapter,
            runtimeMode: resolved.runtimeMode,
          }),
        );
        remember("profile", step.execution.profile ?? { id: step.execution.profileId }, {
          profileId: resolved.profileId,
          profile: resolved.profile,
          profileDigest: resolved.profileDigest,
          model: resolved.model,
        });
        for (const reference of step.execution.capabilityReferences) {
          remember(
            "capability",
            reference,
            resolved.capabilities?.find(
              (item) =>
                item.capabilityId === reference.capabilityId && item.version === reference.version,
            ),
          );
        }
        for (const [kind, references] of [
          ["skill", step.execution.skillReferences],
          ["mcp", step.execution.mcpReferences],
        ] as const) {
          for (const reference of references) {
            remember(
              kind,
              reference,
              resolved.assets?.find(
                (item) =>
                  item.kind === kind &&
                  item.id === reference.id &&
                  item.version === reference.version,
              ),
            );
          }
        }
        remember("authority", step.execution.authority, resolved.authority);
        remember("limits", step.execution.limits, resolved.limits);
      } else if (step.kind === "action") {
        const resolved = prepared.resolvedActions[step.id];
        if (!resolved) {
          throw new WorkflowEvaluationComparisonServiceError(
            "mode_unavailable",
            `Action step ${step.id} is missing its prepared action snapshot.`,
          );
        }
        if (
          resolved.context.contextId !== execution.contextId ||
          resolved.context.contextRevisionId !== execution.contextRevisionId
        ) {
          throw new WorkflowEvaluationComparisonServiceError(
            "mode_unavailable",
            `Action step ${step.id} did not resolve the selected exact context revision.`,
          );
        }
        contexts.push(canonicalWorkflowJson(resolved.context));
        remember("action capability", step.capability, resolved.capability);
        remember("action profile", step.profile, resolved.profile);
      }
    }
  }
  if (new Set(contexts).size !== 1) {
    throw new WorkflowEvaluationComparisonServiceError(
      "mode_unavailable",
      "Comparison subjects did not resolve one common host and exact context revision.",
    );
  }
  if (providers.length && new Set(providers).size !== 1) {
    throw new WorkflowEvaluationComparisonServiceError(
      "mode_unavailable",
      "Comparison subjects did not resolve one common provider configuration and runtime.",
    );
  }

  const [baseline, candidate] = subjects;
  const baselineSteps = new Map(baseline!.version.executable.steps.map((step) => [step.id, step]));
  const candidateSteps = new Map(
    candidate!.version.executable.steps.map((step) => [step.id, step]),
  );
  for (const stepId of new Set([...baselineSteps.keys(), ...candidateSteps.keys()])) {
    const left = baselineSteps.get(stepId);
    const right = candidateSteps.get(stepId);
    if (!left || !right || left.kind !== right.kind) {
      declaredDifferences.add("execution_strategy");
      continue;
    }
    if (left.kind === "agent" && right.kind === "agent") {
      if (
        canonicalWorkflowJson(left.execution.profile ?? { id: left.execution.profileId }) !==
        canonicalWorkflowJson(right.execution.profile ?? { id: right.execution.profileId })
      )
        declaredDifferences.add("profile_model");
      if (
        canonicalWorkflowJson(left.execution.capabilityReferences) !==
        canonicalWorkflowJson(right.execution.capabilityReferences)
      )
        declaredDifferences.add("capabilities");
      if (
        canonicalWorkflowJson(left.execution.skillReferences) !==
        canonicalWorkflowJson(right.execution.skillReferences)
      )
        declaredDifferences.add("skills");
      if (
        canonicalWorkflowJson(left.execution.mcpReferences) !==
        canonicalWorkflowJson(right.execution.mcpReferences)
      )
        declaredDifferences.add("mcps");
      if (
        canonicalWorkflowJson(left.execution.authority) !==
        canonicalWorkflowJson(right.execution.authority)
      )
        declaredDifferences.add("authority");
      if (
        canonicalWorkflowJson(left.execution.limits) !==
        canonicalWorkflowJson(right.execution.limits)
      )
        declaredDifferences.add("limits");
    }
    if (left.kind === "action" && right.kind === "action") {
      if (canonicalWorkflowJson(left.capability) !== canonicalWorkflowJson(right.capability)) {
        declaredDifferences.add("action_capability");
      }
      if (canonicalWorkflowJson(left.profile) !== canonicalWorkflowJson(right.profile)) {
        declaredDifferences.add("action_profile");
      }
    }
  }
  const commonEnvironmentDigest = digest({
    context: contexts[0],
    provider: providers[0],
    sharedResolutions: [...sharedResolutions.entries()].sort(([a], [b]) => a.localeCompare(b)),
  });
  return { commonEnvironmentDigest, declaredDifferences: [...declaredDifferences].sort() };
}

function comparisonFromRow(row: Record<string, unknown>): WorkflowEvaluationComparison {
  const sealValues = [
    row.baseline_prepared_snapshot_json,
    row.baseline_prepared_snapshot_digest,
    row.candidate_prepared_snapshot_json,
    row.candidate_prepared_snapshot_digest,
    row.common_environment_digest,
    row.declared_differences_json,
  ];
  const sealCount = sealValues.filter(
    (value) => typeof value === "string" && value.length > 0,
  ).length;
  if (
    (sealCount > 0 && sealCount !== sealValues.length) ||
    (row.mode !== "recorded_replay" &&
      !TERMINAL_STATES.includes(row.state as WorkflowEvaluationComparisonState) &&
      sealCount !== sealValues.length)
  ) {
    throw new WorkflowEvaluationComparisonServiceError(
      "comparison_conflict",
      "Paired evaluation comparison has an incomplete immutable environment seal.",
    );
  }
  return {
    id: String(row.id),
    workflowId: String(row.workflow_id),
    proposalId: String(row.proposal_id),
    baselineExecutableDigest: String(row.baseline_executable_digest),
    candidateExecutableDigest: String(row.candidate_executable_digest),
    caseId: String(row.case_id),
    caseRevision: Number(row.case_revision),
    inputsDigest: String(row.inputs_digest),
    evaluator: {
      id: String(row.evaluator_id) as typeof WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.id,
      version: Number(row.evaluator_version) as typeof WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.version,
    },
    mode: row.mode as WorkflowEvaluationComparison["mode"],
    ...(row.execution_selection_json ? { execution: parseJson(row.execution_selection_json) } : {}),
    ...(optionalText(row.baseline_source_run_id)
      ? { baselineSourceRunId: String(row.baseline_source_run_id) }
      : {}),
    ...(optionalText(row.candidate_source_run_id)
      ? { candidateSourceRunId: String(row.candidate_source_run_id) }
      : {}),
    baselineJobId: String(row.baseline_job_id),
    candidateJobId: String(row.candidate_job_id),
    state: row.state as WorkflowEvaluationComparisonState,
    limitations: parseJson(row.limitations_json),
    createdBy: parseJson(row.created_by_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(optionalText(row.completed_at) ? { completedAt: String(row.completed_at) } : {}),
    provenanceState: String(
      row.provenance_state,
    ) as WorkflowEvaluationComparison["provenanceState"],
    ...(optionalText(row.baseline_prepared_snapshot_digest) &&
    optionalText(row.candidate_prepared_snapshot_digest) &&
    optionalText(row.common_environment_digest) &&
    row.declared_differences_json
      ? {
          environmentSeal: {
            baselinePreparedSnapshotDigest: String(row.baseline_prepared_snapshot_digest),
            candidatePreparedSnapshotDigest: String(row.candidate_prepared_snapshot_digest),
            commonEnvironmentDigest: String(row.common_environment_digest),
            declaredDifferences: parseJson(row.declared_differences_json),
          },
        }
      : {}),
  };
}

const TERMINAL_STATES: readonly WorkflowEvaluationComparisonState[] = [
  "completed",
  "failed",
  "inconclusive",
];

function pairedState(
  baseline: WorkflowEvaluationJob,
  candidate: WorkflowEvaluationJob,
): WorkflowEvaluationComparisonState {
  const states = [baseline.state, candidate.state];
  if (states.includes("failed")) return "failed";
  if (states.includes("inconclusive")) return "inconclusive";
  if (states.every((state) => state === "completed")) return "completed";
  if (states.includes("waiting_human")) return "waiting_human";
  if (states.includes("running")) return "running";
  return "created";
}

const MAX_SEMANTIC_DIFF_ENTRIES = 200;

export function workflowEvaluationSemanticDiff(
  baseline: WorkflowExecutableDocument,
  candidate: WorkflowExecutableDocument,
  source: WorkflowEvaluationSemanticDiff["source"],
): WorkflowEvaluationSemanticDiff {
  const entries: WorkflowEvaluationSemanticDiffEntry[] = [];
  let truncated = false;
  const add = (
    subject: WorkflowEvaluationSemanticDiffEntry["subject"],
    id: string,
    field: string,
    before: unknown,
    after: unknown,
  ) => {
    if (canonicalWorkflowJson(before) === canonicalWorkflowJson(after)) return;
    if (entries.length >= MAX_SEMANTIC_DIFF_ENTRIES) {
      truncated = true;
      return;
    }
    entries.push({
      subject,
      id,
      field,
      ...(before === undefined ? {} : { before }),
      ...(after === undefined ? {} : { after }),
    });
  };
  for (const field of [
    "documentSchemaVersion",
    "title",
    "description",
    "triggers",
    "inputs",
    "outputs",
  ] as const) {
    add("workflow", "workflow", field, baseline[field], candidate[field]);
  }
  const baselineSteps = new Map(baseline.steps.map((step) => [step.id, step]));
  const candidateSteps = new Map(candidate.steps.map((step) => [step.id, step]));
  for (const id of [...new Set([...baselineSteps.keys(), ...candidateSteps.keys()])].sort()) {
    const before = baselineSteps.get(id);
    const after = candidateSteps.get(id);
    if (!before || !after) {
      add("step", id, "definition", before, after);
      continue;
    }
    const beforeFields = before as unknown as Record<string, unknown>;
    const afterFields = after as unknown as Record<string, unknown>;
    for (const field of [
      ...new Set([...Object.keys(beforeFields), ...Object.keys(afterFields)]),
    ].sort()) {
      if (field !== "id") add("step", id, field, beforeFields[field], afterFields[field]);
    }
  }
  const baselineBindings = new Map(baseline.dataBindings.map((binding) => [binding.id, binding]));
  const candidateBindings = new Map(candidate.dataBindings.map((binding) => [binding.id, binding]));
  for (const id of [...new Set([...baselineBindings.keys(), ...candidateBindings.keys()])].sort()) {
    add("binding", id, "definition", baselineBindings.get(id), candidateBindings.get(id));
  }
  add("policy", "workflow", "policies", baseline.policies, candidate.policies);
  return { truncated, entries, source };
}

function resolvedConfig(prepared: WorkflowPreparedSnapshot) {
  const steps: WorkflowEvaluationResolvedStepSummary[] = [
    ...Object.entries(prepared.resolvedExecutions).map(([stepId, resolved]) => ({
      stepId,
      kind: "agent" as const,
      hostId: resolved.hostId,
      contextId: resolved.contextId,
      ...(resolved.contextRevisionId ? { contextRevisionId: resolved.contextRevisionId } : {}),
      runtimeAdapter: resolved.runtimeAdapter,
      runtimeMode: resolved.runtimeMode,
      providerInstanceId: resolved.providerInstanceId,
      providerTransport: resolved.providerTransport,
      providerConfigDigest: resolved.providerConfigDigest,
      profileId: resolved.profileId,
      ...(resolved.profile ? { profileVersion: resolved.profile.version } : {}),
      ...(resolved.profileDigest ? { profileDigest: resolved.profileDigest } : {}),
      ...(resolved.model ? { model: resolved.model } : {}),
      capabilityReferences: resolved.capabilityReferences.map(
        (reference) => `${reference.capabilityId}@${reference.version}`,
      ),
      skillReferences: resolved.skillReferences.map(
        (reference) => `${reference.id}@${reference.version ?? "unversioned"}`,
      ),
      mcpReferences: resolved.mcpReferences.map(
        (reference) => `${reference.id}@${reference.version ?? "unversioned"}`,
      ),
    })),
    ...Object.entries(prepared.resolvedActions).map(([stepId, resolved]) => ({
      stepId,
      kind: "action" as const,
      hostId: resolved.context.hostId,
      contextId: resolved.context.contextId,
      ...(resolved.context.contextRevisionId
        ? { contextRevisionId: resolved.context.contextRevisionId }
        : {}),
      ...(resolved.profile
        ? {
            profileId: resolved.profile.reference.id,
            profileVersion: resolved.profile.reference.version,
            profileDigest: resolved.profile.digest,
          }
        : {}),
      capabilityReferences: [`${resolved.capability.capabilityId}@${resolved.capability.version}`],
    })),
  ].sort((left, right) => left.stepId.localeCompare(right.stepId));
  return { steps };
}

export function createWorkflowEvaluationComparisonService({
  db,
  improvements,
  runs,
  evaluations,
  getContext,
  assertSourceAccess,
  now = () => new Date().toISOString(),
  newId,
}: {
  db: WorkflowImprovementDatabase;
  improvements: WorkflowImprovementStore;
  runs: WorkflowExecutionStore;
  evaluations: WorkflowEvaluationService;
  getContext: (contextId: string) => FilesystemContextRecord | undefined;
  assertSourceAccess: (input: {
    workflowId: string;
    actor: WorkflowActor;
    selection: WorkflowImprovementSourceSelection;
  }) => void;
  now?: () => string;
  newId: (prefix: string) => string;
}) {
  const getComparison = (id: string) => {
    const row = db.prepare("SELECT * FROM workflow_evaluation_comparisons WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? comparisonFromRow(row) : undefined;
  };

  const listComparisons = (proposalId: string) =>
    (
      db
        .prepare(
          `SELECT * FROM workflow_evaluation_comparisons
           WHERE proposal_id = ? ORDER BY created_at DESC, id DESC`,
        )
        .all(proposalId) as Record<string, unknown>[]
    ).map(comparisonFromRow);

  const result = (
    comparison: WorkflowEvaluationComparison,
  ): StartWorkflowEvaluationComparisonResponse => {
    const baselineJob = evaluations.getJob(comparison.baselineJobId);
    const candidateJob = evaluations.getJob(comparison.candidateJobId);
    if (!baselineJob || !candidateJob) {
      throw new WorkflowEvaluationComparisonServiceError(
        "comparison_conflict",
        `Comparison ${comparison.id} is missing one or both durable subject reservations.`,
      );
    }
    const proposal = improvements.getProposal(comparison.proposalId);
    const baselineExecutable = improvements.getProposalBaseExecutable(comparison.proposalId);
    const candidateExecutable = improvements.getProposalExecutable(comparison.proposalId);
    const evaluationCase = improvements.getEvaluationCase(
      comparison.caseId,
      comparison.caseRevision,
    );
    if (!proposal || !baselineExecutable || !candidateExecutable || !evaluationCase) {
      throw new WorkflowEvaluationComparisonServiceError(
        "comparison_conflict",
        `Comparison ${comparison.id} is missing its immutable proposal or case evidence.`,
      );
    }
    const sourceReferences = [
      ...new Set([...proposal.sourceSnapshotIds, ...evaluationCase.sourceSnapshotIds]),
    ]
      .map((snapshotId) => improvements.getSourceSnapshot(snapshotId))
      .filter((snapshot) => snapshot !== undefined)
      .map((snapshot) => ({
        snapshotId: snapshot.id,
        digest: snapshot.digest,
        summary: snapshot.summary,
        sources: snapshot.sources,
      }));
    const row = db
      .prepare(
        `SELECT baseline_prepared_snapshot_json, candidate_prepared_snapshot_json
         FROM workflow_evaluation_comparisons WHERE id = ?`,
      )
      .get(comparison.id) as Record<string, unknown> | undefined;
    const preparedDetail = (value: unknown) =>
      optionalText(value)
        ? { resolvedConfig: resolvedConfig(parseJson<WorkflowPreparedSnapshot>(value)) }
        : {};
    const baselineAttempt = baselineJob.evaluationAttemptId
      ? improvements.getEvaluationAttempt(baselineJob.evaluationAttemptId)
      : undefined;
    const candidateAttempt = candidateJob.evaluationAttemptId
      ? improvements.getEvaluationAttempt(candidateJob.evaluationAttemptId)
      : undefined;
    return {
      comparison,
      baselineJob,
      candidateJob,
      ...(baselineAttempt ? { baselineAttempt } : {}),
      ...(candidateAttempt ? { candidateAttempt } : {}),
      subjects: {
        baseline: {
          ...preparedDetail(row?.baseline_prepared_snapshot_json),
          sourceReferences,
        },
        candidate: {
          ...preparedDetail(row?.candidate_prepared_snapshot_json),
          sourceReferences,
        },
      },
      semanticDiff: workflowEvaluationSemanticDiff(baselineExecutable, candidateExecutable, {
        baselineExecutableDigest: comparison.baselineExecutableDigest,
        candidateExecutableDigest: comparison.candidateExecutableDigest,
      }),
    };
  };

  const assertReplay = ({
    workflowId,
    proposalSourceSnapshotIds,
    caseSourceSnapshotIds,
    actor,
    sourceRunId,
    executableDigest,
    inputs,
    subject,
  }: {
    workflowId: string;
    proposalSourceSnapshotIds: readonly string[];
    caseSourceSnapshotIds: readonly string[];
    actor: WorkflowActor;
    sourceRunId: string;
    executableDigest: string;
    inputs: Record<string, unknown>;
    subject: WorkflowEvaluationComparisonSubject;
  }) => {
    assertSourceAccess({
      workflowId,
      actor,
      selection: { kind: "workflow_run", runId: sourceRunId },
    });
    if (
      !improvements.sourceSnapshotsContainRun(
        [...proposalSourceSnapshotIds, ...caseSourceSnapshotIds],
        sourceRunId,
      )
    ) {
      throw new WorkflowEvaluationComparisonServiceError(
        "mode_unavailable",
        `Recorded ${subject} replay requires its exact run to be pinned in an authorized proposal or case source snapshot.`,
      );
    }
    const run = runs.getRun(sourceRunId);
    if (!run || !["succeeded", "failed", "cancelled"].includes(run.status)) {
      throw new WorkflowEvaluationComparisonServiceError(
        "mode_unavailable",
        `Recorded ${subject} replay requires an existing terminal generic workflow run.`,
      );
    }
    if (run.workflowId !== workflowId || run.workflowDigest !== executableDigest) {
      throw new WorkflowEvaluationComparisonServiceError(
        "mode_unavailable",
        `Recorded ${subject} replay does not match the exact ${subject} workflow and executable digest.`,
      );
    }
    if (canonicalWorkflowJson(run.inputs) !== canonicalWorkflowJson(inputs)) {
      throw new WorkflowEvaluationComparisonServiceError(
        "mode_unavailable",
        `Recorded ${subject} replay inputs do not match the evaluation case fixture inputs.`,
      );
    }
  };

  const insertJob = ({
    id,
    comparisonId,
    subject,
    proposalId,
    executable,
    executableDigest,
    subjectVersion,
    caseId,
    caseRevision,
    inputsDigest,
    mode,
    execution,
    sourceRunId,
    runId,
    actor,
    limitations,
    at,
  }: {
    id: string;
    comparisonId: string;
    subject: WorkflowEvaluationComparisonSubject;
    proposalId: string;
    executable: WorkflowExecutableDocument;
    executableDigest: string;
    subjectVersion: number;
    caseId: string;
    caseRevision: number;
    inputsDigest: string;
    mode: StartWorkflowEvaluationComparisonRequest["mode"];
    execution?: WorkflowEvaluationExecutionSelection;
    sourceRunId?: string;
    runId: string;
    actor: WorkflowActor;
    limitations: readonly string[];
    at: string;
  }) => {
    db.prepare(
      `INSERT INTO workflow_evaluation_jobs
       (id, idempotency_key, request_digest, proposal_id, executable_digest, case_id,
        case_revision, mode, state, evaluator_id, evaluator_version, source_run_id, run_id,
        execution_selection_json, isolation_context_id, candidate_executable_json,
        candidate_executable_digest, inputs_digest, limitations_json, created_by_json, created_at,
        updated_at, comparison_id, comparison_subject, subject_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'created', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      `paired:${id}`,
      digest({ comparisonId, subject, executableDigest, caseId, caseRevision, actor }),
      proposalId,
      executableDigest,
      caseId,
      caseRevision,
      mode,
      WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.id,
      WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.version,
      sourceRunId ?? null,
      runId,
      execution ? canonicalWorkflowJson(execution) : null,
      mode === "isolated" ? (execution?.contextId ?? null) : null,
      canonicalWorkflowJson(executable),
      executableDigest,
      inputsDigest,
      canonicalWorkflowJson(limitations),
      canonicalWorkflowJson(actor),
      at,
      at,
      comparisonId,
      subject,
      subjectVersion,
    );
  };

  const reserve = async (
    proposalId: string,
    request: StartWorkflowEvaluationComparisonRequest,
    actor: WorkflowActor,
  ) => {
    const requestDigest = digest({ proposalId, request, actor });
    const existing = db
      .prepare("SELECT * FROM workflow_evaluation_comparisons WHERE idempotency_key = ?")
      .get(request.idempotencyKey) as Record<string, unknown> | undefined;
    if (existing) {
      if (String(existing.request_digest) !== requestDigest) {
        throw new WorkflowEvaluationComparisonServiceError(
          "comparison_conflict",
          "Comparison idempotency key was already used for a different request.",
        );
      }
      return result(comparisonFromRow(existing));
    }
    const proposal = improvements.getProposal(proposalId);
    if (!proposal) {
      throw new WorkflowEvaluationComparisonServiceError(
        "proposal_unknown",
        `Unknown proposal: ${proposalId}`,
      );
    }
    const baseline = improvements.getProposalBaseExecutable(proposalId);
    const candidate = improvements.getProposalExecutable(proposalId);
    if (
      !baseline ||
      !candidate ||
      !proposal.baseDraftExecutableDigest ||
      !proposal.proposedExecutableDigest ||
      workflowExecutableDigest(baseline) !== proposal.baseDraftExecutableDigest ||
      workflowExecutableDigest(candidate) !== proposal.proposedExecutableDigest
    ) {
      throw new WorkflowEvaluationComparisonServiceError(
        "proposal_unverifiable",
        "Proposal lacks exact immutable baseline and candidate snapshots; paired comparison is unavailable.",
      );
    }
    const baseVersion = Math.max(1, proposal.baseVersion ?? 1);
    const baselineVersion: WorkflowExecutionVersionSnapshot = {
      workflowId: proposal.workflowId,
      version: baseVersion,
      digest: proposal.baseDraftExecutableDigest,
      sourceDraftRevision: proposal.baseDraftRevision,
      executableSnapshot: canonicalWorkflowJson(baseline),
      executable: baseline,
    };
    const candidateVersion: WorkflowExecutionVersionSnapshot = {
      workflowId: proposal.workflowId,
      version: baseVersion + 1,
      digest: proposal.proposedExecutableDigest,
      sourceDraftRevision: proposal.baseDraftRevision,
      executableSnapshot: canonicalWorkflowJson(candidate),
      executable: candidate,
    };
    const evaluationCase = improvements.getEvaluationCase(request.caseId, request.caseRevision);
    if (!evaluationCase || evaluationCase.workflowId !== proposal.workflowId) {
      throw new WorkflowEvaluationComparisonServiceError(
        "case_unknown",
        `Unknown proposal evaluation case: ${request.caseId}@${request.caseRevision}`,
      );
    }
    const expectation = workflowEvaluationExpectationSchema.safeParse(evaluationCase.expected);
    if (!expectation.success) {
      throw new WorkflowEvaluationComparisonServiceError(
        "case_invalid",
        "Evaluation case does not use the registered workflow-output-assertions@1 contract.",
      );
    }
    if (
      new Set(expectation.data.assertions.map((assertion) => assertion.id)).size !==
      expectation.data.assertions.length
    ) {
      throw new WorkflowEvaluationComparisonServiceError(
        "case_invalid",
        "Evaluation assertion identities must be unique.",
      );
    }
    const limitations = [
      "Baseline and candidate share one pinned case revision, fixture inputs, evaluator, mode, and execution selection.",
      "Cost and intervention metrics remain unavailable unless later provider telemetry supplies them.",
    ];
    let execution: WorkflowEvaluationExecutionSelection | undefined;
    let baselineSourceRunId: string | undefined;
    let candidateSourceRunId: string | undefined;
    let baselinePrepared: WorkflowPreparedSnapshot | undefined;
    let candidatePrepared: WorkflowPreparedSnapshot | undefined;
    let commonEnvironmentDigest: string | undefined;
    let declaredDifferences: readonly string[] = [];
    if (request.mode === "recorded_replay") {
      baselineSourceRunId = request.baselineSourceRunId;
      candidateSourceRunId = request.candidateSourceRunId;
      assertReplay({
        workflowId: proposal.workflowId,
        proposalSourceSnapshotIds: proposal.sourceSnapshotIds,
        caseSourceSnapshotIds: evaluationCase.sourceSnapshotIds,
        actor,
        sourceRunId: baselineSourceRunId,
        executableDigest: proposal.baseDraftExecutableDigest,
        inputs: evaluationCase.inputs,
        subject: "baseline",
      });
      assertReplay({
        workflowId: proposal.workflowId,
        proposalSourceSnapshotIds: proposal.sourceSnapshotIds,
        caseSourceSnapshotIds: evaluationCase.sourceSnapshotIds,
        actor,
        sourceRunId: candidateSourceRunId,
        executableDigest: proposal.proposedExecutableDigest,
        inputs: evaluationCase.inputs,
        subject: "candidate",
      });
      limitations.push(
        "Recorded comparison evaluates exact-digest terminal run evidence and does not execute or claim a provider.",
      );
    } else {
      execution = request.execution;
      if (request.mode === "isolated") {
        try {
          assertManagedWorkflowEvaluationIsolation(getContext, execution.contextId, baseline);
          assertManagedWorkflowEvaluationIsolation(getContext, execution.contextId, candidate);
        } catch (error) {
          if (error instanceof WorkflowEvaluationServiceError) {
            throw new WorkflowEvaluationComparisonServiceError("mode_unavailable", error.message);
          }
          throw error;
        }
        limitations.push(
          "Isolation is limited to the selected Agent Canvas-managed checkout boundary; operating-system process and network isolation are not claimed.",
        );
      } else {
        if (
          !baseline.steps.some((step) => step.kind === "agent") ||
          !candidate.steps.some((step) => step.kind === "agent")
        ) {
          throw new WorkflowEvaluationComparisonServiceError(
            "mode_unavailable",
            "Real-provider comparison requires at least one agent step in both subjects.",
          );
        }
        limitations.push(
          "Provider execution and evaluator acceptance are separate; each subject needs its own verified provider receipt.",
        );
      }
      try {
        const launch = { runPurpose: "evaluation" as const, evaluationMode: request.mode };
        baselinePrepared = await evaluations.prepareSnapshot(
          {
            workflowId: proposal.workflowId,
            version: baselineVersion.version,
            inputs: evaluationCase.inputs,
            execution,
          },
          baselineVersion,
          launch,
        );
        candidatePrepared = await evaluations.prepareSnapshot(
          {
            workflowId: proposal.workflowId,
            version: candidateVersion.version,
            inputs: evaluationCase.inputs,
            execution,
          },
          candidateVersion,
          launch,
        );
        ({ commonEnvironmentDigest, declaredDifferences } = preparedEnvironmentSeal(execution, [
          { version: baselineVersion, prepared: baselinePrepared },
          { version: candidateVersion, prepared: candidatePrepared },
        ]));
      } catch (error) {
        if (error instanceof WorkflowEvaluationComparisonServiceError) throw error;
        throw new WorkflowEvaluationComparisonServiceError(
          "mode_unavailable",
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    const comparisonId = newId("workflow-evaluation-comparison");
    const baselineJobId = newId("workflow-evaluation-job");
    const candidateJobId = newId("workflow-evaluation-job");
    const baselineRunId = baselineSourceRunId ?? newId("workflow-evaluation-run");
    const candidateRunId = candidateSourceRunId ?? newId("workflow-evaluation-run");
    const inputsDigest = digest(evaluationCase.inputs);
    const at = now();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `INSERT INTO workflow_evaluation_comparisons
         (id, idempotency_key, request_digest, workflow_id, proposal_id,
          baseline_executable_digest, candidate_executable_digest, case_id, case_revision,
          inputs_digest, evaluator_id, evaluator_version, mode, execution_selection_json,
          baseline_source_run_id, candidate_source_run_id, baseline_job_id, candidate_job_id,
          state, limitations_json, created_by_json, created_at, updated_at, provenance_state,
          baseline_prepared_snapshot_json, baseline_prepared_snapshot_digest,
          candidate_prepared_snapshot_json, candidate_prepared_snapshot_digest,
          common_environment_digest, declared_differences_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'created', ?, ?, ?, ?,
                 'computed', ?, ?, ?, ?, ?, ?)`,
      ).run(
        comparisonId,
        request.idempotencyKey,
        requestDigest,
        proposal.workflowId,
        proposal.id,
        proposal.baseDraftExecutableDigest,
        proposal.proposedExecutableDigest,
        evaluationCase.id,
        evaluationCase.revision,
        inputsDigest,
        WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.id,
        WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.version,
        request.mode,
        execution ? canonicalWorkflowJson(execution) : null,
        baselineSourceRunId ?? null,
        candidateSourceRunId ?? null,
        baselineJobId,
        candidateJobId,
        canonicalWorkflowJson(limitations),
        canonicalWorkflowJson(actor),
        at,
        at,
        baselinePrepared ? canonicalWorkflowJson(baselinePrepared) : null,
        baselinePrepared ? digest(baselinePrepared) : null,
        candidatePrepared ? canonicalWorkflowJson(candidatePrepared) : null,
        candidatePrepared ? digest(candidatePrepared) : null,
        commonEnvironmentDigest ?? null,
        baselinePrepared ? canonicalWorkflowJson(declaredDifferences) : null,
      );
      insertJob({
        id: baselineJobId,
        comparisonId,
        subject: "baseline",
        proposalId,
        executable: baseline,
        executableDigest: proposal.baseDraftExecutableDigest,
        subjectVersion: baseVersion,
        caseId: evaluationCase.id,
        caseRevision: evaluationCase.revision,
        inputsDigest,
        mode: request.mode,
        execution,
        sourceRunId: baselineSourceRunId,
        runId: baselineRunId,
        actor,
        limitations,
        at,
      });
      insertJob({
        id: candidateJobId,
        comparisonId,
        subject: "candidate",
        proposalId,
        executable: candidate,
        executableDigest: proposal.proposedExecutableDigest,
        subjectVersion: baseVersion + 1,
        caseId: evaluationCase.id,
        caseRevision: evaluationCase.revision,
        inputsDigest,
        mode: request.mode,
        execution,
        sourceRunId: candidateSourceRunId,
        runId: candidateRunId,
        actor,
        limitations,
        at,
      });
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      const raced = db
        .prepare("SELECT * FROM workflow_evaluation_comparisons WHERE idempotency_key = ?")
        .get(request.idempotencyKey) as Record<string, unknown> | undefined;
      if (raced) {
        if (String(raced.request_digest) !== requestDigest) {
          throw new WorkflowEvaluationComparisonServiceError(
            "comparison_conflict",
            "Comparison idempotency key was concurrently used for a different request.",
          );
        }
        return result(comparisonFromRow(raced));
      }
      throw error;
    }
    return result(getComparison(comparisonId)!);
  };

  const updateState = (comparison: WorkflowEvaluationComparison) => {
    const current = result(comparison);
    const state = pairedState(current.baselineJob, current.candidateJob);
    if (state === comparison.state) return current;
    const at = now();
    db.prepare(
      `UPDATE workflow_evaluation_comparisons
       SET state = ?, updated_at = ?, completed_at = COALESCE(?, completed_at)
       WHERE id = ?`,
    ).run(state, at, TERMINAL_STATES.includes(state) ? at : null, comparison.id);
    return result(getComparison(comparison.id)!);
  };

  const reconcile = async (id: string) => {
    const comparison = getComparison(id);
    if (!comparison) {
      throw new WorkflowEvaluationComparisonServiceError(
        "comparison_unknown",
        `Unknown evaluation comparison: ${id}`,
      );
    }
    const reserved = result(comparison);
    for (const job of [reserved.baselineJob, reserved.candidateJob]) {
      if (TERMINAL_STATES.includes(job.state)) continue;
      try {
        await evaluations.reconcile(job.id);
      } catch {
        evaluations.markInconclusive(job.id);
      }
    }
    return updateState(getComparison(id)!);
  };

  const start = async (
    proposalId: string,
    request: StartWorkflowEvaluationComparisonRequest,
    actor: WorkflowActor,
  ) => {
    const reserved = await reserve(proposalId, request, actor);
    return reconcile(reserved.comparison.id);
  };

  return { start, reserve, getComparison, listComparisons, getResult: result, reconcile };
}

export type WorkflowEvaluationComparisonService = ReturnType<
  typeof createWorkflowEvaluationComparisonService
>;
