import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  canonicalWorkflowJson,
  workflowExecutableDigest,
  type WorkflowActor,
  type WorkflowExecutableDocument,
  type WorkflowExecutionVersionSnapshot,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createWorkflowExecutionStore } from "./execution-store";
import { workflowInvocationRuntimeAdmission } from "./runtime-admission";
import { createWorkflowScheduler } from "./scheduler";

const T0 = "2026-09-09T02:00:00.000Z";
const T1 = "2026-09-09T02:01:00.000Z";
const ACTOR: WorkflowActor = { kind: "system", id: "workflow-invocation" };

function invocationVersion(): WorkflowExecutionVersionSnapshot {
  const executable = {
    documentSchemaVersion: 3,
    title: "Invoke child",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [{ id: "draft", schema: { type: "string" }, required: true }],
    outputs: [{ id: "status", schema: { type: "string" }, required: true }],
    steps: [
      {
        id: "invoke-child",
        title: "Invoke child",
        kind: "invoke",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [{ id: "draft", schema: { type: "string" }, required: true }],
        outputPorts: [{ id: "status", schema: { type: "string" }, required: true }],
        target: { workflowId: "child", version: 1, digest: "child-digest" },
        execution: { kind: "inherit_root" },
        inputBindings: [{ stepInputId: "draft", workflowInputId: "draft" }],
        outputBindings: [{ workflowOutputId: "status", stepOutputId: "status" }],
      },
    ],
    dataBindings: [
      {
        id: "workflow-to-invoke",
        source: { kind: "workflow_input", inputId: "draft" },
        target: { kind: "step_input", stepId: "invoke-child", inputId: "draft" },
      },
      {
        id: "invoke-to-workflow",
        source: { kind: "step_output", stepId: "invoke-child", outputId: "status" },
        target: { kind: "workflow_output", outputId: "status" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  } as unknown as WorkflowExecutableDocument;
  return {
    workflowId: "root",
    version: 1,
    digest: workflowExecutableDigest(executable),
    sourceDraftRevision: 0,
    executableSnapshot: canonicalWorkflowJson(executable),
    executable,
  };
}

test("the invocation runtime attaches after insert and folds child outcomes atomically", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let id = 0;
  const runs = createWorkflowExecutionStore({ db, now: () => T0, newId: () => `id-${++id}` });
  const versionSnapshot = invocationVersion();
  const order: string[] = [];
  const provenance = { kind: "workflow_invocation", reservationId: "reservation-1" };

  expect(() =>
    runs.createRun({
      runId: "unguarded",
      versionSnapshot,
      resolvedExecutions: {},
      resolvedActions: {},
      inputs: { draft: "hello" },
      startedBy: ACTOR,
      createdAt: T0,
      runtimeAdmission: workflowInvocationRuntimeAdmission(),
    }),
  ).toThrow(/guarded, attached, exact run provenance/u);

  const run = runs.createRun({
    runId: "root-run",
    versionSnapshot,
    resolvedExecutions: {},
    resolvedActions: {},
    inputs: { draft: "hello" },
    startedBy: ACTOR,
    createdAt: T0,
    runtimeAdmission: workflowInvocationRuntimeAdmission(),
    triggerProvenance: provenance,
    transactionPrecondition: (candidate) => {
      order.push("precondition");
      expect(candidate.resolvedExecutions).toEqual({});
      expect(candidate.triggerProvenance).toEqual(provenance);
      expect(runs.getRun(candidate.runId)).toBeUndefined();
    },
    transactionPostcondition: (candidate) => {
      order.push("postcondition");
      expect(runs.getRun(candidate.runId)?.steps).toHaveLength(1);
      expect(runs.getRun(candidate.runId)?.steps[0]?.status).toBe("pending");
    },
  });
  expect(order).toEqual(["precondition", "postcondition"]);
  expect(run.status).toBe("waiting_child");
  expect(run.steps[0]).toMatchObject({
    stepId: "invoke-child",
    status: "waiting_child",
    inputs: { draft: "hello" },
  });
  expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_effect_outbox").get()).toEqual({
    count: 0,
  });

  expect(
    runs.applyInvocationOutcome({
      runId: run.id,
      stepId: "invoke-child",
      observedAt: T1,
      transactionReconcile: () => ({ status: "pending" }),
    }),
  ).toMatchObject({ applied: false, reason: "pending" });
  expect(
    runs.applyInvocationOutcome({
      runId: run.id,
      stepId: "invoke-child",
      observedAt: T1,
      transactionReconcile: () => ({
        status: "unknown_completion",
        reason: "Child completion is not authoritative.",
      }),
    }),
  ).toMatchObject({ applied: true, reason: "unknown_completion" });
  expect(runs.getRun(run.id)).toMatchObject({
    status: "needs_attention",
    steps: [{ status: "needs_attention" }],
  });

  const completed = runs.applyInvocationOutcome({
    runId: run.id,
    stepId: "invoke-child",
    observedAt: T1,
    transactionReconcile: () => ({ status: "succeeded", outputs: { status: "approved" } }),
  });
  expect(completed).toMatchObject({
    applied: true,
    run: { status: "succeeded", outputs: { status: "approved" } },
  });
  expect(
    runs.applyInvocationOutcome({
      runId: run.id,
      stepId: "invoke-child",
      observedAt: T1,
      transactionReconcile: () => ({ status: "succeeded", outputs: { status: "approved" } }),
    }),
  ).toMatchObject({ applied: false, reason: "duplicate" });
  db.close();
});

test("a post-insert attachment failure rolls the run back and child cancellation follows policy", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let id = 0;
  const runs = createWorkflowExecutionStore({ db, now: () => T0, newId: () => `id-${++id}` });
  const versionSnapshot = invocationVersion();
  const guarded = {
    versionSnapshot,
    resolvedExecutions: {},
    resolvedActions: {},
    inputs: { draft: "hello" },
    startedBy: ACTOR,
    createdAt: T0,
    runtimeAdmission: workflowInvocationRuntimeAdmission(),
    triggerProvenance: { kind: "workflow_invocation", reservationId: "reservation-2" },
    transactionPrecondition: () => undefined,
  };
  expect(() =>
    runs.createRun({
      ...guarded,
      runId: "rolled-back-run",
      transactionPostcondition: () => {
        throw new Error("attachment lost its fence");
      },
    }),
  ).toThrow(/attachment lost its fence/u);
  expect(runs.getRun("rolled-back-run")).toBeUndefined();

  const waiting = runs.createRun({
    ...guarded,
    runId: "cancelled-child-parent",
    transactionPostcondition: () => undefined,
  });
  const failed = runs.applyInvocationOutcome({
    runId: waiting.id,
    stepId: "invoke-child",
    observedAt: T1,
    transactionReconcile: () => ({
      status: "child_cancelled",
      error: "Invoked child was cancelled independently.",
    }),
  });
  expect(failed).toMatchObject({
    applied: true,
    run: {
      status: "failed",
      steps: [{ status: "failed", error: "Invoked child was cancelled independently." }],
    },
  });
  db.close();
});

test("a fenced invocation success rejects a stale step without weakening the 0060 trigger-safe row proof", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let id = 0;
  const runs = createWorkflowExecutionStore({ db, now: () => T0, newId: () => `id-${++id}` });
  const run = runs.createRun({
    runId: "stale-success-fence",
    versionSnapshot: invocationVersion(),
    resolvedExecutions: {},
    resolvedActions: {},
    inputs: { draft: "hello" },
    startedBy: ACTOR,
    createdAt: T0,
    runtimeAdmission: workflowInvocationRuntimeAdmission(),
    triggerProvenance: { kind: "workflow_invocation", reservationId: "reservation-stale" },
    transactionPrecondition: () => undefined,
    transactionPostcondition: () => undefined,
  });

  expect(() =>
    runs.applyInvocationOutcome({
      runId: run.id,
      stepId: "invoke-child",
      observedAt: T1,
      transactionReconcile: () => {
        db.prepare(
          "UPDATE workflow_execution_steps SET status = 'cancelled' WHERE run_id = ? AND step_id = ?",
        ).run(run.id, "invoke-child");
        return { status: "succeeded", outputs: { status: "approved" } };
      },
    }),
  ).toThrow(/no longer accepts a child result/u);
  expect(runs.getRun(run.id)).toMatchObject({
    status: "waiting_child",
    steps: [{ status: "waiting_child" }],
  });
  expect(db.prepare("SELECT COUNT(*) AS count FROM workflow_step_completion_orders").get()).toEqual(
    {
      count: 0,
    },
  );
  db.close();
});

test("the scheduler forwards only a fully guarded invocation launch", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let id = 0;
  const runs = createWorkflowExecutionStore({ db, now: () => T0, newId: () => `id-${++id}` });
  const scheduler = createWorkflowScheduler({
    definitions: {
      getWorkflow: () => undefined,
      getWorkflowVersion: () => undefined,
    },
    runs,
    outbox: { claimEffect: () => undefined },
    actions: [],
    installedActionCapabilities: [],
    resolveAgentExecution: async () => {
      throw new Error("not used");
    },
    dispatchAgent: async () => {
      throw new Error("not used");
    },
    now: () => T0,
    newId: () => `scheduler-${++id}`,
    ownerId: "invocation-worker",
  });
  const version = invocationVersion();
  const request = {
    workflowId: "root",
    inputs: { draft: "hello" },
    execution: {
      contextId: "context-1",
      providerInstanceId: "provider-1",
      runtimeMode: "approval-required" as const,
    },
  };
  await expect(scheduler.prepareSnapshot(request, version)).rejects.toThrow(/schema version 3/u);

  let attached = false;
  const launch = {
    runtimeAdmission: workflowInvocationRuntimeAdmission(),
    triggerProvenance: { kind: "workflow_invocation_root", rootRunId: "scheduler-root" },
    transactionPrecondition: () => undefined,
    transactionPostcondition: () => {
      attached = true;
      expect(runs.getRun("scheduler-root")?.steps[0]?.status).toBe("pending");
    },
  };
  const prepared = await scheduler.prepareSnapshot(request, version, launch);
  const run = await scheduler.startPreparedSnapshot(
    request,
    ACTOR,
    version,
    prepared,
    "scheduler-root",
    launch,
  );
  expect(attached).toBe(true);
  expect(run.status).toBe("waiting_child");

  await expect(
    scheduler.startPreparedSnapshot(request, ACTOR, version, prepared, "unguarded-scheduler-root", {
      runtimeAdmission: workflowInvocationRuntimeAdmission(),
    }),
  ).rejects.toThrow(/requires guarded, attached, exact run provenance/u);
  db.close();
});
