import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { WorkflowBranchStepV4 } from "../../../shared/src/workflow-branch-join-contract";
import { migrateWorkflowBranchJoinSelection0060 } from "../db/workflow-branch-join-selection-migration";
import {
  WorkflowBranchJoinSelectionStoreError,
  createWorkflowBranchJoinSelectionStore,
  type StageWorkflowBranchJoinSelectionInput,
  type WorkflowBranchSourceSnapshot,
  type WorkflowBranchJoinPredecessorSnapshot,
  type WorkflowBranchJoinSelectorSnapshot,
} from "./branch-join-selection-store";

const at = "2026-09-09T03:00:00.000Z";

const branchStep: WorkflowBranchStepV4 = {
  id: "branch",
  kind: "branch" as const,
  title: "Choose route",
  dependsOn: [],
  dependencyJoin: { kind: "all" as const },
  inputPorts: [],
  outputPorts: [],
  source: { kind: "workflow_input" as const, inputId: "mode" },
  outcomes: [
    { id: "code", label: "Code", match: { kind: "equals" as const, value: "code" } },
    { id: "fallback", label: "Fallback", match: { kind: "default" as const } },
  ],
};

function harness() {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(`
    CREATE TABLE workflow_execution_runs (id TEXT PRIMARY KEY);
    CREATE TABLE workflow_execution_steps (
      run_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      status TEXT NOT NULL,
      completed_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (run_id, step_id)
    );
    CREATE TABLE workflow_restore_markers (id TEXT PRIMARY KEY);
    INSERT INTO workflow_execution_runs (id) VALUES ('run-1');
  `);
  migrateWorkflowBranchJoinSelection0060(db);
  let predecessors: WorkflowBranchJoinPredecessorSnapshot[] = [
    { stepId: "a", status: "pending" as const, selectedBindingIds: ["binding-a"] },
    {
      stepId: "b",
      status: "succeeded" as const,
      durableOrder: 4,
      selectedBindingIds: ["binding-b"],
    },
    {
      stepId: "c",
      status: "unknown_completion" as const,
      selectedBindingIds: ["binding-c"],
    },
  ];
  let selector: WorkflowBranchJoinSelectorSnapshot = {
    stepId: "selector",
    status: "succeeded",
    outcomeId: "code",
  };
  let branchSource: WorkflowBranchSourceSnapshot = {
    branchStepId: "branch",
    status: "succeeded",
    value: "code",
  };
  const selectedJoinRoutes = [
    { outcomeId: "docs", predecessorStepIds: ["docs"] },
    { outcomeId: "code", predecessorStepIds: ["unit", "security"] },
  ];
  const authoritativeState = {
    readPredecessors: () => predecessors,
    readSelector: () => selector,
    readSelectedJoinRoutes: () => selectedJoinRoutes,
    readBranchSource: () => branchSource,
  };
  return {
    db,
    authoritativeState,
    setPredecessors: (value: WorkflowBranchJoinPredecessorSnapshot[]) => {
      predecessors = value;
    },
    setSelector: (value: WorkflowBranchJoinSelectorSnapshot) => {
      selector = value;
    },
    setBranchSource: (value: WorkflowBranchSourceSnapshot) => {
      branchSource = value;
    },
    store: createWorkflowBranchJoinSelectionStore({ db, authoritativeState }),
  };
}

function anySelection(
  overrides: Partial<StageWorkflowBranchJoinSelectionInput> = {},
): StageWorkflowBranchJoinSelectionInput {
  return {
    runId: "run-1",
    selection: {
      joinStepId: "join",
      joinKind: "any",
      winnerStepId: "b",
      durableOrder: 4,
      selectedBindingIds: ["binding-b"],
      selectionFence: "selection-fence",
      selectedAt: at,
    },
    declaredPredecessorStepIds: ["a", "b", "c"],
    ...overrides,
  };
}

describe("workflow branch/join selection migration 0060", () => {
  test("creates an exact immutable decision table without registry side effects", () => {
    const { db } = harness();
    const sql = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get("workflow_branch_join_decisions") as { sql: string };
    expect(sql.sql).toContain("decision_kind IN ('any', 'selected', 'cancelled')");
    expect(sql.sql).toContain("PRIMARY KEY (run_id, join_step_id)");
    const branchSql = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get("workflow_branch_selections") as { sql: string };
    expect(branchSql.sql).toContain("PRIMARY KEY (run_id, branch_step_id)");
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
        )
        .get(),
    ).toBeNull();
    db.close();
  });
});

describe("workflow branch/join selection store", () => {
  test("persists the exact ANY winner, full predecessor snapshot, bindings, and fence", () => {
    const { authoritativeState, db, store } = harness();
    const first = store.stageSelection(anySelection());
    if (first.outcome !== "selected") throw new Error("fixture selection was cancelled");
    expect(first).toEqual(
      expect.objectContaining({
        outcome: "selected",
        replayed: false,
        decision: expect.objectContaining({
          state: "selected",
          declaredPredecessorStepIds: ["a", "b", "c"],
          predecessorSnapshot: expect.arrayContaining([
            expect.objectContaining({ stepId: "c", status: "unknown_completion" }),
          ]),
          selection: expect.objectContaining({
            joinKind: "any",
            winnerStepId: "b",
            durableOrder: 4,
            selectedBindingIds: ["binding-b"],
            selectionFence: "selection-fence",
          }),
        }),
      }),
    );

    const restarted = createWorkflowBranchJoinSelectionStore({ db, authoritativeState });
    expect(restarted.getDecision("run-1", "join")).toEqual(first.decision);
    expect(restarted.stageSelection(anySelection())).toEqual({
      outcome: "selected",
      decision: first.decision,
      replayed: true,
    });
    db.close();
  });

  test("rejects a winner that is not the earliest durable successful predecessor", () => {
    const { db, setPredecessors, store } = harness();
    setPredecessors([
      { stepId: "a", status: "succeeded", durableOrder: 2, selectedBindingIds: ["a"] },
      { stepId: "b", status: "succeeded", durableOrder: 4, selectedBindingIds: ["binding-b"] },
      { stepId: "c", status: "failed", selectedBindingIds: [] },
    ]);
    expect(() => store.stageSelection(anySelection())).toThrow(
      "ANY selection does not match the first durable successful predecessor",
    );
    expect(store.getDecision("run-1", "join")).toBeUndefined();
    db.close();
  });

  test("requires an exact candidate universe and exact selected bindings", () => {
    const { db, setPredecessors, store } = harness();
    expect(() =>
      store.stageSelection(
        anySelection({ declaredPredecessorStepIds: ["a", "b", "c", "missing"] }),
      ),
    ).toThrow("exactly cover");
    expect(() =>
      store.stageSelection({
        ...anySelection(),
        selection: {
          ...anySelection().selection,
          joinKind: "any",
          winnerStepId: "b",
          durableOrder: 4,
          selectedBindingIds: ["wrong"],
        },
      }),
    ).toThrow("binding set");
    setPredecessors([
      { stepId: "a", status: "pending", selectedBindingIds: [] },
      { stepId: "b", status: "succeeded", durableOrder: 4, selectedBindingIds: ["binding-b"] },
    ]);
    expect(() => store.stageSelection(anySelection())).toThrow("exactly cover");
    db.close();
  });

  test("persists an exact SELECTED outcome, predecessor set, and binding set", () => {
    const { db, setPredecessors, store } = harness();
    setPredecessors([
      { stepId: "docs", status: "unknown_completion", selectedBindingIds: ["docs-binding"] },
      {
        stepId: "unit",
        status: "succeeded",
        durableOrder: 5,
        selectedBindingIds: ["unit-binding"],
      },
      {
        stepId: "security",
        status: "succeeded",
        durableOrder: 6,
        selectedBindingIds: ["security-binding"],
      },
    ]);
    const result = store.stageSelection({
      runId: "run-1",
      selection: {
        joinStepId: "join",
        joinKind: "selected",
        selectedOutcomeId: "code",
        selectedPredecessorStepIds: ["unit", "security"],
        selectedBindingIds: ["unit-binding", "security-binding"],
        selectionFence: "selected-fence",
        selectedAt: at,
      },
      selectorStepId: "selector",
      declaredPredecessorStepIds: ["docs", "unit", "security"],
    });
    expect(result).toEqual(
      expect.objectContaining({
        outcome: "selected",
        decision: expect.objectContaining({
          selection: expect.objectContaining({
            joinKind: "selected",
            selectedOutcomeId: "code",
            selectedPredecessorStepIds: ["unit", "security"],
            selectedBindingIds: ["unit-binding", "security-binding"],
          }),
          selectedRoutes: [
            { outcomeId: "docs", predecessorStepIds: ["docs"] },
            { outcomeId: "code", predecessorStepIds: ["unit", "security"] },
          ],
        }),
      }),
    );
    db.close();
  });

  test("rejects a successful SELECTED predecessor subset outside the authored outcome route", () => {
    const { db, setPredecessors, store } = harness();
    setPredecessors([
      { stepId: "docs", status: "succeeded", durableOrder: 4, selectedBindingIds: ["docs"] },
      { stepId: "unit", status: "succeeded", durableOrder: 5, selectedBindingIds: ["unit"] },
      {
        stepId: "security",
        status: "succeeded",
        durableOrder: 6,
        selectedBindingIds: ["security"],
      },
    ]);
    expect(() =>
      store.stageSelection({
        runId: "run-1",
        selection: {
          joinStepId: "join",
          joinKind: "selected",
          selectedOutcomeId: "code",
          selectedPredecessorStepIds: ["docs"],
          selectedBindingIds: ["docs"],
          selectionFence: "selected-fence",
          selectedAt: at,
        },
        selectorStepId: "selector",
        declaredPredecessorStepIds: ["docs", "unit", "security"],
      }),
    ).toThrow("exactly match the authoritative selected route");
    expect(store.getDecision("run-1", "join")).toBeUndefined();
    db.close();
  });

  test("cancellation and selection use one immutable compare-and-set fence", () => {
    const { db, store } = harness();
    const cancelled = store.fenceCancellation({
      runId: "run-1",
      joinStepId: "join",
      cancellationFence: "cancel-fence",
      cancelledAt: at,
    });
    if (cancelled.outcome !== "cancelled") throw new Error("fixture cancellation lost");
    expect(cancelled).toEqual(expect.objectContaining({ outcome: "cancelled", replayed: false }));
    expect(store.stageSelection(anySelection()).outcome).toBe("cancelled");
    expect(
      store.fenceCancellation({
        runId: "run-1",
        joinStepId: "join",
        cancellationFence: "cancel-fence",
        cancelledAt: at,
      }),
    ).toEqual({ ...cancelled, replayed: true });
    expect(() =>
      store.fenceCancellation({
        runId: "run-1",
        joinStepId: "join",
        cancellationFence: "different",
        cancelledAt: at,
      }),
    ).toThrow("different immutable branch/join cancellation");
    db.close();
  });

  test("a prior selection wins a later cancellation and immutable rows reject mutation", () => {
    const { db, store } = harness();
    const selected = store.stageSelection(anySelection());
    if (selected.outcome !== "selected") throw new Error("fixture selection was cancelled");
    expect(
      store.fenceCancellation({
        runId: "run-1",
        joinStepId: "join",
        cancellationFence: "late-cancel",
        cancelledAt: at,
      }),
    ).toEqual({ outcome: "already_selected", decision: selected.decision });
    expect(() =>
      db
        .prepare(
          "UPDATE workflow_branch_join_decisions SET decision_digest = 'changed' WHERE run_id = 'run-1'",
        )
        .run(),
    ).toThrow("immutable");
    db.close();
  });

  test("participates in the caller transaction so readiness rollback also removes selection", () => {
    const { db, store } = harness();
    db.exec("BEGIN IMMEDIATE");
    store.stageSelection(anySelection());
    db.exec("ROLLBACK");
    expect(store.getDecision("run-1", "join")).toBeUndefined();
    db.close();
  });

  test("surfaces same-join conflicting retries as a typed conflict", () => {
    const { db, store } = harness();
    store.stageSelection(anySelection());
    expect(() =>
      store.stageSelection({
        ...anySelection(),
        selection: { ...anySelection().selection, selectionFence: "different" },
      }),
    ).toThrow(WorkflowBranchJoinSelectionStoreError);
    try {
      store.stageSelection({
        ...anySelection(),
        selection: { ...anySelection().selection, selectionFence: "different" },
      });
    } catch (error) {
      expect(error).toEqual(expect.objectContaining({ code: "conflict" }));
    }
    db.close();
  });

  test("persists an authoritative branch outcome and replays it across restart", () => {
    const { authoritativeState, db, setBranchSource, store } = harness();
    const first = store.stageBranchSelection({
      runId: "run-1",
      branchStep,
      outcomeId: "code",
      selectionFence: "branch-fence",
      selectedAt: at,
    });
    expect(first).toEqual(
      expect.objectContaining({
        outcome: "selected",
        replayed: false,
        decision: expect.objectContaining({
          state: "selected",
          outcomeId: "code",
          sourceValue: "code",
          selectionFence: "branch-fence",
        }),
      }),
    );
    setBranchSource({ branchStepId: "branch", status: "succeeded", value: "other" });
    const restarted = createWorkflowBranchJoinSelectionStore({ db, authoritativeState });
    expect(restarted.getBranchDecision("run-1", "branch")).toEqual(first.decision);
    db.close();
  });

  test("rejects caller-selected branch outcomes that disagree with authoritative source state", () => {
    const { db, store } = harness();
    expect(() =>
      store.stageBranchSelection({
        runId: "run-1",
        branchStep,
        outcomeId: "fallback",
        selectionFence: "branch-fence",
        selectedAt: at,
      }),
    ).toThrow("does not match the authoritative source value");
    expect(store.getBranchDecision("run-1", "branch")).toBeUndefined();
    db.close();
  });

  test("branch cancellation fences late selection and a prior selection wins late cancellation", () => {
    const firstHarness = harness();
    const cancelled = firstHarness.store.fenceBranchCancellation({
      runId: "run-1",
      branchStepId: "branch",
      cancellationFence: "cancel-branch",
      cancelledAt: at,
    });
    expect(cancelled.outcome).toBe("cancelled");
    expect(
      firstHarness.store.stageBranchSelection({
        runId: "run-1",
        branchStep,
        outcomeId: "code",
        selectionFence: "late",
        selectedAt: at,
      }).outcome,
    ).toBe("cancelled");
    firstHarness.db.close();

    const secondHarness = harness();
    const selected = secondHarness.store.stageBranchSelection({
      runId: "run-1",
      branchStep,
      outcomeId: "code",
      selectionFence: "first",
      selectedAt: at,
    });
    if (selected.outcome !== "selected") throw new Error("fixture selection was cancelled");
    expect(
      secondHarness.store.fenceBranchCancellation({
        runId: "run-1",
        branchStepId: "branch",
        cancellationFence: "late-cancel",
        cancelledAt: at,
      }),
    ).toEqual({ outcome: "already_selected", decision: selected.decision });
    secondHarness.db.close();
  });

  test("imported decisions remain inert and immutable", () => {
    const { db, store } = harness();
    db.prepare(
      `INSERT INTO workflow_branch_join_decisions
       (run_id, join_step_id, decision_kind, selection_fence, winner_step_id, durable_order,
        selected_binding_ids_json, declared_predecessor_ids_json, predecessor_snapshot_json,
        decision_json, decision_digest, imported_inert, created_at)
       VALUES (?, ?, 'any', ?, ?, ?, '[]', '[]', '[]', '{}', ?, 1, ?)`,
    ).run("run-1", "imported", "old-fence", "old-winner", 1, "old-digest", at);
    expect(store.getDecision("run-1", "imported")).toEqual({
      state: "inert",
      runId: "run-1",
      joinStepId: "imported",
      sourceDecisionKind: "any",
      decisionDigest: "old-digest",
    });
    expect(() =>
      store.fenceCancellation({
        runId: "run-1",
        joinStepId: "imported",
        cancellationFence: "new",
        cancelledAt: at,
      }),
    ).toThrow("imported inert");
    expect(() =>
      db
        .prepare(
          "UPDATE workflow_branch_join_decisions SET imported_inert = 0 WHERE join_step_id = 'imported'",
        )
        .run(),
    ).toThrow("immutable");
    db.close();
  });

  test("rejects noncanonical timestamps and corrupt persisted JSON", () => {
    const { db, store } = harness();
    expect(() =>
      store.stageSelection({
        ...anySelection(),
        selection: { ...anySelection().selection, selectedAt: "2026-09-09T03:00:00Z" },
      }),
    ).toThrow("Selection timestamp is invalid");
    db.prepare(
      `INSERT INTO workflow_branch_join_decisions
       (run_id, join_step_id, decision_kind, cancellation_fence, selected_binding_ids_json,
        declared_predecessor_ids_json, predecessor_snapshot_json, decision_json, decision_digest,
        created_at)
       VALUES (?, ?, 'cancelled', ?, '[]', '[]', '[]', ?, ?, ?)`,
    ).run(
      "run-1",
      "corrupt",
      "cancel",
      JSON.stringify({
        state: "cancelled",
        runId: "run-1",
        joinStepId: "corrupt",
        cancellationFence: "cancel",
        cancelledAt: at,
        unexpected: true,
      }),
      "not-trusted",
      at,
    );
    expect(() => store.getDecision("run-1", "corrupt")).toThrow(
      WorkflowBranchJoinSelectionStoreError,
    );
    try {
      store.getDecision("run-1", "corrupt");
    } catch (error) {
      expect(error).toEqual(expect.objectContaining({ code: "corrupt" }));
    }
    db.close();
  });
});
