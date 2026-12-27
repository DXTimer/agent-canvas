import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { WorkflowBranchStepV4 } from "../../../shared/src/workflow-branch-join-contract";
import { migrateWorkflowBranchJoinSelection0060 } from "../db/workflow-branch-join-selection-migration";
import { createWorkflowBranchJoinRuntime } from "./branch-join-runtime";
import {
  createWorkflowBranchJoinSelectionStore,
  type WorkflowBranchSourceSnapshot,
  type WorkflowBranchJoinPredecessorSnapshot,
  type WorkflowBranchJoinSelectorSnapshot,
} from "./branch-join-selection-store";

const selectedAt = "2026-09-09T03:00:00.000Z";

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
  let predecessors: WorkflowBranchJoinPredecessorSnapshot[] = [];
  let selector: WorkflowBranchJoinSelectorSnapshot = {
    stepId: "selector",
    status: "pending",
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
  const store = createWorkflowBranchJoinSelectionStore({ db, authoritativeState });
  return {
    authoritativeState,
    db,
    setPredecessors: (value: WorkflowBranchJoinPredecessorSnapshot[]) => {
      predecessors = value;
    },
    setSelector: (value: WorkflowBranchJoinSelectorSnapshot) => {
      selector = value;
    },
    setBranchSource: (value: WorkflowBranchSourceSnapshot) => {
      branchSource = value;
    },
    store,
    runtime: createWorkflowBranchJoinRuntime({ store }),
  };
}

describe("workflow branch/join runtime adapter", () => {
  test("commits the first durable ANY winner before returning ready without priority waiting", () => {
    const { db, setPredecessors, store, runtime } = harness();
    setPredecessors([
      { stepId: "authored-first", status: "pending", selectedBindingIds: [] },
      {
        stepId: "finished-second",
        status: "succeeded",
        durableOrder: 4,
        selectedBindingIds: ["binding-b"],
      },
      {
        stepId: "finished-third",
        status: "succeeded",
        durableOrder: 8,
        selectedBindingIds: ["binding-c"],
      },
    ]);
    const result = runtime.evaluateAnyJoin({
      runId: "run-1",
      joinStepId: "join",
      predecessorStepIds: ["authored-first", "finished-second", "finished-third"],
      onExhausted: "fail",
      selectionFence: "selection-fence",
      selectedAt,
      cancellation: { fenced: false as const },
    });
    expect(result).toEqual(
      expect.objectContaining({
        state: "ready",
        replayed: false,
        decision: expect.objectContaining({
          selection: expect.objectContaining({ winnerStepId: "finished-second" }),
        }),
      }),
    );
    expect(store.getDecision("run-1", "join")).toEqual(
      result.state === "ready" ? result.decision : undefined,
    );
    db.close();
  });

  test("restart preserves the committed ANY winner despite a losing unknown", () => {
    const { authoritativeState, db, setPredecessors, store, runtime } = harness();
    setPredecessors([
      { stepId: "a", status: "succeeded", durableOrder: 2, selectedBindingIds: ["a"] },
      { stepId: "b", status: "pending", selectedBindingIds: ["b"] },
    ]);
    const input = {
      runId: "run-1",
      joinStepId: "join",
      predecessorStepIds: ["a", "b"],
      onExhausted: "fail" as const,
      selectionFence: "selection-fence",
      selectedAt,
      cancellation: { fenced: false as const },
    };
    const first = runtime.evaluateAnyJoin(input);
    const restarted = createWorkflowBranchJoinRuntime({
      store: createWorkflowBranchJoinSelectionStore({ db, authoritativeState }),
    });
    setPredecessors([
      { stepId: "a", status: "unknown_completion", selectedBindingIds: ["changed"] },
      { stepId: "b", status: "unknown_completion", selectedBindingIds: ["changed"] },
    ]);
    const replay = restarted.evaluateAnyJoin({
      ...input,
      selectionFence: "ignored-after-selection",
    });
    expect(first.state).toBe("ready");
    expect(replay).toEqual(
      expect.objectContaining({
        state: "ready",
        replayed: true,
        decision: first.state === "ready" ? first.decision : undefined,
      }),
    );
    expect(store.getDecision("run-1", "join")).toEqual(
      first.state === "ready" ? first.decision : undefined,
    );
    db.close();
  });

  test("unknown completion pauses attention only when no winner was committed", () => {
    const { db, setPredecessors, store, runtime } = harness();
    setPredecessors([
      { stepId: "a", status: "unknown_completion", selectedBindingIds: [] },
      { stepId: "b", status: "failed", selectedBindingIds: [] },
    ]);
    expect(
      runtime.evaluateAnyJoin({
        runId: "run-1",
        joinStepId: "join",
        predecessorStepIds: ["a", "b"],
        onExhausted: "fail",
        selectionFence: "selection-fence",
        selectedAt,
        cancellation: { fenced: false },
      }),
    ).toEqual({ state: "needs_attention", reason: "unknown_completion" });
    expect(store.getDecision("run-1", "join")).toBeUndefined();
    db.close();
  });

  test("a durable cancellation fence rejects a late ANY success", () => {
    const { db, setPredecessors, store, runtime } = harness();
    setPredecessors([
      { stepId: "late", status: "succeeded", durableOrder: 9, selectedBindingIds: ["late"] },
    ]);
    runtime.fenceCancellation({
      runId: "run-1",
      joinStepId: "join",
      cancellationFence: "cancel-fence",
      cancelledAt: selectedAt,
    });
    const result = runtime.evaluateAnyJoin({
      runId: "run-1",
      joinStepId: "join",
      predecessorStepIds: ["late"],
      onExhausted: "fail",
      selectionFence: "late-selection",
      selectedAt,
      cancellation: { fenced: false },
    });
    expect(result).toEqual(expect.objectContaining({ state: "cancelled" }));
    expect(store.getDecision("run-1", "join")).toEqual(
      expect.objectContaining({ state: "cancelled", cancellationFence: "cancel-fence" }),
    );
    db.close();
  });

  test("SELECTED persists only the chosen route and ignores an unrelated losing unknown", () => {
    const { db, setPredecessors, setSelector, runtime } = harness();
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
    setSelector({ stepId: "selector", status: "succeeded", outcomeId: "code" });
    const result = runtime.evaluateSelectedJoin({
      runId: "run-1",
      joinStepId: "join",
      predecessorStepIds: ["docs", "unit", "security"],
      selectorStepId: "selector",
      routes: [
        { outcomeId: "docs", predecessorStepIds: ["docs"] },
        { outcomeId: "code", predecessorStepIds: ["unit", "security"] },
      ],
      onSelectedNonSuccess: "fail",
      selectionFence: "selected-fence",
      selectedAt,
      cancellation: { fenced: false },
    });
    expect(result).toEqual(
      expect.objectContaining({
        state: "ready",
        decision: expect.objectContaining({
          selection: expect.objectContaining({
            selectedOutcomeId: "code",
            selectedPredecessorStepIds: ["unit", "security"],
            selectedBindingIds: ["unit-binding", "security-binding"],
          }),
        }),
      }),
    );
    db.close();
  });

  test("SELECTED fails closed on incomplete membership and applies explicit non-success policy", () => {
    const { db, setPredecessors, setSelector, store, runtime } = harness();
    setSelector({ stepId: "selector", status: "succeeded", outcomeId: "docs" });
    const common = {
      runId: "run-1",
      joinStepId: "join",
      predecessorStepIds: ["docs", "code"],
      selectorStepId: "selector",
      routes: [
        { outcomeId: "docs", predecessorStepIds: ["docs"] },
        { outcomeId: "code", predecessorStepIds: ["code"] },
      ],
      onSelectedNonSuccess: "skip" as const,
      selectionFence: "selected-fence",
      selectedAt,
      cancellation: { fenced: false as const },
    };
    setPredecessors([{ stepId: "docs", status: "failed", selectedBindingIds: [] }]);
    expect(runtime.evaluateSelectedJoin(common)).toEqual(
      expect.objectContaining({
        state: "invalid",
        reason: expect.stringContaining("exactly cover"),
      }),
    );
    setPredecessors([
      { stepId: "docs", status: "failed", selectedBindingIds: [] },
      { stepId: "code", status: "succeeded", durableOrder: 2, selectedBindingIds: ["ignored"] },
    ]);
    expect(runtime.evaluateSelectedJoin(common)).toEqual({ state: "exhausted", outcome: "skip" });
    expect(store.getDecision("run-1", "join")).toBeUndefined();
    db.close();
  });

  test("SELECTED rejects caller routing that differs from the authoritative pinned contract", () => {
    const { db, setPredecessors, setSelector, store, runtime } = harness();
    setSelector({ stepId: "selector", status: "succeeded", outcomeId: "code" });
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
    expect(
      runtime.evaluateSelectedJoin({
        runId: "run-1",
        joinStepId: "join",
        predecessorStepIds: ["docs", "unit", "security"],
        selectorStepId: "selector",
        routes: [{ outcomeId: "code", predecessorStepIds: ["docs"] }],
        onSelectedNonSuccess: "fail",
        selectionFence: "selected-fence",
        selectedAt,
        cancellation: { fenced: false },
      }),
    ).toEqual({
      state: "invalid",
      reason:
        "SELECTED selection must exactly match the authoritative selected route and binding set.",
    });
    expect(store.getDecision("run-1", "join")).toBeUndefined();
    db.close();
  });

  test("shares the caller transaction so a readiness failure rolls back the selection", () => {
    const { db, setPredecessors, store, runtime } = harness();
    setPredecessors([
      { stepId: "a", status: "succeeded", durableOrder: 1, selectedBindingIds: ["a"] },
    ]);
    db.exec("BEGIN IMMEDIATE");
    const result = runtime.evaluateAnyJoin({
      runId: "run-1",
      joinStepId: "join",
      predecessorStepIds: ["a"],
      onExhausted: "fail",
      selectionFence: "selection-fence",
      selectedAt,
      cancellation: { fenced: false },
    });
    expect(result.state).toBe("ready");
    db.exec("ROLLBACK");
    expect(store.getDecision("run-1", "join")).toBeUndefined();
    db.close();
  });

  test("persists a branch selection before exposing the selected route and replays it", () => {
    const { authoritativeState, db, setBranchSource, store, runtime } = harness();
    const input = {
      runId: "run-1",
      branchStep,
      selectionFence: "branch-fence",
      selectedAt,
      cancellation: { fenced: false as const },
    };
    const first = runtime.evaluateBranch(input);
    expect(first).toEqual(
      expect.objectContaining({
        state: "selected",
        outcomeId: "code",
        replayed: false,
      }),
    );
    expect(store.getBranchDecision("run-1", "branch")).toEqual(
      first.state === "selected" ? first.decision : undefined,
    );
    setBranchSource({ branchStepId: "branch", status: "unknown_completion" });
    const restarted = createWorkflowBranchJoinRuntime({
      store: createWorkflowBranchJoinSelectionStore({ db, authoritativeState }),
    });
    expect(restarted.evaluateBranch({ ...input, selectionFence: "ignored" })).toEqual(
      expect.objectContaining({
        state: "selected",
        outcomeId: "code",
        replayed: true,
        decision: first.state === "selected" ? first.decision : undefined,
      }),
    );
    db.close();
  });

  test("branch runtime derives from authoritative state and fails closed before persistence", () => {
    const { db, setBranchSource, store, runtime } = harness();
    setBranchSource({ branchStepId: "branch", status: "pending" });
    expect(
      runtime.evaluateBranch({
        runId: "run-1",
        branchStep,
        selectionFence: "branch-fence",
        selectedAt,
        cancellation: { fenced: false },
      }),
    ).toEqual({ state: "waiting" });
    setBranchSource({ branchStepId: "branch", status: "unknown_completion" });
    expect(
      runtime.evaluateBranch({
        runId: "run-1",
        branchStep,
        selectionFence: "branch-fence",
        selectedAt,
        cancellation: { fenced: false },
      }),
    ).toEqual({ state: "needs_attention", reason: "unknown_completion" });
    setBranchSource({ branchStepId: "branch", status: "failed" });
    expect(
      runtime.evaluateBranch({
        runId: "run-1",
        branchStep,
        selectionFence: "branch-fence",
        selectedAt,
        cancellation: { fenced: false },
      }),
    ).toEqual({ state: "unavailable", sourceStatus: "failed" });
    expect(store.getBranchDecision("run-1", "branch")).toBeUndefined();
    db.close();
  });

  test("revalidates authoritative branch state at the persistence boundary", () => {
    const { authoritativeState, db, store, runtime } = harness();
    let reads = 0;
    authoritativeState.readBranchSource = () => {
      reads += 1;
      return reads === 1
        ? { branchStepId: "branch", status: "succeeded" as const, value: "code" }
        : { branchStepId: "branch", status: "succeeded" as const, value: "other" };
    };
    expect(
      runtime.evaluateBranch({
        runId: "run-1",
        branchStep,
        selectionFence: "branch-fence",
        selectedAt,
        cancellation: { fenced: false },
      }),
    ).toEqual({
      state: "invalid",
      reason: "Branch outcome does not match the authoritative source value.",
    });
    expect(reads).toBe(2);
    expect(store.getBranchDecision("run-1", "branch")).toBeUndefined();
    db.close();
  });

  test("inline cancellation is durably fenced before branch or join evaluation", () => {
    const { db, setPredecessors, store, runtime } = harness();
    setPredecessors([
      { stepId: "a", status: "succeeded", durableOrder: 1, selectedBindingIds: ["a"] },
    ]);
    expect(
      runtime.evaluateAnyJoin({
        runId: "run-1",
        joinStepId: "join",
        predecessorStepIds: ["a"],
        onExhausted: "fail",
        selectionFence: "selection",
        selectedAt,
        cancellation: {
          fenced: true,
          cancellationFence: "cancel-join",
          cancelledAt: selectedAt,
        },
      }),
    ).toEqual(expect.objectContaining({ state: "cancelled" }));
    expect(
      runtime.evaluateBranch({
        runId: "run-1",
        branchStep,
        selectionFence: "selection",
        selectedAt,
        cancellation: {
          fenced: true,
          cancellationFence: "cancel-branch",
          cancelledAt: selectedAt,
        },
      }),
    ).toEqual(expect.objectContaining({ state: "cancelled" }));
    expect(store.getDecision("run-1", "join")).toEqual(
      expect.objectContaining({ state: "cancelled", cancellationFence: "cancel-join" }),
    );
    expect(store.getBranchDecision("run-1", "branch")).toEqual(
      expect.objectContaining({ state: "cancelled", cancellationFence: "cancel-branch" }),
    );
    db.close();
  });
});
