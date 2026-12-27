import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type AgentCanvasBackupBundle,
} from "@agent-canvas/shared";
import {
  workflowBranchJoinCanonicalDigest,
  type WorkflowDependencyJoinV4,
  type WorkflowExecutableDocumentV4,
  type WorkflowExecutableStepV4,
} from "../../../shared/src/workflow-branch-join-contract";
import { initializeDaemonDatabase } from "../db/schema";
import { createWorkflowBranchJoinExecutionCoordinator } from "../workflow/branch-join-execution-coordinator";
import { createWorkflowBranchJoinSelectionStore } from "../workflow/branch-join-selection-store";
import { createWorkflowExecutionStore } from "../workflow/execution-store";
import { createBackupActions } from "./actions";

const T0 = "2026-09-09T02:00:00.000Z";
const T1 = "2026-09-09T02:00:01.000Z";
const T2 = "2026-09-09T02:00:02.000Z";
const T3 = "2026-09-09T02:00:03.000Z";
const T4 = "2026-09-09T02:00:04.000Z";
const T5 = "2026-09-09T02:00:05.000Z";
const IMPORTED_AT = "2026-09-09T03:00:00.000Z";

function action(
  id: string,
  dependsOn: WorkflowExecutableStepV4["dependsOn"] = [],
  dependencyJoin: WorkflowDependencyJoinV4 = { kind: "all" },
): Extract<WorkflowExecutableStepV4, { kind: "action" }> {
  return {
    id,
    title: id,
    kind: "action",
    capability: { capabilityId: `test.${id}`, version: 1 },
    dependsOn,
    dependencyJoin,
    inputPorts: [],
    outputPorts: [],
  };
}

function executable(): WorkflowExecutableDocumentV4 {
  const branchGuard = (outcomeId: string) => ({
    stepId: "route",
    availability: {
      kind: "branch_outcome_selected" as const,
      stepId: "route",
      outcomeId,
    },
  });
  return {
    documentSchemaVersion: 4,
    title: "Portable branch and joins",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [{ id: "route", schema: { type: "string", enum: ["docs", "code"] }, required: true }],
    outputs: [],
    steps: [
      {
        id: "route",
        title: "route",
        kind: "branch",
        dependsOn: [],
        dependencyJoin: { kind: "all" },
        inputPorts: [],
        outputPorts: [],
        source: { kind: "workflow_input", inputId: "route" },
        outcomes: [
          { id: "docs", label: "Docs", match: { kind: "equals", value: "docs" } },
          { id: "code", label: "Code", match: { kind: "equals", value: "code" } },
        ],
      },
      {
        ...action("classifier"),
        outputPorts: [
          {
            id: "route",
            schema: { type: "string", enum: ["docs", "code"] },
            required: true,
          },
        ],
      },
      {
        id: "route-output",
        title: "route-output",
        kind: "branch",
        dependsOn: [],
        dependencyJoin: { kind: "all" },
        inputPorts: [],
        outputPorts: [],
        source: { kind: "step_output", stepId: "classifier", outputId: "route" },
        outcomes: [
          { id: "docs", label: "Docs", match: { kind: "equals", value: "docs" } },
          { id: "code", label: "Code", match: { kind: "equals", value: "code" } },
        ],
      },
      action("slow"),
      action("fast"),
      action(
        "first",
        [
          { stepId: "slow", availability: { kind: "always" } },
          { stepId: "fast", availability: { kind: "always" } },
        ],
        { kind: "any", onExhausted: "fail" },
      ),
      action("docs", [branchGuard("docs")]),
      action("unit", [branchGuard("code")]),
      action("security", [branchGuard("code")]),
      action(
        "package",
        [
          { stepId: "docs", availability: { kind: "always" } },
          { stepId: "unit", availability: { kind: "always" } },
          { stepId: "security", availability: { kind: "always" } },
        ],
        {
          kind: "selected",
          selector: { kind: "branch_outcome", stepId: "route" },
          routes: [
            { outcomeId: "docs", predecessorStepIds: ["docs"] },
            { outcomeId: "code", predecessorStepIds: ["unit", "security"] },
          ],
          onSelectedNonSuccess: "fail",
        },
      ),
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

function backupActions(db: Database, hostId: string, at: string) {
  return createBackupActions({
    db,
    localHostId: hostId,
    daemonVersion: "test",
    now: () => at,
    assertLocalWritable: () => {},
  });
}

function insertRun(db: Database, runId: string, document: WorkflowExecutableDocumentV4) {
  const snapshotText = canonicalWorkflowJson(document);
  const digest = workflowExecutableDigest(
    document as unknown as Parameters<typeof workflowExecutableDigest>[0],
  );
  const snapshot = canonicalWorkflowJson({
    workflowId: "workflow-v4",
    version: 1,
    digest,
    sourceDraftRevision: 1,
    executableSnapshot: snapshotText,
    executable: document,
  });
  db.prepare(
    `INSERT INTO workflow_execution_runs
     (id, workflow_id, workflow_version, workflow_digest, status, version_snapshot_json,
      resolved_executions_json, inputs_json, outputs_json, started_by_json, created_at, updated_at)
     VALUES (?, 'workflow-v4', 1, ?, 'running', ?, '{}', '{"route":"code"}', '{}',
       '{"id":"tester","kind":"human"}', ?, ?)`,
  ).run(runId, digest, snapshot, T0, T0);
  const insertStep = db.prepare(
    `INSERT INTO workflow_execution_steps
     (run_id, step_id, ordinal, kind, status, attempt, inputs_json, outputs_json, updated_at)
     VALUES (?, ?, ?, ?, 'pending', 0, '{}', '{}', ?)`,
  );
  document.steps.forEach((step, ordinal) => insertStep.run(runId, step.id, ordinal, step.kind, T0));
}

function populatedBundle(): AgentCanvasBackupBundle {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const document = executable();
  insertRun(db, "run-live", document);
  insertRun(db, "run-cancelled", document);
  let fence = 0;
  const executionStore = createWorkflowExecutionStore({
    db,
    now: () => T5,
    newId: () => `id-${++fence}`,
  });
  const coordinator = createWorkflowBranchJoinExecutionCoordinator({
    db,
    executionStore,
    newFence: () => `selection-${++fence}`,
  });

  expect(coordinator.coordinateStep({ runId: "run-live", stepId: "route", at: T1 })).toEqual(
    expect.objectContaining({ state: "branch_selected", outcomeId: "code" }),
  );
  const succeed = (stepId: string, at: string, outputs: Record<string, unknown> = {}) =>
    db
      .prepare(
        `UPDATE workflow_execution_steps
         SET status = 'succeeded', outputs_json = ?, completed_at = ?, updated_at = ?
         WHERE run_id = 'run-live' AND step_id = ?`,
      )
      .run(canonicalWorkflowJson(outputs), at, at, stepId);
  succeed("classifier", T1, { route: "code" });
  expect(coordinator.coordinateStep({ runId: "run-live", stepId: "route-output", at: T1 })).toEqual(
    expect.objectContaining({ state: "branch_selected", outcomeId: "code" }),
  );
  succeed("fast", T2);
  succeed("slow", T2);
  expect(coordinator.coordinateStep({ runId: "run-live", stepId: "first", at: T3 })).toEqual(
    expect.objectContaining({ state: "ready" }),
  );
  succeed("unit", T4);
  succeed("security", T5);
  expect(coordinator.coordinateStep({ runId: "run-live", stepId: "package", at: T5 })).toEqual(
    expect.objectContaining({ state: "ready" }),
  );

  db.prepare(
    `UPDATE workflow_execution_runs
     SET status = 'cancelled', completed_at = ?, cancelled_at = ?,
         cancellation_reason = 'test', cancelled_by_json = '{"id":"tester","kind":"human"}',
         updated_at = ? WHERE id = 'run-cancelled'`,
  ).run(T5, T5, T5);
  expect(coordinator.coordinateStep({ runId: "run-cancelled", stepId: "route", at: T5 })).toEqual({
    state: "cancelled",
    stepId: "route",
  });
  expect(coordinator.coordinateStep({ runId: "run-cancelled", stepId: "first", at: T5 })).toEqual({
    state: "cancelled",
    stepId: "first",
  });

  const bundle = backupActions(db, "source-host", T5).exportBackup();
  db.close();
  return bundle;
}

function cloneBundle(bundle: AgentCanvasBackupBundle): AgentCanvasBackupBundle {
  return structuredClone(bundle);
}

function resignBranchSource(
  bundle: AgentCanvasBackupBundle,
  branchStepId: string,
  sourceValue: string,
  outcomeId: string,
) {
  const row = bundle.tables.workflow_branch_selections.find(
    (candidate) => candidate.run_id === "run-live" && candidate.branch_step_id === branchStepId,
  )!;
  const payload = JSON.parse(String(row.decision_json)) as {
    sourceValue: unknown;
    sourceValueDigest: string;
    outcomeId: string;
  };
  payload.sourceValue = sourceValue;
  payload.sourceValueDigest = workflowBranchJoinCanonicalDigest(sourceValue);
  payload.outcomeId = outcomeId;
  row.source_value_json = canonicalWorkflowJson(sourceValue);
  row.source_value_digest = payload.sourceValueDigest;
  row.outcome_id = outcomeId;
  row.decision_json = canonicalWorkflowJson(payload);
  row.decision_digest = workflowBranchJoinCanonicalDigest(payload);
}

function expectRejected(bundle: AgentCanvasBackupBundle, pattern: RegExp) {
  const target = new Database(":memory:");
  initializeDaemonDatabase(target);
  expect(() => backupActions(target, "target-host", IMPORTED_AT).importBackup({ bundle })).toThrow(
    pattern,
  );
  target.close();
}

test("portable backup round-trips immutable branch/join history as inert across reopen", () => {
  const bundle = populatedBundle();
  expect(bundle.tables.workflow_step_completion_orders).toHaveLength(7);
  expect(bundle.tables.workflow_branch_selections).toHaveLength(3);
  expect(bundle.tables.workflow_branch_join_decisions).toHaveLength(3);
  const any = bundle.tables.workflow_branch_join_decisions.find(
    (row) => row.run_id === "run-live" && row.join_step_id === "first",
  );
  expect(any).toEqual(expect.objectContaining({ winner_step_id: "fast", durable_order: 4 }));

  const root = mkdtempSync(join(tmpdir(), "agent-canvas-branch-join-backup-"));
  const path = join(root, "target.sqlite");
  try {
    const target = new Database(path);
    initializeDaemonDatabase(target);
    const imported = backupActions(target, "target-host", IMPORTED_AT).importBackup({ bundle });
    expect(imported.tables.workflow_step_completion_orders).toEqual({ imported: 7, skipped: 0 });
    expect(imported.tables.workflow_branch_selections).toEqual({ imported: 3, skipped: 0 });
    expect(imported.tables.workflow_branch_join_decisions).toEqual({ imported: 3, skipped: 0 });
    expect(
      target.prepare("SELECT DISTINCT imported_inert FROM workflow_branch_selections").all(),
    ).toEqual([{ imported_inert: 1 }]);
    expect(
      target.prepare("SELECT DISTINCT imported_inert FROM workflow_branch_join_decisions").all(),
    ).toEqual([{ imported_inert: 1 }]);
    expect(
      target.prepare("SELECT id, status FROM workflow_execution_runs ORDER BY id").all(),
    ).toEqual([
      { id: "run-cancelled", status: "cancelled" },
      { id: "run-live", status: "cancelled" },
    ]);
    expect(
      target
        .prepare(
          `SELECT step_id, status FROM workflow_execution_steps
           WHERE run_id = 'run-live' AND step_id IN ('first', 'package') ORDER BY step_id`,
        )
        .all(),
    ).toEqual([
      { step_id: "first", status: "cancelled" },
      { step_id: "package", status: "cancelled" },
    ]);
    target.close();

    const reopened = new Database(path);
    const inert = createWorkflowBranchJoinSelectionStore({
      db: reopened,
      authoritativeState: {
        readPredecessors: () => {
          throw new Error("inert history must not read readiness");
        },
        readSelector: () => {
          throw new Error("inert history must not read selector state");
        },
        readSelectedJoinRoutes: () => {
          throw new Error("inert history must not read routes");
        },
        readBranchSource: () => {
          throw new Error("inert history must not read branch source");
        },
      },
    });
    expect(inert.getBranchDecision("run-live", "route")).toEqual(
      expect.objectContaining({ state: "inert", sourceDecisionKind: "selected" }),
    );
    expect(inert.getBranchDecision("run-live", "route-output")).toEqual(
      expect.objectContaining({ state: "inert", sourceDecisionKind: "selected" }),
    );
    expect(inert.getDecision("run-live", "first")).toEqual(
      expect.objectContaining({ state: "inert", sourceDecisionKind: "any" }),
    );
    expect(inert.getDecision("run-live", "package")).toEqual(
      expect.objectContaining({ state: "inert", sourceDecisionKind: "selected" }),
    );
    expect(inert.getDecision("run-cancelled", "first")).toEqual(
      expect.objectContaining({ state: "inert", sourceDecisionKind: "cancelled" }),
    );
    const reopenedActions = backupActions(reopened, "target-host", IMPORTED_AT);
    const reexported = reopenedActions.exportBackup();
    reopenedActions.replacePortableState(reexported);
    expect(
      reopened.prepare("SELECT count(*) AS count FROM workflow_branch_join_decisions").get(),
    ).toEqual({ count: 3 });
    reopened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("portable branch/join validation rejects re-sign, status, and completion-order tampering", () => {
  const original = populatedBundle();

  const resigned = cloneBundle(original);
  const any = resigned.tables.workflow_branch_join_decisions.find(
    (row) => row.run_id === "run-live" && row.join_step_id === "first",
  )!;
  const payload = JSON.parse(String(any.decision_json)) as {
    selection: { winnerStepId: string };
  };
  payload.selection.winnerStepId = "slow";
  any.decision_json = canonicalWorkflowJson(payload);
  any.decision_digest = workflowBranchJoinCanonicalDigest(payload);
  expectRejected(resigned, /selection is inconsistent/u);

  const status = cloneBundle(original);
  status.tables.workflow_execution_steps.find(
    (row) => row.run_id === "run-live" && row.step_id === "fast",
  )!.status = "failed";
  expectRejected(status, /completion order disagrees/u);

  const order = cloneBundle(original);
  const fastOrder = order.tables.workflow_step_completion_orders.find(
    (row) => row.run_id === "run-live" && row.step_id === "fast",
  )!;
  const slowOrder = order.tables.workflow_step_completion_orders.find(
    (row) => row.run_id === "run-live" && row.step_id === "slow",
  )!;
  [fastOrder.completion_order, slowOrder.completion_order] = [
    slowOrder.completion_order,
    fastOrder.completion_order,
  ];
  expectRejected(order, /predecessor order is inconsistent/u);
});

test("portable branch selections must match authoritative workflow-input and step-output sources", () => {
  const original = populatedBundle();

  const inputForgery = cloneBundle(original);
  resignBranchSource(inputForgery, "route", "docs", "docs");
  expectRejected(inputForgery, /source audit is inconsistent/u);

  const outputForgery = cloneBundle(original);
  resignBranchSource(outputForgery, "route-output", "docs", "docs");
  expectRejected(outputForgery, /source audit is inconsistent/u);
});

test("portable branch/join validation rejects missing identities and duplicate order", () => {
  const original = populatedBundle();

  const missingRun = cloneBundle(original);
  missingRun.tables.workflow_execution_runs = missingRun.tables.workflow_execution_runs.filter(
    (row) => row.id !== "run-live",
  );
  expectRejected(missingRun, /has no run run-live/u);

  const missingStep = cloneBundle(original);
  missingStep.tables.workflow_execution_steps = missingStep.tables.workflow_execution_steps.filter(
    (row) => !(row.run_id === "run-live" && row.step_id === "fast"),
  );
  expectRejected(missingStep, /has no step run-live\/fast/u);

  const duplicateOrder = cloneBundle(original);
  const orders = duplicateOrder.tables.workflow_step_completion_orders.filter(
    (row) => row.run_id === "run-live",
  );
  orders[1]!.completion_order = orders[0]!.completion_order;
  expectRejected(duplicateOrder, /completion order .* is duplicated/u);
});

test("portable branch/join merge refuses a conflicting immutable identity", () => {
  const bundle = populatedBundle();
  const target = new Database(":memory:");
  initializeDaemonDatabase(target);
  const targetActions = backupActions(target, "target-host", IMPORTED_AT);
  targetActions.importBackup({ bundle });
  target
    .prepare(
      "INSERT OR REPLACE INTO workflow_restore_markers (id, created_at) VALUES ('portable-clean-restore', ?)",
    )
    .run(IMPORTED_AT);
  target
    .prepare(
      "DELETE FROM workflow_branch_selections WHERE run_id = 'run-live' AND branch_step_id = 'route'",
    )
    .run();
  target.prepare("DELETE FROM workflow_restore_markers WHERE id = 'portable-clean-restore'").run();
  const source = bundle.tables.workflow_branch_selections.find(
    (row) => row.run_id === "run-live" && row.branch_step_id === "route",
  )!;
  target
    .prepare(
      `INSERT INTO workflow_branch_selections
     (run_id, branch_step_id, decision_kind, selection_fence, cancellation_fence, outcome_id,
      source_value_json, source_value_digest, decision_json, decision_digest, imported_inert,
      created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'conflicting-digest', 1, ?)`,
    )
    .run(
      source.run_id,
      source.branch_step_id,
      source.decision_kind,
      source.selection_fence,
      source.cancellation_fence,
      source.outcome_id,
      source.source_value_json,
      source.source_value_digest,
      source.decision_json,
      source.created_at,
    );
  expect(() => targetActions.importBackup({ bundle })).toThrow(
    /Backup identity collision in workflow_branch_selections/u,
  );
  target.close();
});
