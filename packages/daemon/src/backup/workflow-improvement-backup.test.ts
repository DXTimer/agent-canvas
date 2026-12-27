import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  WORKFLOW_DOCUMENT_SCHEMA_VERSION,
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type WorkflowExecutableDocument,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import {
  migrateWorkflowEvaluationComparisons,
  migrateWorkflowEvaluationEnvironmentSeals,
  migrateWorkflowEvaluationOrchestration,
} from "../db/schema-migrations";
import { createBackupActions } from "./actions";
import { preparedEnvironmentSeal } from "../workflow/evaluation-comparison-service";

const AT = "2026-09-09T04:00:00.000Z";

function rawDigest(value: unknown) {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

function prefixedDigest(value: unknown) {
  return `sha256:${rawDigest(value)}`;
}

function sealedExecutable(failureMode: "fail_fast" | "continue_independent") {
  return {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title: "Portable sealed evaluation",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      {
        id: "agent",
        title: "Agent",
        kind: "agent",
        objective: "Return a bounded result.",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
        execution: {
          profileId: "profile-1",
          profile: { id: "profile-1", version: 1 },
          context: { kind: "run_default" },
          capabilityReferences: [],
          skillReferences: [],
          mcpReferences: [],
          authority: { mode: "read_only" },
          limits: { timeoutMs: 60_000 },
          resultContract: { acceptance: "accept_valid_report" },
        },
      },
    ],
    dataBindings: [],
    policies: { failureMode },
  } satisfies WorkflowExecutableDocument;
}

function actions(db: Database, hostId: string) {
  return createBackupActions({
    db,
    localHostId: hostId,
    daemonVersion: "test",
    now: () => AT,
    assertLocalWritable: () => {},
  });
}

test("portable backup round-trips immutable workflow improvement history", () => {
  const source = new Database(":memory:");
  initializeDaemonDatabase(source);
  migrateWorkflowEvaluationOrchestration(source);
  migrateWorkflowEvaluationComparisons(source);
  migrateWorkflowEvaluationEnvironmentSeals(source);
  source.exec(`
    INSERT INTO workflow_improvement_source_snapshots
      (id, digest, sources_json, facts_json, summary, created_by_json, created_at)
    VALUES ('source-1', 'sha256:source', '[]', '[]', 'Sanitized source', '{}', '${AT}');
    INSERT INTO workflow_improvement_proposals
      (id, workflow_id, base_draft_revision, base_layout_revision, base_draft_executable_json,
       base_draft_executable_digest, proposed_executable_digest, proposed_executable_json,
       source_snapshot_ids_json, mutations_json, structural_diff_json, rationale, created_by_json,
       created_at)
    VALUES ('proposal-1', 'workflow-1', 3, 2, '{}', 'sha256:baseline', 'sha256:candidate',
      '{}', '["source-1"]', '[]', '{}', 'Reason', '{}', '${AT}');
    INSERT INTO workflow_evaluation_cases
      (id, workflow_id, revision, title, inputs_json, expected_json, source_snapshot_ids_json,
       created_by_json, created_at)
    VALUES ('case-1', 'workflow-1', 1, 'Case', '{}', '{}', '["source-1"]', '{}', '${AT}');
    INSERT INTO workflow_evaluation_attempts
      (id, proposal_id, executable_digest, case_id, case_revision, mode, attempt_identity,
       status, outcome_json, metrics_json, artifact_ids_json, missing_evidence_json,
       evaluation_job_id, observed_at)
    VALUES ('attempt-1', 'proposal-1', 'sha256:candidate', 'case-1', 1, 'recorded_replay',
      'replay:run-1', 'inconclusive', '{}', '{}', '[]', '["cost_usd"]', 'candidate-job', '${AT}');
    INSERT INTO workflow_evaluation_jobs
      (id, idempotency_key, request_digest, proposal_id, executable_digest, case_id,
       case_revision, mode, state, evaluator_id, evaluator_version, source_run_id, run_id,
       candidate_executable_json, candidate_executable_digest, inputs_digest,
       evaluator_result_json, evaluation_attempt_id, limitations_json, created_by_json,
       created_at, updated_at, completed_at, comparison_id, comparison_subject, subject_version)
    VALUES
      ('baseline-job', 'paired:baseline-job', 'sha256:baseline-request', 'proposal-1',
       'sha256:baseline', 'case-1', 1, 'recorded_replay', 'completed',
       'workflow-output-assertions', 1, 'baseline-run', 'baseline-run', '{}',
       'sha256:baseline', 'sha256:inputs', '{"accepted":true}', NULL, '[]', '{}',
       '${AT}', '${AT}', '${AT}', 'comparison-1', 'baseline', 1),
      ('candidate-job', 'paired:candidate-job', 'sha256:candidate-request', 'proposal-1',
       'sha256:candidate', 'case-1', 1, 'recorded_replay', 'inconclusive',
       'workflow-output-assertions', 1, 'candidate-run', 'candidate-run', '{}',
       'sha256:candidate', 'sha256:inputs', NULL, 'attempt-1', '[]', '{}',
       '${AT}', '${AT}', '${AT}', 'comparison-1', 'candidate', 2),
      ('unreferenced-third-job', 'paired:unreferenced-third-job', 'sha256:third-request', 'proposal-1',
       'sha256:unpaired', 'case-1', 1, 'recorded_replay', 'completed',
       'workflow-output-assertions', 1, NULL, NULL, '{}', 'sha256:unpaired',
       'sha256:inputs', NULL, NULL, '[]', '{}', '${AT}', '${AT}', '${AT}', 'comparison-1',
       'baseline', 1);
    INSERT INTO workflow_evaluation_comparisons
      (id, idempotency_key, request_digest, workflow_id, proposal_id,
       baseline_executable_digest, candidate_executable_digest, case_id, case_revision,
       inputs_digest, evaluator_id, evaluator_version, mode, baseline_source_run_id,
       candidate_source_run_id, baseline_job_id, candidate_job_id, state, limitations_json,
       created_by_json, created_at, updated_at, completed_at, provenance_state)
    VALUES
      ('comparison-1', 'comparison:key', 'sha256:comparison-request', 'workflow-1',
       'proposal-1', 'sha256:baseline', 'sha256:candidate', 'case-1', 1,
       'sha256:inputs', 'workflow-output-assertions', 1, 'recorded_replay',
       'baseline-run', 'candidate-run', 'baseline-job', 'candidate-job', 'inconclusive',
       '[]', '{}', '${AT}', '${AT}', '${AT}', 'computed');
  `);

  const bundle = actions(source, "source-host").exportBackup();
  expect(bundle.tables.workflow_evaluation_jobs.map((row) => row.id).sort()).toEqual([
    "baseline-job",
    "candidate-job",
  ]);
  expect(bundle.tables.workflow_evaluation_comparisons).toHaveLength(1);
  for (const mutate of [
    (copy: typeof bundle) => copy.tables.workflow_evaluation_jobs.pop(),
    (copy: typeof bundle) => {
      copy.tables.workflow_evaluation_jobs.push({
        ...copy.tables.workflow_evaluation_jobs[0]!,
        id: "unreferenced-third-job",
        idempotency_key: "paired:unreferenced-third-job",
      });
    },
    (copy: typeof bundle) => {
      copy.tables.workflow_evaluation_jobs[0]!.comparison_subject = "candidate";
    },
    (copy: typeof bundle) => {
      copy.tables.workflow_evaluation_jobs[0]!.state = "running";
    },
    (copy: typeof bundle) => {
      copy.tables.workflow_improvement_proposals.length = 0;
    },
    (copy: typeof bundle) => {
      copy.tables.workflow_evaluation_attempts[0]!.evaluation_job_id = "baseline-job";
    },
    (copy: typeof bundle) => {
      copy.tables.workflow_evaluation_comparisons[0]!.baseline_prepared_snapshot_json = "{}";
    },
  ]) {
    const invalid = structuredClone(bundle);
    mutate(invalid);
    const rejected = new Database(":memory:");
    initializeDaemonDatabase(rejected);
    migrateWorkflowEvaluationOrchestration(rejected);
    migrateWorkflowEvaluationComparisons(rejected);
    migrateWorkflowEvaluationEnvironmentSeals(rejected);
    expect(() => actions(rejected, "rejected-host").importBackup({ bundle: invalid })).toThrow(
      /exactly two|orphaned|terminal members|receipt|partial environment seal/u,
    );
    expect(
      rejected.prepare("SELECT COUNT(*) AS count FROM workflow_evaluation_comparisons").get(),
    ).toEqual({ count: 0 });
    rejected.close();
  }

  const sealedBundle = structuredClone(bundle);
  const sealedComparison = sealedBundle.tables.workflow_evaluation_comparisons[0]!;
  const sealedProposal = sealedBundle.tables.workflow_improvement_proposals[0]!;
  const sealedCase = sealedBundle.tables.workflow_evaluation_cases[0]!;
  const baselineExecutable = sealedExecutable("fail_fast");
  const candidateExecutable = sealedExecutable("continue_independent");
  const baselineDigest = workflowExecutableDigest(baselineExecutable);
  const candidateDigest = workflowExecutableDigest(candidateExecutable);
  const execution = {
    contextId: "context-1",
    contextRevisionId: "revision-1",
    providerInstanceId: "provider-1",
    runtimeMode: "approval-required" as const,
  };
  const resolvedExecution = {
    hostId: "source-host",
    contextId: execution.contextId,
    contextRevisionId: execution.contextRevisionId,
    runtimeAdapter: "codex-cli" as const,
    providerInstanceId: execution.providerInstanceId,
    providerTransport: "codex-app-server",
    providerConfigDigest: "sha256:provider-config",
    runtimeMode: execution.runtimeMode,
    profileId: "profile-1",
    profile: { id: "profile-1", version: 1 },
    profileDigest: "a".repeat(64),
    model: "gpt-6-astra",
    capabilityReferences: [],
    skillReferences: [],
    mcpReferences: [],
    authority: { mode: "read_only" as const },
    limits: { timeoutMs: 60_000 },
  };
  const sealedSubject = (document: WorkflowExecutableDocument, versionNumber: number) => {
    const version = {
      workflowId: "workflow-1",
      version: versionNumber,
      digest: workflowExecutableDigest(document),
      sourceDraftRevision: 3,
      executableSnapshot: canonicalWorkflowJson(document),
      executable: document,
    };
    const request = { workflowId: "workflow-1", version: versionNumber, inputs: {}, execution };
    const unsigned = {
      requestDigest: rawDigest(request),
      versionDigest: rawDigest(version),
      runPurpose: "evaluation" as const,
      evaluationMode: "real_provider" as const,
      resolvedExecutions: { agent: resolvedExecution },
      resolvedActions: {},
    };
    return { version, prepared: { ...unsigned, digest: rawDigest(unsigned) } };
  };
  const baselineSubject = sealedSubject(baselineExecutable, 1);
  const candidateSubject = sealedSubject(candidateExecutable, 2);
  const recomputedSeal = preparedEnvironmentSeal(execution, [baselineSubject, candidateSubject]);
  Object.assign(sealedProposal, {
    base_draft_executable_json: baselineSubject.version.executableSnapshot,
    base_draft_executable_digest: baselineDigest,
    proposed_executable_json: candidateSubject.version.executableSnapshot,
    proposed_executable_digest: candidateDigest,
  });
  sealedCase.inputs_json = canonicalWorkflowJson({});
  for (const job of sealedBundle.tables.workflow_evaluation_jobs) {
    const subject = job.comparison_subject === "baseline" ? baselineSubject : candidateSubject;
    Object.assign(job, {
      executable_digest: subject.version.digest,
      candidate_executable_json: subject.version.executableSnapshot,
      candidate_executable_digest: subject.version.digest,
      mode: "real_provider",
      source_run_id: null,
      execution_selection_json: canonicalWorkflowJson(execution),
      inputs_digest: prefixedDigest({}),
    });
  }
  Object.assign(sealedBundle.tables.workflow_evaluation_attempts[0]!, {
    executable_digest: candidateDigest,
    mode: "real_provider",
  });
  Object.assign(sealedComparison, {
    baseline_executable_digest: baselineDigest,
    candidate_executable_digest: candidateDigest,
    inputs_digest: prefixedDigest({}),
    mode: "real_provider",
    execution_selection_json: canonicalWorkflowJson(execution),
    baseline_source_run_id: null,
    candidate_source_run_id: null,
    baseline_prepared_snapshot_json: canonicalWorkflowJson(baselineSubject.prepared),
    baseline_prepared_snapshot_digest: prefixedDigest(baselineSubject.prepared),
    candidate_prepared_snapshot_json: canonicalWorkflowJson(candidateSubject.prepared),
    candidate_prepared_snapshot_digest: prefixedDigest(candidateSubject.prepared),
    common_environment_digest: recomputedSeal.commonEnvironmentDigest,
    declared_differences_json: canonicalWorkflowJson(recomputedSeal.declaredDifferences),
  });
  const sealedDestination = new Database(":memory:");
  initializeDaemonDatabase(sealedDestination);
  migrateWorkflowEvaluationOrchestration(sealedDestination);
  migrateWorkflowEvaluationComparisons(sealedDestination);
  migrateWorkflowEvaluationEnvironmentSeals(sealedDestination);
  expect(() =>
    actions(sealedDestination, "sealed-destination").importBackup({ bundle: sealedBundle }),
  ).not.toThrow();
  sealedDestination.close();

  for (const mutate of [
    (copy: typeof sealedBundle) => {
      copy.tables.workflow_evaluation_comparisons[0]!.baseline_prepared_snapshot_json = "{}";
    },
    (copy: typeof sealedBundle) => {
      copy.tables.workflow_evaluation_comparisons[0]!.baseline_prepared_snapshot_digest =
        "sha256:forged";
    },
    (copy: typeof sealedBundle) => {
      copy.tables.workflow_evaluation_comparisons[0]!.common_environment_digest = "sha256:forged";
    },
    (copy: typeof sealedBundle) => {
      copy.tables.workflow_evaluation_comparisons[0]!.declared_differences_json =
        '["profile_model"]';
    },
  ]) {
    const invalid = structuredClone(sealedBundle);
    mutate(invalid);
    const rejected = new Database(":memory:");
    initializeDaemonDatabase(rejected);
    migrateWorkflowEvaluationOrchestration(rejected);
    migrateWorkflowEvaluationComparisons(rejected);
    migrateWorkflowEvaluationEnvironmentSeals(rejected);
    expect(() => actions(rejected, "rejected-seal-host").importBackup({ bundle: invalid })).toThrow(
      /environment seal is invalid/u,
    );
    expect(
      rejected.prepare("SELECT COUNT(*) AS count FROM workflow_evaluation_comparisons").get(),
    ).toEqual({ count: 0 });
    rejected.close();
  }

  const destination = new Database(":memory:");
  initializeDaemonDatabase(destination);
  migrateWorkflowEvaluationOrchestration(destination);
  migrateWorkflowEvaluationComparisons(destination);
  migrateWorkflowEvaluationEnvironmentSeals(destination);
  const destinationActions = actions(destination, "destination-host");
  destinationActions.importBackup({ bundle, mode: "merge" });

  expect(
    destination.prepare("SELECT digest FROM workflow_improvement_source_snapshots").get(),
  ).toEqual({ digest: "sha256:source" });
  expect(
    destination.prepare("SELECT base_draft_revision FROM workflow_improvement_proposals").get(),
  ).toEqual({ base_draft_revision: 3 });
  expect(destination.prepare("SELECT revision FROM workflow_evaluation_cases").get()).toEqual({
    revision: 1,
  });
  expect(
    destination
      .prepare("SELECT executable_digest, case_revision FROM workflow_evaluation_attempts")
      .get(),
  ).toEqual({ executable_digest: "sha256:candidate", case_revision: 1 });
  expect(
    destination.prepare("SELECT evaluation_job_id FROM workflow_evaluation_attempts").get(),
  ).toEqual({ evaluation_job_id: "candidate-job" });
  expect(
    destination
      .prepare(
        `SELECT state, baseline_job_id, candidate_job_id, provenance_state
         FROM workflow_evaluation_comparisons`,
      )
      .get(),
  ).toEqual({
    state: "inconclusive",
    baseline_job_id: "baseline-job",
    candidate_job_id: "candidate-job",
    provenance_state: "restored",
  });
  expect(
    destination
      .prepare("SELECT comparison_subject, state FROM workflow_evaluation_jobs ORDER BY id")
      .all(),
  ).toEqual([
    { comparison_subject: "baseline", state: "completed" },
    { comparison_subject: "candidate", state: "inconclusive" },
  ]);
  expect(destination.prepare("SELECT COUNT(*) AS count FROM workflow_effect_outbox").get()).toEqual(
    {
      count: 0,
    },
  );
  expect(
    destination.prepare("SELECT COUNT(*) AS count FROM workflow_agent_executions").get(),
  ).toEqual({ count: 0 });

  destinationActions.replacePortableState(bundle);
  expect(
    destination.prepare("SELECT COUNT(*) AS count FROM workflow_evaluation_comparisons").get(),
  ).toEqual({ count: 1 });
  expect(
    destination.prepare("SELECT COUNT(*) AS count FROM workflow_evaluation_jobs").get(),
  ).toEqual({
    count: 2,
  });

  source.close();
  destination.close();
});
