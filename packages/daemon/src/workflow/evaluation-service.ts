import { createHash } from "node:crypto";
import {
  WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
  canonicalWorkflowJson,
  evaluateWorkflowOutputAssertions,
  workflowExecutableDigest,
  type FilesystemContextRecord,
  type StartWorkflowEvaluationRequest,
  type WorkflowActor,
  type WorkflowEvaluationComparisonSubject,
  type WorkflowEvaluationJob,
  type WorkflowEvaluationJobState,
  type WorkflowEvaluationMetrics,
  type WorkflowEvaluationObservation,
  type WorkflowExecutionRun,
  type WorkflowExecutionVersionSnapshot,
  type WorkflowImprovementSourceSelection,
} from "@agent-canvas/shared";
import { workflowEvaluationExpectationSchema } from "@agent-canvas/shared/schemas/workflow-improvement";
import type { WorkflowImprovementDatabase, WorkflowImprovementStore } from "./improvement-store";
import type { WorkflowExecutionStore } from "./execution-store";
import type {
  WorkflowPreparedSnapshot,
  WorkflowScheduler,
  WorkflowSnapshotStartOptions,
} from "./scheduler";

export class WorkflowEvaluationServiceError extends Error {
  constructor(
    readonly code:
      | "proposal_unknown"
      | "proposal_unverifiable"
      | "case_unknown"
      | "case_invalid"
      | "mode_unavailable"
      | "job_unknown"
      | "job_conflict",
    message: string,
  ) {
    super(message);
    this.name = "WorkflowEvaluationServiceError";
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

function jobFromRow(row: Record<string, unknown>): WorkflowEvaluationJob {
  return {
    id: String(row.id),
    proposalId: String(row.proposal_id),
    executableDigest: String(row.executable_digest),
    caseId: String(row.case_id),
    caseRevision: Number(row.case_revision),
    mode: row.mode as WorkflowEvaluationJob["mode"],
    state: row.state as WorkflowEvaluationJobState,
    evaluator: {
      id: String(row.evaluator_id) as typeof WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.id,
      version: Number(row.evaluator_version) as typeof WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.version,
    },
    ...(optionalText(row.source_run_id) ? { sourceRunId: String(row.source_run_id) } : {}),
    ...(optionalText(row.run_id) ? { runId: String(row.run_id) } : {}),
    ...(row.execution_selection_json ? { execution: parseJson(row.execution_selection_json) } : {}),
    ...(optionalText(row.isolation_context_id)
      ? { isolationContextId: String(row.isolation_context_id) }
      : {}),
    inputsDigest: String(row.inputs_digest),
    ...(optionalText(row.observation_digest)
      ? { observationDigest: String(row.observation_digest) }
      : {}),
    ...(row.evaluator_result_json ? { evaluatorResult: parseJson(row.evaluator_result_json) } : {}),
    ...(optionalText(row.evaluator_result_digest)
      ? { evaluatorResultDigest: String(row.evaluator_result_digest) }
      : {}),
    ...(optionalText(row.evaluation_attempt_id)
      ? { evaluationAttemptId: String(row.evaluation_attempt_id) }
      : {}),
    limitations: parseJson(row.limitations_json),
    createdBy: parseJson(row.created_by_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(optionalText(row.completed_at) ? { completedAt: String(row.completed_at) } : {}),
    ...(optionalText(row.comparison_id) ? { comparisonId: String(row.comparison_id) } : {}),
    ...(optionalText(row.comparison_subject)
      ? { comparisonSubject: String(row.comparison_subject) as WorkflowEvaluationComparisonSubject }
      : {}),
  };
}

function observation(run: WorkflowExecutionRun): WorkflowEvaluationObservation {
  return {
    runId: run.id,
    executableDigest: run.workflowDigest,
    outputs: run.outputs,
    steps: run.steps.map((step) => ({
      stepId: step.stepId,
      status: step.status,
      outputs: step.outputs,
    })),
    artifacts: run.artifacts.map((artifact) => ({
      id: artifact.id,
      stepId: artifact.stepId,
      kind: artifact.kind,
      ...(artifact.mediaType ? { mediaType: artifact.mediaType } : {}),
      digest: artifact.digest,
    })),
  };
}

function durationMetric(run: WorkflowExecutionRun): WorkflowEvaluationMetrics {
  if (!run.completedAt) return {};
  const durationMs = Date.parse(run.completedAt) - Date.parse(run.createdAt);
  return Number.isFinite(durationMs) && durationMs >= 0 ? { durationMs } : {};
}

function missingMetrics(metrics: WorkflowEvaluationMetrics) {
  return [
    ...(metrics.durationMs === undefined ? ["duration_ms"] : []),
    "cost_usd",
    "intervention_count",
  ];
}

export function assertManagedWorkflowEvaluationIsolation(
  getContext: (contextId: string) => FilesystemContextRecord | undefined,
  selectedContextId: string,
  executable: WorkflowExecutionVersionSnapshot["executable"],
) {
  const context = getContext(selectedContextId);
  if (
    !context ||
    !["repo_worktree", "controlled_workspace"].includes(context.type) ||
    context.managedBy !== "agent-canvas"
  ) {
    throw new WorkflowEvaluationServiceError(
      "mode_unavailable",
      "Isolated evaluation requires an Agent Canvas-managed worktree or controlled workspace.",
    );
  }
  for (const step of executable.steps) {
    if (step.kind === "action") {
      throw new WorkflowEvaluationServiceError(
        "mode_unavailable",
        "Isolated evaluation does not yet support registered action capabilities because their process and filesystem effects are not context-confined.",
      );
    }
    if (
      step.kind === "agent" &&
      (step.execution.authority.mode !== "read_only" ||
        step.execution.capabilityReferences.length ||
        step.execution.skillReferences.length ||
        step.execution.mcpReferences.length)
    ) {
      throw new WorkflowEvaluationServiceError(
        "mode_unavailable",
        `Isolated evaluation step ${step.id} must be read-only and cannot use capability, skill, or MCP references in this milestone.`,
      );
    }
    if (
      step.kind === "agent" &&
      step.execution.context.kind === "filesystem_context" &&
      step.execution.context.contextId !== selectedContextId
    ) {
      throw new WorkflowEvaluationServiceError(
        "mode_unavailable",
        `Isolated evaluation step ${step.id} pins a different filesystem context; every agent step must remain in the selected Agent Canvas-managed boundary.`,
      );
    }
  }
}

export function createWorkflowEvaluationService({
  db,
  improvements,
  runs,
  scheduler,
  getContext,
  assertSourceAccess,
  now = () => new Date().toISOString(),
  newId,
}: {
  db: WorkflowImprovementDatabase;
  improvements: WorkflowImprovementStore;
  runs: WorkflowExecutionStore;
  scheduler: WorkflowScheduler;
  getContext: (contextId: string) => FilesystemContextRecord | undefined;
  assertSourceAccess: (input: {
    workflowId: string;
    actor: WorkflowActor;
    selection: WorkflowImprovementSourceSelection;
  }) => void;
  now?: () => string;
  newId: (prefix: string) => string;
}) {
  const getJob = (id: string) => {
    const row = db.prepare("SELECT * FROM workflow_evaluation_jobs WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? jobFromRow(row) : undefined;
  };

  const updateJob = (
    id: string,
    change: {
      state: WorkflowEvaluationJobState;
      observationDigest?: string;
      evaluatorResult?: Record<string, unknown>;
      evaluatorResultDigest?: string;
      evaluationAttemptId?: string;
      completedAt?: string;
    },
  ) => {
    const current = getJob(id);
    if (!current) throw new WorkflowEvaluationServiceError("job_unknown", `Unknown job: ${id}`);
    db.prepare(
      `UPDATE workflow_evaluation_jobs
       SET state = ?, observation_digest = COALESCE(?, observation_digest),
           evaluator_result_json = COALESCE(?, evaluator_result_json),
           evaluator_result_digest = COALESCE(?, evaluator_result_digest),
           evaluation_attempt_id = COALESCE(?, evaluation_attempt_id), updated_at = ?,
           completed_at = COALESCE(?, completed_at)
       WHERE id = ?`,
    ).run(
      change.state,
      change.observationDigest ?? null,
      change.evaluatorResult ? canonicalWorkflowJson(change.evaluatorResult) : null,
      change.evaluatorResultDigest ?? null,
      change.evaluationAttemptId ?? null,
      now(),
      change.completedAt ?? null,
      id,
    );
    return getJob(id)!;
  };

  const recordInconclusive = (job: WorkflowEvaluationJob, run: WorkflowExecutionRun) => {
    const metrics = durationMetric(run);
    const providerEvidence =
      job.mode === "real_provider" ? improvements.getVerifiedProviderEvidence(run.id) : undefined;
    const missingEvidence = [
      ...missingMetrics(metrics),
      "outcome_acceptance",
      ...(job.mode === "real_provider" && !providerEvidence?.providerInstanceId
        ? ["provider_instance_id"]
        : []),
    ];
    return improvements.recordEvaluationAttempt({
      evaluationJobId: job.id,
      proposalId: job.proposalId,
      executableDigest: job.executableDigest,
      caseId: job.caseId,
      caseRevision: job.caseRevision,
      mode: job.mode,
      attemptIdentity: run.id,
      status: "inconclusive",
      outcome: {},
      metrics,
      artifactIds: run.artifacts.map((artifact) => artifact.id),
      missingEvidence,
    });
  };

  const finalize = (job: WorkflowEvaluationJob, run: WorkflowExecutionRun) => {
    const at = now();
    if (run.status !== "succeeded") {
      const attempt = recordInconclusive(job, run);
      return updateJob(job.id, {
        state: "failed",
        evaluationAttemptId: attempt.id,
        completedAt: at,
      });
    }
    if (
      job.mode === "real_provider" &&
      !improvements.getVerifiedProviderEvidence(run.id).complete
    ) {
      const attempt = recordInconclusive(job, run);
      return updateJob(job.id, {
        state: "inconclusive",
        evaluationAttemptId: attempt.id,
        completedAt: at,
      });
    }
    const evaluationCase = improvements.getEvaluationCase(job.caseId, job.caseRevision);
    if (!evaluationCase) {
      throw new WorkflowEvaluationServiceError(
        "case_unknown",
        `Unknown evaluation case: ${job.caseId}@${job.caseRevision}`,
      );
    }
    const expectation = workflowEvaluationExpectationSchema.parse(evaluationCase.expected);
    const observed = observation(run);
    const observationDigest = digest(observed);
    const result = evaluateWorkflowOutputAssertions({
      expectation,
      observation: observed,
      observationDigest,
      proposalId: job.proposalId,
      caseId: job.caseId,
      caseRevision: job.caseRevision,
    });
    const evaluatorResultDigest = digest(result);
    const metrics = durationMetric(run);
    const attempt = improvements.recordEvaluationAttempt({
      evaluationJobId: job.id,
      proposalId: job.proposalId,
      executableDigest: job.executableDigest,
      caseId: job.caseId,
      caseRevision: job.caseRevision,
      mode: job.mode,
      attemptIdentity: run.id,
      status: "completed",
      outcome: result,
      metrics,
      artifactIds: run.artifacts.map((artifact) => artifact.id),
      missingEvidence: missingMetrics(metrics),
      evaluatorId: result.evaluator.id,
      evaluatorVersion: result.evaluator.version,
      observationDigest,
      evaluatorResultDigest,
    });
    return updateJob(job.id, {
      state: "completed",
      observationDigest,
      evaluatorResult: result,
      evaluatorResultDigest,
      evaluationAttemptId: attempt.id,
      completedAt: at,
    });
  };

  const storedLaunch = (job: WorkflowEvaluationJob) => {
    const row = db
      .prepare(
        `SELECT job.candidate_executable_json, job.candidate_executable_digest,
                job.execution_selection_json, job.created_by_json, job.subject_version,
                comparison.baseline_prepared_snapshot_json,
                comparison.baseline_prepared_snapshot_digest,
                comparison.candidate_prepared_snapshot_json,
                comparison.candidate_prepared_snapshot_digest,
                comparison.common_environment_digest, comparison.declared_differences_json
         FROM workflow_evaluation_jobs AS job
         LEFT JOIN workflow_evaluation_comparisons AS comparison
           ON comparison.id = job.comparison_id
         WHERE job.id = ?`,
      )
      .get(job.id) as Record<string, unknown> | undefined;
    const proposal = improvements.getProposal(job.proposalId);
    const evaluationCase = improvements.getEvaluationCase(job.caseId, job.caseRevision);
    if (!row || !proposal || !evaluationCase || !row.execution_selection_json || !job.runId) {
      throw new WorkflowEvaluationServiceError(
        "job_conflict",
        "Evaluation launch state is incomplete and cannot be resumed safely.",
      );
    }
    const executable = parseJson<WorkflowExecutionVersionSnapshot["executable"]>(
      row.candidate_executable_json,
    );
    if (
      String(row.candidate_executable_json) !== canonicalWorkflowJson(executable) ||
      String(row.candidate_executable_digest) !== job.executableDigest ||
      workflowExecutableDigest(executable) !== job.executableDigest ||
      digest(evaluationCase.inputs) !== job.inputsDigest
    ) {
      throw new WorkflowEvaluationServiceError(
        "job_conflict",
        "Persisted evaluation subject or inputs failed their immutable digest check.",
      );
    }
    const execution = parseJson<NonNullable<WorkflowEvaluationJob["execution"]>>(
      row.execution_selection_json,
    );
    const actor = parseJson<WorkflowActor>(row.created_by_json);
    const subjectVersion =
      row.subject_version === null || row.subject_version === undefined
        ? Math.max(1, (proposal.baseVersion ?? 0) + 1)
        : Number(row.subject_version);
    if (!Number.isSafeInteger(subjectVersion) || subjectVersion < 1) {
      throw new WorkflowEvaluationServiceError(
        "job_conflict",
        "Persisted evaluation subject version is invalid.",
      );
    }
    const candidate: WorkflowExecutionVersionSnapshot = {
      workflowId: proposal.workflowId,
      version: subjectVersion,
      digest: job.executableDigest,
      sourceDraftRevision: proposal.baseDraftRevision,
      executableSnapshot: String(row.candidate_executable_json),
      executable,
    };
    let prepared: WorkflowPreparedSnapshot | undefined;
    if (job.comparisonId && job.mode !== "recorded_replay") {
      const sealValues = [
        row.baseline_prepared_snapshot_json,
        row.baseline_prepared_snapshot_digest,
        row.candidate_prepared_snapshot_json,
        row.candidate_prepared_snapshot_digest,
        row.common_environment_digest,
        row.declared_differences_json,
      ];
      if (!sealValues.every((value) => typeof value === "string" && value.length > 0)) {
        throw new WorkflowEvaluationServiceError(
          "job_conflict",
          "Paired evaluation launch is missing its complete immutable environment seal.",
        );
      }
      const snapshotJson = String(
        job.comparisonSubject === "baseline"
          ? row.baseline_prepared_snapshot_json
          : row.candidate_prepared_snapshot_json,
      );
      const snapshotDigest = String(
        job.comparisonSubject === "baseline"
          ? row.baseline_prepared_snapshot_digest
          : row.candidate_prepared_snapshot_digest,
      );
      prepared = parseJson<WorkflowPreparedSnapshot>(snapshotJson);
      if (snapshotJson !== canonicalWorkflowJson(prepared) || snapshotDigest !== digest(prepared)) {
        throw new WorkflowEvaluationServiceError(
          "job_conflict",
          "Paired evaluation environment seal failed its immutable digest check.",
        );
      }
    }
    return { proposal, evaluationCase, execution, actor, candidate, prepared };
  };

  const runMatchesStoredLaunch = (job: WorkflowEvaluationJob, run: WorkflowExecutionRun) => {
    const stored = storedLaunch(job);
    if (
      run.id !== job.runId ||
      run.workflowId !== stored.proposal.workflowId ||
      run.workflowVersion !== stored.candidate.version ||
      run.workflowDigest !== job.executableDigest ||
      canonicalWorkflowJson(run.inputs) !== canonicalWorkflowJson(stored.evaluationCase.inputs) ||
      canonicalWorkflowJson(run.startedBy) !== canonicalWorkflowJson(stored.actor) ||
      run.versionSnapshot.workflowId !== stored.candidate.workflowId ||
      run.versionSnapshot.version !== stored.candidate.version ||
      run.versionSnapshot.digest !== stored.candidate.digest ||
      run.versionSnapshot.sourceDraftRevision !== stored.candidate.sourceDraftRevision ||
      run.versionSnapshot.executableSnapshot !== stored.candidate.executableSnapshot ||
      canonicalWorkflowJson(run.versionSnapshot.executable) !==
        canonicalWorkflowJson(stored.candidate.executable)
    ) {
      return false;
    }
    if (stored.prepared) {
      return (
        canonicalWorkflowJson(run.resolvedExecutions) ===
          canonicalWorkflowJson(stored.prepared.resolvedExecutions) &&
        canonicalWorkflowJson(run.resolvedActions) ===
          canonicalWorkflowJson(stored.prepared.resolvedActions)
      );
    }
    const agentStepIds = stored.candidate.executable.steps
      .filter((step) => step.kind === "agent")
      .map((step) => step.id);
    if (
      canonicalWorkflowJson(Object.keys(run.resolvedExecutions).sort()) !==
      canonicalWorkflowJson([...agentStepIds].sort())
    ) {
      return false;
    }
    return agentStepIds.every((stepId) => {
      const resolved = run.resolvedExecutions[stepId];
      const step = stored.candidate.executable.steps.find((item) => item.id === stepId);
      if (!step || step.kind !== "agent") return false;
      const effectiveContextId =
        step.execution.context.kind === "filesystem_context"
          ? step.execution.context.contextId
          : stored.execution.contextId;
      const effectiveContextRevisionId =
        step.execution.context.kind === "filesystem_context"
          ? step.execution.context.revisionId
          : stored.execution.contextRevisionId;
      return (
        resolved?.contextId === effectiveContextId &&
        resolved.providerInstanceId === stored.execution.providerInstanceId &&
        resolved.runtimeMode === stored.execution.runtimeMode &&
        (stored.execution.runtimeAdapter === undefined ||
          resolved.runtimeAdapter === stored.execution.runtimeAdapter) &&
        (effectiveContextRevisionId === undefined ||
          resolved.contextRevisionId === effectiveContextRevisionId)
      );
    });
  };

  const resumeLaunch = async (job: WorkflowEvaluationJob) => {
    if (job.mode === "recorded_replay" || !job.runId) return runs.getRun(job.runId ?? "");
    const existing = runs.getRun(job.runId);
    if (existing) {
      if (!runMatchesStoredLaunch(job, existing)) {
        updateJob(job.id, { state: "inconclusive", completedAt: now() });
        throw new WorkflowEvaluationServiceError(
          "job_conflict",
          "Reserved evaluation run id is occupied by a different execution.",
        );
      }
      return existing;
    }
    const stored = storedLaunch(job);
    try {
      const request = {
        workflowId: stored.proposal.workflowId,
        version: stored.candidate.version,
        inputs: stored.evaluationCase.inputs,
        execution: stored.execution,
      };
      const launch = { runPurpose: "evaluation" as const, evaluationMode: job.mode };
      return stored.prepared
        ? await scheduler.startPreparedSnapshot(
            request,
            stored.actor,
            stored.candidate,
            stored.prepared,
            job.runId,
            launch,
          )
        : await scheduler.startSnapshot(request, stored.actor, stored.candidate, job.runId, launch);
    } catch (error) {
      const raced = runs.getRun(job.runId);
      if (raced && runMatchesStoredLaunch(job, raced)) return raced;
      updateJob(job.id, { state: "inconclusive", completedAt: now() });
      throw error;
    }
  };

  const reconcile = async (id: string) => {
    const job = getJob(id);
    if (!job) throw new WorkflowEvaluationServiceError("job_unknown", `Unknown job: ${id}`);
    if (["completed", "failed", "inconclusive"].includes(job.state)) return job;
    if (!job.runId) {
      return updateJob(id, { state: "inconclusive", completedAt: now() });
    }
    let run = runs.getRun(job.runId);
    if (!run && job.mode !== "recorded_replay") run = await resumeLaunch(job);
    if (run && job.mode !== "recorded_replay" && !runMatchesStoredLaunch(job, run)) {
      updateJob(id, { state: "inconclusive", completedAt: now() });
      throw new WorkflowEvaluationServiceError(
        "job_conflict",
        "Reserved evaluation run id is occupied by a different execution.",
      );
    }
    if (job.mode !== "recorded_replay" && run) await scheduler.reconcile(job.runId);
    run = runs.getRun(job.runId);
    if (!run) {
      return updateJob(id, { state: "inconclusive", completedAt: now() });
    }
    if (run.status === "waiting_human") return updateJob(id, { state: "waiting_human" });
    if (run.status === "running") {
      return updateJob(id, { state: "running" });
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = getJob(id)!;
      if (["completed", "failed", "inconclusive"].includes(current.state)) {
        db.exec("COMMIT");
        return current;
      }
      const completed = finalize(current, run);
      db.exec("COMMIT");
      return completed;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  const start = async (
    proposalId: string,
    request: StartWorkflowEvaluationRequest,
    actor: WorkflowActor,
  ) => {
    const requestDigest = digest({ proposalId, request, actor });
    const existing = db
      .prepare("SELECT * FROM workflow_evaluation_jobs WHERE idempotency_key = ?")
      .get(request.idempotencyKey) as Record<string, unknown> | undefined;
    if (existing) {
      if (String(existing.request_digest) !== requestDigest) {
        throw new WorkflowEvaluationServiceError(
          "job_conflict",
          "Evaluation idempotency key was already used for a different request.",
        );
      }
      const existingJob = jobFromRow(existing);
      return ["completed", "failed", "inconclusive", "waiting_human"].includes(existingJob.state)
        ? existingJob
        : reconcile(existingJob.id);
    }
    const proposal = improvements.getProposal(proposalId);
    if (!proposal) {
      throw new WorkflowEvaluationServiceError(
        "proposal_unknown",
        `Unknown proposal: ${proposalId}`,
      );
    }
    const executable = improvements.getProposalExecutable(proposalId);
    if (!executable || !proposal.proposedExecutableDigest) {
      throw new WorkflowEvaluationServiceError(
        "proposal_unverifiable",
        "Proposal predates immutable candidate snapshots and cannot be evaluated.",
      );
    }
    const evaluationCase = improvements.getEvaluationCase(request.caseId, request.caseRevision);
    if (!evaluationCase || evaluationCase.workflowId !== proposal.workflowId) {
      throw new WorkflowEvaluationServiceError(
        "case_unknown",
        `Unknown proposal evaluation case: ${request.caseId}@${request.caseRevision}`,
      );
    }
    const parsedExpectation = workflowEvaluationExpectationSchema.safeParse(
      evaluationCase.expected,
    );
    if (!parsedExpectation.success) {
      throw new WorkflowEvaluationServiceError(
        "case_invalid",
        "Evaluation case does not use the registered workflow-output-assertions@1 contract.",
      );
    }
    if (
      new Set(parsedExpectation.data.assertions.map((assertion) => assertion.id)).size !==
      parsedExpectation.data.assertions.length
    ) {
      throw new WorkflowEvaluationServiceError(
        "case_invalid",
        "Evaluation assertion identities must be unique.",
      );
    }
    const candidate: WorkflowExecutionVersionSnapshot = {
      workflowId: proposal.workflowId,
      version: Math.max(1, (proposal.baseVersion ?? 0) + 1),
      digest: proposal.proposedExecutableDigest,
      sourceDraftRevision: proposal.baseDraftRevision,
      executableSnapshot: canonicalWorkflowJson(executable),
      executable,
    };
    let run: WorkflowExecutionRun | undefined;
    let runId: string;
    let sourceRunId: string | undefined;
    let isolationContextId: string | undefined;
    const limitations: string[] = [];
    if (request.mode === "recorded_replay") {
      sourceRunId = request.sourceRunId;
      assertSourceAccess({
        workflowId: proposal.workflowId,
        actor,
        selection: { kind: "workflow_run", runId: sourceRunId },
      });
      if (
        !improvements.sourceSnapshotsContainRun(
          [...proposal.sourceSnapshotIds, ...evaluationCase.sourceSnapshotIds],
          sourceRunId,
        )
      ) {
        throw new WorkflowEvaluationServiceError(
          "mode_unavailable",
          "Recorded replay requires the exact prior run to be pinned in an authorized proposal or case source snapshot.",
        );
      }
      run = runs.getRun(sourceRunId);
      if (!run || !["succeeded", "failed", "cancelled"].includes(run.status)) {
        throw new WorkflowEvaluationServiceError(
          "mode_unavailable",
          "Recorded replay requires an existing terminal generic workflow run.",
        );
      }
      if (run.workflowDigest !== candidate.digest) {
        throw new WorkflowEvaluationServiceError(
          "mode_unavailable",
          "No matching historical run exists for the exact proposed executable digest; recorded replay is unavailable, not failed.",
        );
      }
      if (run.workflowId !== proposal.workflowId) {
        throw new WorkflowEvaluationServiceError(
          "mode_unavailable",
          "Recorded replay run belongs to a different workflow than the candidate.",
        );
      }
      if (canonicalWorkflowJson(run.inputs) !== canonicalWorkflowJson(evaluationCase.inputs)) {
        throw new WorkflowEvaluationServiceError(
          "mode_unavailable",
          "Recorded replay inputs do not match the evaluation case fixture inputs.",
        );
      }
      runId = run.id;
      limitations.push(
        "Recorded replay evaluates durable outputs, routing status, and artifact metadata from an exact-digest prior run; it does not execute or claim a provider.",
      );
    } else {
      runId = newId("workflow-evaluation-run");
      if (request.mode === "isolated") {
        assertManagedWorkflowEvaluationIsolation(
          getContext,
          request.execution.contextId,
          executable,
        );
        isolationContextId = request.execution.contextId;
        limitations.push(
          "Isolation is limited to an Agent Canvas-managed checkout boundary with read-only, reference-free agent steps; network and operating-system process isolation are not claimed.",
        );
      } else {
        if (!executable.steps.some((step) => step.kind === "agent")) {
          throw new WorkflowEvaluationServiceError(
            "mode_unavailable",
            "Real-provider evaluation requires at least one agent step.",
          );
        }
        limitations.push(
          "Provider execution and evaluator acceptance are separate: only the canonical evaluator result determines accepted or rejected.",
        );
      }
    }
    const at = now();
    const id = newId("workflow-evaluation-job");
    db.prepare(
      `INSERT INTO workflow_evaluation_jobs
       (id, idempotency_key, request_digest, proposal_id, executable_digest, case_id,
        case_revision, mode, state, evaluator_id, evaluator_version, source_run_id, run_id,
        execution_selection_json, isolation_context_id, candidate_executable_json,
        candidate_executable_digest, inputs_digest, limitations_json, created_by_json, created_at,
        updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'created', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      request.idempotencyKey,
      requestDigest,
      proposal.id,
      candidate.digest,
      evaluationCase.id,
      evaluationCase.revision,
      request.mode,
      WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.id,
      WORKFLOW_OUTPUT_ASSERTION_EVALUATOR.version,
      sourceRunId ?? null,
      runId,
      request.mode === "recorded_replay" ? null : canonicalWorkflowJson(request.execution),
      isolationContextId ?? null,
      candidate.executableSnapshot,
      candidate.digest,
      digest(evaluationCase.inputs),
      canonicalWorkflowJson(limitations),
      canonicalWorkflowJson(actor),
      at,
      at,
    );
    if (request.mode !== "recorded_replay") {
      run = await resumeLaunch(getJob(id)!);
    }
    if (!run) throw new Error("Evaluation run was not resolved.");
    if (run.status === "waiting_human") return updateJob(id, { state: "waiting_human" });
    if (run.status === "running") {
      return updateJob(id, { state: "running" });
    }
    return reconcile(id);
  };

  const markInconclusive = (id: string) => {
    const job = getJob(id);
    if (!job) throw new WorkflowEvaluationServiceError("job_unknown", `Unknown job: ${id}`);
    if (["completed", "failed", "inconclusive"].includes(job.state)) return job;
    return updateJob(id, { state: "inconclusive", completedAt: now() });
  };

  const prepareSnapshot = (
    request: Parameters<WorkflowScheduler["prepareSnapshot"]>[0],
    version: WorkflowExecutionVersionSnapshot,
    launch?: WorkflowSnapshotStartOptions,
  ) => scheduler.prepareSnapshot(request, version, launch);

  return { start, getJob, reconcile, markInconclusive, prepareSnapshot };
}

export type WorkflowEvaluationService = ReturnType<typeof createWorkflowEvaluationService>;
