import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeDaemonDatabase } from "./schema";
import {
  migrateWorkflowEvaluationComparisons,
  migrateWorkflowEvaluationEnvironmentSeals,
  migrateWorkflowEvaluationOrchestration,
  migrateWorkflowEvaluationReceiptHardening,
} from "./schema-migrations";

test("0048 adds immutable candidate snapshots and durable evaluation orchestration", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  migrateWorkflowEvaluationOrchestration(db);
  migrateWorkflowEvaluationOrchestration(db);

  const columns = (table: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
  expect(columns("workflow_improvement_proposals")).toContain("proposed_executable_json");
  expect(columns("workflow_evaluation_attempts")).toEqual(
    expect.arrayContaining([
      "evaluator_id",
      "evaluator_version",
      "observation_digest",
      "evaluator_result_digest",
    ]),
  );
  expect(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get("workflow_evaluation_jobs"),
  ).toEqual({ name: "workflow_evaluation_jobs" });
  db.exec(`
    INSERT INTO workflow_evaluation_jobs
      (id, idempotency_key, request_digest, proposal_id, executable_digest, case_id,
       case_revision, mode, state, evaluator_id, evaluator_version, run_id,
       candidate_executable_json, candidate_executable_digest, inputs_digest, limitations_json,
       created_by_json, created_at, updated_at, completed_at)
    VALUES
      ('job-1', 'key-1', 'sha256:request', 'proposal-1', 'sha256:executable', 'case-1',
       1, 'recorded_replay', 'completed', 'workflow-output-assertions', 1, 'run-1',
       '{}', 'sha256:executable', 'sha256:inputs', '[]', '{}',
       '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z',
       '2026-09-09T00:00:00.000Z');
  `);
  expect(() =>
    db.prepare("UPDATE workflow_evaluation_jobs SET state = 'failed' WHERE id = 'job-1'").run(),
  ).toThrow(/terminal workflow evaluation jobs are immutable/u);
  expect(() => db.prepare("DELETE FROM workflow_evaluation_jobs WHERE id = 'job-1'").run()).toThrow(
    /permanent outside a portable restore/u,
  );
  db.close();
});

test("0055 adds immutable per-subject environment seal storage", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  migrateWorkflowEvaluationOrchestration(db);
  migrateWorkflowEvaluationComparisons(db);
  migrateWorkflowEvaluationEnvironmentSeals(db);
  migrateWorkflowEvaluationEnvironmentSeals(db);
  const columns = db.prepare("PRAGMA table_info(workflow_evaluation_comparisons)").all() as Array<{
    name: string;
  }>;
  expect(columns.map((column) => column.name)).toEqual(
    expect.arrayContaining([
      "baseline_prepared_snapshot_json",
      "baseline_prepared_snapshot_digest",
      "candidate_prepared_snapshot_json",
      "candidate_prepared_snapshot_digest",
      "common_environment_digest",
      "declared_differences_json",
    ]),
  );
  db.close();
});

test("0050 adds a unique durable job link for canonical evaluator receipts", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  migrateWorkflowEvaluationOrchestration(db);
  migrateWorkflowEvaluationReceiptHardening(db);
  migrateWorkflowEvaluationReceiptHardening(db);

  const columns = db.prepare("PRAGMA table_info(workflow_evaluation_attempts)").all() as Array<{
    name: string;
  }>;
  expect(columns.map((column) => column.name)).toContain("evaluation_job_id");
  expect(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get("idx_workflow_evaluation_attempts_job"),
  ).toEqual({ name: "idx_workflow_evaluation_attempts_job" });
  db.close();
});

test("0053 reserves exact proposal snapshots and durable paired evaluation comparisons", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  migrateWorkflowEvaluationOrchestration(db);
  migrateWorkflowEvaluationComparisons(db);
  migrateWorkflowEvaluationComparisons(db);

  const columns = (table: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
  expect(columns("workflow_improvement_proposals")).toEqual(
    expect.arrayContaining(["base_draft_executable_json", "base_draft_executable_digest"]),
  );
  expect(columns("workflow_evaluation_jobs")).toEqual(
    expect.arrayContaining(["comparison_id", "comparison_subject", "subject_version"]),
  );
  expect(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get("workflow_evaluation_comparisons"),
  ).toEqual({ name: "workflow_evaluation_comparisons" });
  db.exec(`
    INSERT INTO workflow_evaluation_comparisons
      (id, idempotency_key, request_digest, workflow_id, proposal_id,
       baseline_executable_digest, candidate_executable_digest, case_id, case_revision,
       inputs_digest, evaluator_id, evaluator_version, mode, baseline_job_id, candidate_job_id,
       state, limitations_json, created_by_json, created_at, updated_at, completed_at,
       provenance_state)
    VALUES
      ('comparison-1', 'comparison-key-1', 'sha256:request', 'workflow-1', 'proposal-1',
       'sha256:baseline', 'sha256:candidate', 'case-1', 1, 'sha256:inputs',
       'workflow-output-assertions', 1, 'recorded_replay', 'baseline-job', 'candidate-job',
       'completed', '[]', '{}', '2026-09-09T00:00:00.000Z',
       '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z', 'computed');
  `);
  expect(() =>
    db
      .prepare("UPDATE workflow_evaluation_comparisons SET state = 'failed' WHERE id = ?")
      .run("comparison-1"),
  ).toThrow(/terminal workflow evaluation comparisons are immutable/u);
  expect(() =>
    db.prepare("DELETE FROM workflow_evaluation_comparisons WHERE id = ?").run("comparison-1"),
  ).toThrow(/permanent outside a portable restore/u);
  db.prepare(
    "INSERT INTO workflow_restore_markers (id, created_at) VALUES ('portable-clean-restore', ?)",
  ).run("2026-09-09T00:00:00.000Z");
  expect(
    db.prepare("DELETE FROM workflow_evaluation_comparisons WHERE id = ?").run("comparison-1")
      .changes,
  ).toBe(1);
  db.close();
});
