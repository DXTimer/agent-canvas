import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalWorkflowJson, workflowExecutableDigest } from "@agent-canvas/shared";
import type {
  WorkflowDependencyJoinV4,
  WorkflowExecutableDocumentV4,
  WorkflowExecutableStepV4,
} from "../../../shared/src/workflow-branch-join-contract";
import { initializeDaemonDatabase } from "../db/schema";
import { migrateWorkflowBranchJoinSelection0060 } from "../db/workflow-branch-join-selection-migration";
import { createWorkflowBranchJoinExecutionCoordinator } from "./branch-join-execution-coordinator";
import { createWorkflowExecutionStore } from "./execution-store";

const t0 = "2026-09-09T02:00:00.000Z";
const t1 = "2026-09-09T02:00:01.000Z";
const t2 = "2026-09-09T02:00:02.000Z";

function action(
  id: string,
  dependsOn: WorkflowExecutableStepV4["dependsOn"] = [],
  dependencyJoin: WorkflowDependencyJoinV4 = { kind: "all" },
): WorkflowExecutableStepV4 {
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

function joinDocument(kind: "all" | "any"): WorkflowExecutableDocumentV4 {
  return {
    documentSchemaVersion: 4,
    title: `${kind} join`,
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      action("a"),
      action("b"),
      action(
        "join",
        [
          { stepId: "a", availability: { kind: "always" } },
          { stepId: "b", availability: { kind: "always" } },
        ],
        kind === "all" ? { kind: "all" } : { kind: "any", onExhausted: "fail" },
      ),
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

function selectedDocument(): WorkflowExecutableDocumentV4 {
  const guard = (outcomeId: string) => ({
    stepId: "classify",
    availability: { kind: "branch_outcome_selected" as const, stepId: "classify", outcomeId },
  });
  return {
    documentSchemaVersion: 4,
    title: "selected join",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [{ id: "route", schema: { type: "string", enum: ["docs", "code"] }, required: true }],
    outputs: [],
    steps: [
      {
        id: "classify",
        title: "classify",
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
      action("docs", [guard("docs")]),
      action("unit", [guard("code")]),
      action("security", [guard("code")]),
      action(
        "package",
        [
          { stepId: "docs", availability: { kind: "always" } },
          { stepId: "unit", availability: { kind: "always" } },
          { stepId: "security", availability: { kind: "always" } },
        ],
        {
          kind: "selected",
          selector: { kind: "branch_outcome", stepId: "classify" },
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

function guardedAnyDocument(): WorkflowExecutableDocumentV4 {
  const document = selectedDocument();
  return {
    ...document,
    steps: [
      ...document.steps.slice(0, 4),
      action(
        "package",
        [
          {
            stepId: "docs",
            availability: {
              kind: "branch_outcome_selected",
              stepId: "classify",
              outcomeId: "docs",
            },
          },
          {
            stepId: "unit",
            availability: {
              kind: "branch_outcome_selected",
              stepId: "classify",
              outcomeId: "code",
            },
          },
        ],
        { kind: "any", onExhausted: "fail" },
      ),
    ],
  };
}

function harness(
  document: WorkflowExecutableDocumentV4,
  inputs: Record<string, unknown> = {},
  databasePath = ":memory:",
) {
  const db = new Database(databasePath);
  initializeDaemonDatabase(db);
  migrateWorkflowBranchJoinSelection0060(db);
  const executableSnapshot = canonicalWorkflowJson(document);
  const executableDigest = workflowExecutableDigest(
    document as unknown as Parameters<typeof workflowExecutableDigest>[0],
  );
  const versionSnapshot = {
    workflowId: "workflow-v4",
    version: 1,
    digest: executableDigest,
    sourceDraftRevision: 1,
    executableSnapshot,
    executable: document,
  };
  db.prepare(
    `INSERT INTO workflow_execution_runs
     (id, workflow_id, workflow_version, workflow_digest, status, version_snapshot_json,
      resolved_executions_json, inputs_json, outputs_json, started_by_json, created_at, updated_at)
     VALUES ('run-1', 'workflow-v4', 1, ?, 'running', ?, '{}', ?, '{}', ?, ?, ?)`,
  ).run(
    executableDigest,
    canonicalWorkflowJson(versionSnapshot),
    canonicalWorkflowJson(inputs),
    canonicalWorkflowJson({ kind: "human", id: "tester" }),
    t0,
    t0,
  );
  const insertStep = db.prepare(
    `INSERT INTO workflow_execution_steps
     (run_id, step_id, ordinal, kind, status, attempt, inputs_json, outputs_json, updated_at)
     VALUES ('run-1', ?, ?, ?, 'pending', 0, '{}', '{}', ?)`,
  );
  document.steps.forEach((step, ordinal) => insertStep.run(step.id, ordinal, step.kind, t0));
  let fence = 0;
  const executionStore = createWorkflowExecutionStore({
    db,
    now: () => t2,
    newId: () => `id-${++fence}`,
  });
  const coordinator = createWorkflowBranchJoinExecutionCoordinator({
    db,
    executionStore,
    newFence: () => `fence-${++fence}`,
  });
  const setStep = (
    stepId: string,
    status: string,
    completedAt?: string,
    outputs: Record<string, unknown> = {},
  ) =>
    db
      .prepare(
        `UPDATE workflow_execution_steps
         SET status = ?, outputs_json = ?, completed_at = ?, updated_at = ?
         WHERE run_id = 'run-1' AND step_id = ?`,
      )
      .run(status, canonicalWorkflowJson(outputs), completedAt ?? null, completedAt ?? t2, stepId);
  return { coordinator, db, executionStore, setStep };
}

describe("schema-v4 branch/join execution coordinator", () => {
  test.each(["failed", "skipped", "cancelled", "needs_attention"] as const)(
    "a branch never selects its available input while its ALL prerequisite is %s",
    (status) => {
      const document = selectedDocument();
      document.steps = [
        action("gate"),
        ...document.steps.map((step) =>
          step.id === "classify"
            ? {
                ...step,
                dependsOn: [{ stepId: "gate", availability: { kind: "always" as const } }],
              }
            : step,
        ),
      ];
      const h = harness(document, { route: "code" });
      try {
        h.setStep("gate", status);
        const result = h.coordinator.coordinateStep({ runId: "run-1", stepId: "classify", at: t1 });
        expect(result.state).toBe(status === "needs_attention" ? "needs_attention" : "skipped");
        expect(h.coordinator.selectionStore.getBranchDecision("run-1", "classify")).toBeUndefined();
        if (status === "needs_attention") {
          h.setStep("gate", "succeeded", t2);
          const restarted = createWorkflowBranchJoinExecutionCoordinator({
            db: h.db,
            executionStore: h.executionStore,
            newFence: () => "restarted",
          });
          expect(
            restarted.coordinateStep({ runId: "run-1", stepId: "classify", at: t2 }).state,
          ).toBe("branch_selected");
        }
      } finally {
        h.db.close();
      }
    },
  );

  test("a branch with a genuinely unknown guard remains blocked on repeated recovery", () => {
    const document = selectedDocument();
    const selector = document.steps[0]!;
    document.steps = [
      ...document.steps,
      {
        ...selector,
        id: "guarded-branch",
        dependsOn: [
          {
            stepId: "classify",
            availability: {
              kind: "branch_outcome_selected",
              stepId: "classify",
              outcomeId: "code",
            },
          },
        ],
      },
    ];
    const h = harness(document, { route: "code" });
    try {
      // An incomplete historical branch projection is not authority for any outcome.
      h.setStep("classify", "succeeded", t1);
      for (let attempt = 0; attempt < 2; attempt++) {
        const restarted = createWorkflowBranchJoinExecutionCoordinator({
          db: h.db,
          executionStore: h.executionStore,
          newFence: () => `restart-${attempt}`,
        });
        expect(
          restarted.coordinateStep({ runId: "run-1", stepId: "guarded-branch", at: t2 }).state,
        ).toBe("needs_attention");
        expect(
          restarted.selectionStore.getBranchDecision("run-1", "guarded-branch"),
        ).toBeUndefined();
        expect(
          h.db
            .prepare(
              "SELECT summary FROM workflow_execution_steps WHERE step_id = 'guarded-branch'",
            )
            .get(),
        ).toEqual({ summary: "branch_join_wait:guard_unknown" });
      }
    } finally {
      h.db.close();
    }
  });

  test("resumable attention cannot reactivate an imported inert join decision", () => {
    const h = harness(joinDocument("any"));
    try {
      h.setStep("a", "succeeded", t1);
      h.setStep("join", "needs_attention");
      h.db
        .prepare(
          "UPDATE workflow_execution_steps SET summary = 'branch_join_wait:unknown_completion' WHERE step_id = 'join'",
        )
        .run();
      // Seed inert imported history without weakening the immutable decision triggers.
      h.db
        .prepare(
          `INSERT INTO workflow_branch_join_decisions
        (run_id, join_step_id, decision_kind, selection_fence, winner_step_id, durable_order,
         selected_binding_ids_json, declared_predecessor_ids_json, predecessor_snapshot_json,
         decision_json, decision_digest, imported_inert, created_at)
        VALUES ('run-1', 'join', 'any', 'old-fence', 'a', 1, '[]', '[]', '[]', '{}', 'old-digest', 1, ?)`,
        )
        .run(t1);
      const before = h.db.prepare("SELECT * FROM workflow_branch_join_decisions").all();
      for (let attempt = 0; attempt < 2; attempt++) {
        const restarted = createWorkflowBranchJoinExecutionCoordinator({
          db: h.db,
          executionStore: h.executionStore,
          newFence: () => `restart-${attempt}`,
        });
        expect(restarted.coordinateStep({ runId: "run-1", stepId: "join", at: t2 }).state).toBe(
          "needs_attention",
        );
      }
      expect(h.db.prepare("SELECT * FROM workflow_branch_join_decisions").all()).toEqual(before);
    } finally {
      h.db.close();
    }
  });

  test("persists a branch, skips the inactive path, and selects the exact route across restart", () => {
    const { coordinator, db, executionStore, setStep } = harness(selectedDocument(), {
      route: "code",
    });
    expect(coordinator.coordinateStep({ runId: "run-1", stepId: "classify", at: t0 })).toEqual({
      state: "branch_selected",
      stepId: "classify",
      outcomeId: "code",
      replayed: false,
    });
    expect(coordinator.coordinateStep({ runId: "run-1", stepId: "docs", at: t0 })).toEqual({
      state: "skipped",
      stepId: "docs",
    });
    setStep("unit", "succeeded", t1);
    setStep("security", "succeeded", t2);
    const ready = coordinator.coordinateStep({ runId: "run-1", stepId: "package", at: t2 });
    expect(ready).toEqual({
      state: "ready",
      stepId: "package",
      selectedBindingIds: [],
      replayed: false,
    });
    expect(coordinator.selectionStore.getDecision("run-1", "package")).toEqual(
      expect.objectContaining({
        state: "selected",
        selection: expect.objectContaining({
          selectedOutcomeId: "code",
          selectedPredecessorStepIds: ["unit", "security"],
        }),
      }),
    );
    setStep("docs", "needs_attention");
    const restarted = createWorkflowBranchJoinExecutionCoordinator({
      db,
      executionStore,
      newFence: () => "restart-fence",
    });
    expect(restarted.coordinateStep({ runId: "run-1", stepId: "package", at: t2 })).toEqual({
      state: "ready",
      stepId: "package",
      selectedBindingIds: [],
      replayed: true,
    });
    db.close();
  });

  test("ANY chooses durable completion order rather than authored order and preserves it", () => {
    const { coordinator, db, executionStore, setStep } = harness(joinDocument("any"));
    setStep("b", "succeeded", t1);
    setStep("a", "succeeded", t1);
    expect(
      db
        .prepare(
          "SELECT step_id, completion_order FROM workflow_step_completion_orders WHERE run_id = 'run-1' ORDER BY completion_order",
        )
        .all(),
    ).toEqual([
      { step_id: "b", completion_order: 1 },
      { step_id: "a", completion_order: 2 },
    ]);
    const first = coordinator.coordinateStep({ runId: "run-1", stepId: "join", at: t2 });
    expect(first).toEqual({
      state: "ready",
      stepId: "join",
      selectedBindingIds: [],
      replayed: false,
    });
    expect(coordinator.selectionStore.getDecision("run-1", "join")).toEqual(
      expect.objectContaining({ selection: expect.objectContaining({ winnerStepId: "b" }) }),
    );
    setStep("a", "needs_attention");
    const restarted = createWorkflowBranchJoinExecutionCoordinator({
      db,
      executionStore,
      newFence: () => "restart-fence",
    });
    expect(restarted.coordinateStep({ runId: "run-1", stepId: "join", at: t2 })).toEqual({
      state: "ready",
      stepId: "join",
      selectedBindingIds: [],
      replayed: true,
    });
    db.close();
  });

  test("completion order migration is idempotent, transactional, and durable across reopen", () => {
    const rolledBack = harness(joinDocument("any"));
    migrateWorkflowBranchJoinSelection0060(rolledBack.db);
    rolledBack.db.exec("BEGIN IMMEDIATE");
    rolledBack.setStep("a", "succeeded", t1);
    expect(
      rolledBack.db
        .prepare("SELECT completion_order FROM workflow_step_completion_orders WHERE step_id = 'a'")
        .get(),
    ).toEqual({ completion_order: 1 });
    rolledBack.db.exec("ROLLBACK");
    expect(
      rolledBack.db
        .prepare("SELECT completion_order FROM workflow_step_completion_orders WHERE step_id = 'a'")
        .get(),
    ).toBeNull();
    rolledBack.db.close();

    const directory = mkdtempSync(join(tmpdir(), "workflow-v4-completion-order-"));
    const path = join(directory, "daemon.sqlite");
    try {
      const first = harness(joinDocument("any"), {}, path);
      first.setStep("b", "succeeded", t1);
      first.db.close();
      const reopened = new Database(path);
      migrateWorkflowBranchJoinSelection0060(reopened);
      expect(
        reopened
          .prepare(
            "SELECT step_id, completion_order FROM workflow_step_completion_orders ORDER BY completion_order",
          )
          .all(),
      ).toEqual([{ step_id: "b", completion_order: 1 }]);
      reopened.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("guard resolution prevents ALL and ANY from admitting pending or stale inactive work", () => {
    const selected = harness(selectedDocument(), { route: "code" });
    expect(selected.coordinator.coordinateStep({ runId: "run-1", stepId: "docs", at: t0 })).toEqual(
      { state: "waiting", stepId: "docs" },
    );
    selected.db.close();

    const guardedAny = harness(guardedAnyDocument(), { route: "code" });
    guardedAny.coordinator.coordinateStep({ runId: "run-1", stepId: "classify", at: t0 });
    guardedAny.setStep("docs", "succeeded", t1);
    expect(
      guardedAny.coordinator.coordinateStep({ runId: "run-1", stepId: "package", at: t1 }),
    ).toEqual({ state: "waiting", stepId: "package" });
    expect(guardedAny.coordinator.selectionStore.getDecision("run-1", "package")).toBeUndefined();
    guardedAny.db.close();
  });

  test("rolls a durable ANY winner back when the same-transaction ready commit fails", () => {
    const { coordinator, db, setStep } = harness(joinDocument("any"));
    setStep("a", "succeeded", t1);
    expect(() =>
      coordinator.coordinateStep({
        runId: "run-1",
        stepId: "join",
        at: t1,
        commitReady: () => {
          throw new Error("downstream enqueue failed");
        },
      }),
    ).toThrow("downstream enqueue failed");
    expect(coordinator.selectionStore.getDecision("run-1", "join")).toBeUndefined();
    expect(coordinator.coordinateStep({ runId: "run-1", stepId: "join", at: t1 })).toEqual({
      state: "ready",
      stepId: "join",
      selectedBindingIds: [],
      replayed: false,
    });
    db.close();
  });

  test("ALL waits, then skips on failed input, while unknown completion needs attention", () => {
    const first = harness(joinDocument("all"));
    first.setStep("a", "succeeded", t1);
    expect(first.coordinator.coordinateStep({ runId: "run-1", stepId: "join", at: t1 })).toEqual({
      state: "waiting",
      stepId: "join",
    });
    first.setStep("b", "failed", t2);
    expect(first.coordinator.coordinateStep({ runId: "run-1", stepId: "join", at: t2 })).toEqual({
      state: "skipped",
      stepId: "join",
    });
    first.db.close();

    const second = harness(joinDocument("all"));
    second.setStep("a", "succeeded", t1);
    second.setStep("b", "needs_attention");
    expect(second.coordinator.coordinateStep({ runId: "run-1", stepId: "join", at: t2 })).toEqual({
      state: "needs_attention",
      stepId: "join",
    });
    second.db.close();

    const ready = harness(joinDocument("all"));
    ready.setStep("a", "succeeded", t1);
    ready.setStep("b", "succeeded", t2);
    let committed = false;
    expect(
      ready.coordinator.coordinateStep({
        runId: "run-1",
        stepId: "join",
        at: t2,
        commitReady: () => {
          committed = true;
        },
      }),
    ).toEqual({ state: "ready", stepId: "join", selectedBindingIds: [], replayed: false });
    expect(committed).toBeTrue();
    ready.db.close();
  });

  test("ANY applies its authored terminal policy across failed, skipped, cancelled, and unknown rows", () => {
    for (const terminalStatus of ["failed", "skipped", "cancelled"] as const) {
      const terminal = harness(joinDocument("any"));
      terminal.setStep("a", terminalStatus, t1);
      terminal.setStep("b", "skipped", t2);
      expect(
        terminal.coordinator.coordinateStep({ runId: "run-1", stepId: "join", at: t2 }),
      ).toEqual({ state: "failed", stepId: "join" });
      terminal.db.close();
    }
    const unknown = harness(joinDocument("any"));
    unknown.setStep("a", "needs_attention");
    unknown.setStep("b", "failed", t2);
    expect(unknown.coordinator.coordinateStep({ runId: "run-1", stepId: "join", at: t2 })).toEqual({
      state: "needs_attention",
      stepId: "join",
    });
    unknown.db.close();
  });

  test("durably fences cancellation and skips a branch whose source is unavailable", () => {
    const cancelled = harness(joinDocument("any"));
    cancelled.db
      .prepare(
        `UPDATE workflow_execution_runs
         SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = 'run-1'`,
      )
      .run(t1, t1);
    expect(
      cancelled.coordinator.coordinateStep({ runId: "run-1", stepId: "join", at: t2 }),
    ).toEqual({ state: "cancelled", stepId: "join" });
    expect(cancelled.coordinator.selectionStore.getDecision("run-1", "join")).toEqual(
      expect.objectContaining({ state: "cancelled", cancellationFence: "run-1:cancelled" }),
    );
    cancelled.db.close();

    const selectedBeforeCancellation = harness(joinDocument("any"));
    selectedBeforeCancellation.setStep("a", "succeeded", t1);
    selectedBeforeCancellation.coordinator.coordinateStep({
      runId: "run-1",
      stepId: "join",
      at: t1,
    });
    selectedBeforeCancellation.db
      .prepare(
        `UPDATE workflow_execution_runs
         SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = 'run-1'`,
      )
      .run(t2, t2);
    let committed = false;
    expect(
      selectedBeforeCancellation.coordinator.coordinateStep({
        runId: "run-1",
        stepId: "join",
        at: t2,
        commitReady: () => {
          committed = true;
        },
      }),
    ).toEqual({ state: "cancelled", stepId: "join" });
    expect(committed).toBeFalse();
    selectedBeforeCancellation.db.close();

    const unavailable = harness(selectedDocument());
    expect(
      unavailable.coordinator.coordinateStep({ runId: "run-1", stepId: "classify", at: t1 }),
    ).toEqual({ state: "skipped", stepId: "classify" });
    unavailable.db.close();
  });

  test("rejects mismatched pinned identity and never mutates succeeded or failed runs", () => {
    const identity = harness(joinDocument("any"));
    identity.db
      .prepare("UPDATE workflow_execution_runs SET workflow_digest = 'bogus' WHERE id = 'run-1'")
      .run();
    expect(() =>
      identity.coordinator.coordinateStep({ runId: "run-1", stepId: "join", at: t1 }),
    ).toThrow("snapshot");
    expect(identity.coordinator.selectionStore.getDecision("run-1", "join")).toBeUndefined();
    identity.db.close();

    for (const status of ["failed", "succeeded"] as const) {
      const terminal = harness(selectedDocument(), { route: "code" });
      terminal.db
        .prepare(
          "UPDATE workflow_execution_runs SET status = ?, completed_at = ? WHERE id = 'run-1'",
        )
        .run(status, t1);
      expect(() =>
        terminal.coordinator.coordinateStep({ runId: "run-1", stepId: "classify", at: t2 }),
      ).toThrow(`Terminal ${status}`);
      expect(
        terminal.coordinator.selectionStore.getBranchDecision("run-1", "classify"),
      ).toBeUndefined();
      expect(
        terminal.executionStore.getRun("run-1")?.steps.find((step) => step.stepId === "classify")
          ?.status,
      ).toBe("pending");
      terminal.db.close();
    }
  });
});
