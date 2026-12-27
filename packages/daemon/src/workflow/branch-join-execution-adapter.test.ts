import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalWorkflowJson, workflowExecutableDigest } from "@agent-canvas/shared";
import type {
  WorkflowAvailabilityGuard,
  WorkflowDependencyJoinV4,
  WorkflowExecutableDocumentV4,
  WorkflowExecutableStepV4,
} from "../../../shared/src/workflow-branch-join-contract";
import { initializeDaemonDatabase } from "../db/schema";
import { migrateWorkflowBranchJoinSelection0060 } from "../db/workflow-branch-join-selection-migration";
import {
  createWorkflowBranchJoinExecutionAdapter,
  type WorkflowBranchJoinExecutionAdapterHost,
  type WorkflowBranchJoinReadyCommit,
  type WorkflowBranchJoinRunProjection,
} from "./branch-join-execution-adapter";
import { createWorkflowBranchJoinExecutionCoordinator } from "./branch-join-execution-coordinator";
import { createWorkflowExecutionStore } from "./execution-store";

const t0 = "2026-09-09T04:00:00.000Z";
const t1 = "2026-09-09T04:00:01.000Z";
const t2 = "2026-09-09T04:00:02.000Z";
const textSchema = { type: "string" };

function edge(stepId: string, availability: WorkflowAvailabilityGuard = { kind: "always" }) {
  return { stepId, availability };
}

function action(
  id: string,
  options: {
    dependsOn?: WorkflowExecutableStepV4["dependsOn"];
    dependencyJoin?: WorkflowDependencyJoinV4;
    inputIds?: readonly string[];
    optionalInputIds?: readonly string[];
    outputIds?: readonly string[];
  } = {},
): WorkflowExecutableStepV4 {
  return {
    id,
    title: id,
    kind: "action",
    capability: { capabilityId: `test.${id}`, version: 1 },
    dependsOn: options.dependsOn ?? [],
    dependencyJoin: options.dependencyJoin ?? { kind: "all" },
    inputPorts: (options.inputIds ?? []).map((inputId) => ({
      id: inputId,
      schema: textSchema,
      required: !(options.optionalInputIds ?? []).includes(inputId),
    })),
    outputPorts: (options.outputIds ?? []).map((outputId) => ({
      id: outputId,
      schema: textSchema,
      required: true,
    })),
  };
}

function anyDocument(): WorkflowExecutableDocumentV4 {
  return {
    documentSchemaVersion: 4,
    title: "transactional any",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [{ id: "result", schema: textSchema, required: true }],
    steps: [
      action("a", { outputIds: ["value"] }),
      action("b", { outputIds: ["value"] }),
      action("join", {
        dependsOn: [edge("a"), edge("b")],
        dependencyJoin: { kind: "any", onExhausted: "fail" },
        inputIds: ["winner"],
        outputIds: ["value"],
      }),
    ],
    dataBindings: [
      {
        id: "a-to-join",
        source: { kind: "step_output", stepId: "a", outputId: "value" },
        availability: {
          kind: "join_predecessor_selected",
          stepId: "join",
          predecessorStepId: "a",
        },
        target: { kind: "step_input", stepId: "join", inputId: "winner" },
      },
      {
        id: "b-to-join",
        source: { kind: "step_output", stepId: "b", outputId: "value" },
        availability: {
          kind: "join_predecessor_selected",
          stepId: "join",
          predecessorStepId: "b",
        },
        target: { kind: "step_input", stepId: "join", inputId: "winner" },
      },
      {
        id: "join-result",
        source: { kind: "step_output", stepId: "join", outputId: "value" },
        availability: { kind: "always" },
        target: { kind: "workflow_output", outputId: "result" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

function routedDocument(): WorkflowExecutableDocumentV4 {
  const routeGuard = (outcomeId: string): WorkflowAvailabilityGuard => ({
    kind: "branch_outcome_selected",
    stepId: "classify",
    outcomeId,
  });
  const selectedGuard = (predecessorStepId: string): WorkflowAvailabilityGuard => ({
    kind: "join_predecessor_selected",
    stepId: "package",
    predecessorStepId,
  });
  return {
    documentSchemaVersion: 4,
    title: "branch and selected transaction",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [
      { id: "route", schema: { type: "string", enum: ["docs", "code"] }, required: true },
      { id: "payload", schema: textSchema, required: true },
    ],
    outputs: [{ id: "result", schema: textSchema, required: true }],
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
      action("docs", {
        dependsOn: [edge("classify", routeGuard("docs"))],
        inputIds: ["payload"],
        outputIds: ["value"],
      }),
      action("unit", {
        dependsOn: [edge("classify", routeGuard("code"))],
        inputIds: ["payload"],
        outputIds: ["value"],
      }),
      action("security", {
        dependsOn: [edge("classify", routeGuard("code"))],
        inputIds: ["payload"],
        outputIds: ["value"],
      }),
      action("package", {
        dependsOn: [edge("docs"), edge("unit"), edge("security")],
        dependencyJoin: {
          kind: "selected",
          selector: { kind: "branch_outcome", stepId: "classify" },
          routes: [
            { outcomeId: "docs", predecessorStepIds: ["docs"] },
            { outcomeId: "code", predecessorStepIds: ["unit", "security"] },
          ],
          onSelectedNonSuccess: "fail",
        },
        inputIds: ["docs", "unit", "security"],
        optionalInputIds: ["docs", "unit", "security"],
        outputIds: ["value"],
      }),
    ],
    dataBindings: [
      ...["docs", "unit", "security"].map((stepId) => ({
        id: `payload-to-${stepId}`,
        source: { kind: "workflow_input" as const, inputId: "payload" },
        target: { kind: "step_input" as const, stepId, inputId: "payload" },
      })),
      ...["docs", "unit", "security"].map((stepId) => ({
        id: `${stepId}-to-package`,
        source: { kind: "step_output" as const, stepId, outputId: "value" },
        availability: selectedGuard(stepId),
        target: { kind: "step_input" as const, stepId: "package", inputId: stepId },
      })),
      {
        id: "docs-result",
        source: { kind: "step_output", stepId: "docs", outputId: "value" },
        availability: routeGuard("docs"),
        target: { kind: "workflow_output", outputId: "result" },
      },
      {
        id: "code-result",
        source: { kind: "step_output", stepId: "package", outputId: "value" },
        availability: routeGuard("code"),
        target: { kind: "workflow_output", outputId: "result" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

function attachRuntime(db: Database) {
  let sequence = 0;
  const executionStore = createWorkflowExecutionStore({
    db,
    now: () => t2,
    newId: () => `id-${++sequence}`,
  });
  const coordinator = createWorkflowBranchJoinExecutionCoordinator({
    db,
    executionStore,
    newFence: () => `fence-${++sequence}`,
  });
  return { coordinator, executionStore };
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
  const runtime = attachRuntime(db);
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
  return { db, ...runtime, setStep };
}

function recordingHost(
  outputForStep: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {},
  failStep?: string,
) {
  const ready: WorkflowBranchJoinReadyCommit[] = [];
  const projections: WorkflowBranchJoinRunProjection[] = [];
  const host: WorkflowBranchJoinExecutionAdapterHost = {
    commitReady(input) {
      ready.push(input);
      if (input.ready.stepId === failStep) throw new Error(`host failed ${failStep}`);
      input.transaction.transitionPendingStep({
        stepId: input.ready.stepId,
        status: "succeeded",
        outputs: outputForStep[input.ready.stepId] ?? { value: `${input.ready.stepId}-output` },
        summary: "Committed by test host.",
        at: input.at,
      });
    },
    commitProjection(input) {
      projections.push(input);
    },
  };
  return { host, ready, projections };
}

describe("schema-v4 branch/join execution adapter", () => {
  test("advances branch, ALL, and SELECTED steps to a fixed point with authoritative inputs", () => {
    const { db, coordinator, executionStore } = harness(routedDocument(), {
      route: "code",
      payload: "trusted-payload",
    });
    const recorded = recordingHost({ package: { value: "code-package" } });
    const adapter = createWorkflowBranchJoinExecutionAdapter({
      coordinator,
      host: recorded.host,
    });

    const result = executionStore.withBranchJoinTransaction("run-1", (transaction) =>
      adapter.advanceTransaction(transaction, { at: t1 }),
    );

    expect(result.readyStepIds).toEqual(["unit", "security", "package"]);
    expect(recorded.ready.map(({ ready }) => ready.stepId)).toEqual([
      "unit",
      "security",
      "package",
    ]);
    expect(recorded.ready.find(({ ready }) => ready.stepId === "unit")?.inputs).toEqual({
      payload: "trusted-payload",
    });
    const packageCommit = recorded.ready.find(({ ready }) => ready.stepId === "package");
    expect(packageCommit?.inputs).toEqual({
      unit: "unit-output",
      security: "security-output",
    });
    expect(packageCommit?.consumedBindingIds).toEqual(["unit-to-package", "security-to-package"]);
    expect(packageCommit?.inputs).not.toHaveProperty("docs");
    expect(result.projection).toEqual({
      outputs: { result: "code-package" },
      activeBindingIds: ["code-result"],
      unresolvedBindingIds: [],
    });
    expect(
      executionStore.getRun("run-1")?.steps.map(({ stepId, status }) => ({ stepId, status })),
    ).toEqual([
      { stepId: "classify", status: "succeeded" },
      { stepId: "docs", status: "skipped" },
      { stepId: "unit", status: "succeeded" },
      { stepId: "security", status: "succeeded" },
      { stepId: "package", status: "succeeded" },
    ]);
    db.close();
  });

  test("ignores losing unknown and cancelled candidates once ANY has a durable winner", () => {
    for (const losingStatus of ["needs_attention", "cancelled"] as const) {
      const { db, coordinator, executionStore, setStep } = harness(anyDocument());
      setStep("b", "succeeded", t1, { value: "b-won" });
      setStep("a", losingStatus, losingStatus === "cancelled" ? t2 : undefined, {
        value: "untrusted-a",
      });
      const recorded = recordingHost({ join: { value: "joined-b" } });
      const adapter = createWorkflowBranchJoinExecutionAdapter({
        coordinator,
        host: recorded.host,
      });

      const result = executionStore.withBranchJoinTransaction("run-1", (transaction) =>
        adapter.advanceTransaction(transaction, { at: t2 }),
      );

      expect(recorded.ready).toHaveLength(1);
      expect(recorded.ready[0]?.ready).toEqual({
        state: "ready",
        stepId: "join",
        selectedBindingIds: ["b-to-join"],
        replayed: false,
      });
      expect(recorded.ready[0]?.inputs).toEqual({ winner: "b-won" });
      expect(result.projection.outputs).toEqual({ result: "joined-b" });
      expect(coordinator.selectionStore.getDecision("run-1", "join")).toEqual(
        expect.objectContaining({ selection: expect.objectContaining({ winnerStepId: "b" }) }),
      );
      db.close();
    }
  });

  test("replays one durable ANY decision after restart without duplicating it", () => {
    const directory = mkdtempSync(join(tmpdir(), "workflow-v4-adapter-restart-"));
    const path = join(directory, "daemon.sqlite");
    try {
      const first = harness(anyDocument(), {}, path);
      first.setStep("b", "succeeded", t1, { value: "b-first" });
      first.setStep("a", "succeeded", t1, { value: "a-second" });
      const initial = first.executionStore.withBranchJoinTransaction("run-1", (transaction) =>
        first.coordinator.coordinateTransactionStep(transaction, {
          runId: "run-1",
          stepId: "join",
          at: t1,
        }),
      );
      expect(initial).toEqual({
        state: "ready",
        stepId: "join",
        selectedBindingIds: ["b-to-join"],
        replayed: false,
      });
      first.db.close();

      const reopened = new Database(path);
      migrateWorkflowBranchJoinSelection0060(reopened);
      const runtime = attachRuntime(reopened);
      const recorded = recordingHost({ join: { value: "after-restart" } });
      const adapter = createWorkflowBranchJoinExecutionAdapter({
        coordinator: runtime.coordinator,
        host: recorded.host,
      });
      const replay = runtime.executionStore.withBranchJoinTransaction("run-1", (transaction) =>
        adapter.advanceTransaction(transaction, { at: t2 }),
      );

      expect(replay.results).toContainEqual({
        state: "ready",
        stepId: "join",
        selectedBindingIds: ["b-to-join"],
        replayed: true,
      });
      expect(
        reopened
          .prepare(
            "SELECT COUNT(*) AS count FROM workflow_branch_join_decisions WHERE run_id = 'run-1' AND join_step_id = 'join'",
          )
          .get(),
      ).toEqual({ count: 1 });
      reopened.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("fences branch and join cancellation without exposing readiness", () => {
    const { db, coordinator, executionStore } = harness(routedDocument(), {
      route: "code",
      payload: "payload",
    });
    db.prepare(
      `UPDATE workflow_execution_runs
       SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = 'run-1'`,
    ).run(t1, t1);
    const recorded = recordingHost();
    const adapter = createWorkflowBranchJoinExecutionAdapter({ coordinator, host: recorded.host });

    const cancellation = executionStore.withBranchJoinTransaction("run-1", (transaction) =>
      adapter.cancelTransaction(transaction, { at: t2 }),
    );

    expect(cancellation.fencedStepIds).toEqual(["classify", "package"]);
    expect(recorded.ready).toHaveLength(0);
    expect(coordinator.selectionStore.getBranchDecision("run-1", "classify")).toEqual(
      expect.objectContaining({ state: "cancelled" }),
    );
    expect(coordinator.selectionStore.getDecision("run-1", "package")).toEqual(
      expect.objectContaining({ state: "cancelled" }),
    );
    db.close();
  });

  test("rejects stale or mismatched pinned identity before host commits", () => {
    for (const mutation of [
      (db: Database) =>
        db.prepare("UPDATE workflow_execution_runs SET workflow_digest = 'stale'").run(),
      (db: Database) => {
        const row = db
          .prepare("SELECT version_snapshot_json FROM workflow_execution_runs WHERE id = 'run-1'")
          .get() as { version_snapshot_json: string };
        const snapshot = JSON.parse(row.version_snapshot_json) as Record<string, unknown>;
        const executable = snapshot.executable as Record<string, unknown>;
        executable.title = "forged after signing";
        db.prepare(
          "UPDATE workflow_execution_runs SET version_snapshot_json = ? WHERE id = 'run-1'",
        ).run(canonicalWorkflowJson(snapshot));
      },
    ]) {
      const current = harness(anyDocument());
      mutation(current.db);
      const recorded = recordingHost();
      const adapter = createWorkflowBranchJoinExecutionAdapter({
        coordinator: current.coordinator,
        host: recorded.host,
      });
      expect(() =>
        current.executionStore.withBranchJoinTransaction("run-1", (transaction) =>
          adapter.advanceTransaction(transaction, { at: t1 }),
        ),
      ).toThrow("Pinned schema-v4");
      expect(recorded.ready).toHaveLength(0);
      expect(current.coordinator.selectionStore.getDecision("run-1", "join")).toBeUndefined();
      current.db.close();
    }
  });

  test("rolls the selected decision and host step writes back when a ready commit fails", () => {
    const { db, coordinator, executionStore } = harness(anyDocument());
    const recorded = recordingHost({}, "join");
    const adapter = createWorkflowBranchJoinExecutionAdapter({ coordinator, host: recorded.host });

    expect(() =>
      executionStore.withBranchJoinTransaction("run-1", (transaction) =>
        adapter.advanceTransaction(transaction, { at: t2 }),
      ),
    ).toThrow("host failed join");
    expect(coordinator.selectionStore.getDecision("run-1", "join")).toBeUndefined();
    expect(
      executionStore.getRun("run-1")?.steps.map(({ stepId, status }) => ({ stepId, status })),
    ).toEqual([
      { stepId: "a", status: "pending" },
      { stepId: "b", status: "pending" },
      { stepId: "join", status: "pending" },
    ]);
    expect(recorded.projections).toHaveLength(0);
    db.close();
  });

  test("exposes the direct transaction seam and rejects a transaction for another run", () => {
    const { db, coordinator, executionStore, setStep } = harness(anyDocument());
    setStep("a", "succeeded", t1, { value: "a" });
    setStep("b", "succeeded", t2, { value: "b" });

    executionStore.withBranchJoinTransaction("run-1", (transaction) => {
      expect(() =>
        coordinator.coordinateTransactionStep(transaction, {
          runId: "run-other",
          stepId: "join",
          at: t2,
        }),
      ).toThrow("cannot coordinate run run-other");
      expect(
        coordinator.coordinateTransactionStep(transaction, {
          runId: "run-1",
          stepId: "join",
          at: t2,
          commitReady: (ready) =>
            transaction.transitionPendingStep({
              stepId: ready.stepId,
              status: "succeeded",
              outputs: { value: "direct" },
              at: t2,
            }),
        }),
      ).toEqual({
        state: "ready",
        stepId: "join",
        selectedBindingIds: ["a-to-join"],
        replayed: false,
      });
    });
    expect(
      executionStore.getRun("run-1")?.steps.find(({ stepId }) => stepId === "join")?.status,
    ).toBe("succeeded");
    db.close();
  });
});
