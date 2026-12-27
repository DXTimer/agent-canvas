import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  canonicalWorkflowJson,
  workflowCanonicalDigest,
  workflowExecutableDigest,
  type StartWorkflowExecutionRequest,
  type WorkflowActor,
  type WorkflowExecutableDocument,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import {
  createWorkflowInvocationExecutionController,
  WorkflowInvocationExecutionControllerError,
} from "./invocation-execution-controller";
import { createWorkflowExecutionStore } from "./execution-store";
import { createWorkflowInvocationOrchestrator } from "./invocation-orchestrator";
import { createWorkflowInvocationRootLauncher } from "./invocation-root-launcher";
import { createWorkflowInvocationStore, workflowInvocationChildRunId } from "./invocation-store";
import { createWorkflowScheduler } from "./scheduler";
import { createWorkflowStore } from "./store";

const T0 = "2026-09-09T06:00:00.000Z";
const T1 = "2026-09-09T06:01:00.000Z";
const T2 = "2026-09-09T06:02:00.000Z";
const ACTOR: WorkflowActor = { kind: "human", id: "controller-test" };
const EXECUTION = {
  contextId: "context-1",
  providerInstanceId: "provider-1",
  runtimeMode: "approval-required" as const,
};

function leaf(title: string, waitForDecision = false): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 2,
    title,
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: waitForDecision
      ? [
          {
            id: "approval",
            title: "Approval",
            kind: "decision",
            dependsOn: [],
            dependencyJoin: "all",
            inputPorts: [],
            outputPorts: [],
            question: "Continue?",
            inputSchema: {
              type: "object",
              properties: {},
              additionalProperties: false,
            },
            outcomes: [
              {
                id: "continue",
                label: "Continue",
                response: "approve",
                runOutcome: "continue",
              },
            ],
          },
        ]
      : [],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

function invoke(
  title: string,
  target: { workflowId: string; version: number; digest: string },
): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 3,
    title,
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      {
        id: "invoke-child",
        title: "Invoke child",
        kind: "invoke",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
        target,
        execution: { kind: "inherit_root" },
        inputBindings: [],
        outputBindings: [],
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

function seedVersion(
  db: Database,
  workflowId: string,
  version: number,
  executable: WorkflowExecutableDocument,
) {
  const executableSnapshot = canonicalWorkflowJson(executable);
  const digest = workflowExecutableDigest(executable);
  db.prepare(
    `INSERT OR IGNORE INTO workflow_records
     (id, title, active_version, created_by_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(workflowId, executable.title, version, canonicalWorkflowJson(ACTOR), T0, T0);
  db.prepare(
    `INSERT INTO workflow_versions
     (workflow_id, version, schema_version, digest, source_draft_revision,
      executable_json, activated_by_json, activated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
  ).run(
    workflowId,
    version,
    executable.documentSchemaVersion,
    digest,
    executableSnapshot,
    canonicalWorkflowJson(ACTOR),
    T0,
  );
  db.prepare("UPDATE workflow_records SET active_version = ? WHERE id = ?").run(
    version,
    workflowId,
  );
  return { workflowId, version, digest };
}

function request(workflowId: string, version?: number): StartWorkflowExecutionRequest {
  return {
    workflowId,
    ...(version ? { version } : {}),
    inputs: {},
    execution: EXECUTION,
  };
}

function exactJsonDigest(json: string): string {
  return `sha256:${createHash("sha256").update(json).digest("hex")}`;
}

function harness() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let id = 0;
  let currentTime = T0;
  const definitions = createWorkflowStore({ db, now: () => currentTime });
  const runs = createWorkflowExecutionStore({
    db,
    now: () => currentTime,
    newId: () => `execution-${++id}`,
  });
  const scheduler = createWorkflowScheduler({
    definitions,
    runs,
    outbox: definitions,
    actions: [],
    installedActionCapabilities: [],
    resolveAgentExecution: async () => {
      throw new Error("controller test workflows contain no agent steps");
    },
    dispatchAgent: async () => {
      throw new Error("controller test workflows contain no agent steps");
    },
    now: () => currentTime,
    newId: () => `scheduler-${++id}`,
    ownerId: "controller-test-scheduler",
  });
  const invocations = createWorkflowInvocationStore({
    db,
    newFence: () => `fence-${++id}`,
    now: () => currentTime,
  });
  const orchestrator = createWorkflowInvocationOrchestrator({
    invocations,
    runs,
    scheduler,
    now: () => currentTime,
    ownerId: "controller-test-orchestrator",
  });
  const launcher = createWorkflowInvocationRootLauncher({
    definitions,
    scheduler,
    orchestrator,
    newId: () => `root-${++id}`,
  });
  const calls = { start: 0, cancel: 0, reconcile: 0 };
  const controller = createWorkflowInvocationExecutionController({
    definitions,
    runs,
    invocations,
    launcher: {
      start: async (input) => {
        calls.start += 1;
        return launcher.start(input);
      },
    },
    orchestrator: {
      cancelTree: async (input) => {
        calls.cancel += 1;
        return orchestrator.cancelTree(input);
      },
      reconcile: async (runId) => {
        calls.reconcile += 1;
        return orchestrator.reconcile(runId);
      },
    },
  });
  return {
    db,
    definitions,
    runs,
    scheduler,
    invocations,
    controller,
    calls,
    setNow(value: string) {
      currentTime = value;
    },
  };
}

test("selects only the exact active or requested schema-v3 invocation root", async () => {
  const h = harness();
  const child = seedVersion(h.db, "child", 1, leaf("Child"));
  seedVersion(h.db, "root", 1, invoke("Invocation root", child));
  seedVersion(h.db, "root", 2, leaf("Ordinary replacement"));

  expect(h.controller.handlesStart(request("root"))).toBe(false);
  expect(h.controller.handlesStart(request("root", 1))).toBe(true);
  expect(await h.controller.startIfInvocation(request("root"), ACTOR)).toBeUndefined();
  expect(h.calls.start).toBe(0);

  const started = await h.controller.startIfInvocation(request("root", 1), ACTOR);
  expect(started?.status).toBe("succeeded");
  expect(h.calls.start).toBe(1);
  h.db.close();
});

test("projects sealed root and bounded child control while resolving the complete tree", async () => {
  const h = harness();
  const leafVersion = seedVersion(h.db, "leaf", 1, leaf("Leaf"));
  const middleVersion = seedVersion(h.db, "middle", 1, invoke("Middle", leafVersion));
  seedVersion(h.db, "root", 1, invoke("Root", middleVersion));

  const root = (await h.controller.startIfInvocation(request("root"), ACTOR))!;
  const projected = h.controller.projectRun(root);
  expect(projected.control).toMatchObject({
    closure: { root: { workflowId: "root", version: 1 } },
    repeats: [],
    waits: [],
    recoveries: [],
  });
  expect(projected.control?.invocations).toHaveLength(2);
  expect(projected.control?.invocations.every((item) => item.status === "succeeded")).toBe(true);

  const reservations = h.invocations.list(root.id);
  const childIds = reservations.map((item) => item.childRunId!);
  expect(new Set(h.controller.treeRunIds(root.id))).toEqual(new Set([root.id, ...childIds]));
  expect(new Set(h.controller.treeRunIdsFor([root.id, childIds[0]!]))).toEqual(
    new Set([root.id, ...childIds]),
  );
  for (const reservation of reservations) {
    expect(h.controller.rootRunId(reservation.childRunId!)).toBe(root.id);
    const child = h.controller.projectRun(h.runs.getRun(reservation.childRunId!)!);
    expect(child.control?.closure).toEqual(projected.control?.closure);
    expect(child.control?.invocations).toEqual([
      expect.objectContaining({
        id: reservation.id,
        rootRunId: root.id,
        parentRunId: reservation.parentRunId,
        parentStepId: reservation.parentStepId,
        target: reservation.target,
      }),
    ]);
  }
  expect(h.controller.projectRuns([root, h.runs.getRun(childIds[0]!)!])).toHaveLength(2);
  h.db.close();
});

test("maps reservation lifecycle from durable child evidence and delegates reconcile and cancellation", async () => {
  const h = harness();
  const childVersion = seedVersion(h.db, "child", 1, leaf("Decision child", true));
  seedVersion(h.db, "root", 1, invoke("Root", childVersion));

  const root = (await h.controller.startIfInvocation(request("root"), ACTOR))!;
  const attached = h.invocations.list(root.id)[0]!;
  const childRunId = attached.childRunId!;
  h.setNow(T1);

  let invocation = h.controller.projectRun(h.runs.getRun(root.id)!).control!.invocations[0]!;
  expect(invocation).toMatchObject({ status: "running", startedAt: T0 });

  const childSnapshot = h.definitions.getWorkflowVersion("child", 1)!;
  const reserved = h.invocations.reserve({
    rootRunId: root.id,
    parentRunId: root.id,
    parentStepId: "invoke-child",
    invocationIndex: 1,
    target: childVersion,
    inputs: {},
    versionSnapshot: childSnapshot,
    resolution: { resolvedExecutions: {}, resolvedActions: {} },
    createdAt: T1,
  }).reservation;
  invocation = h.controller
    .projectRun(h.runs.getRun(root.id)!)
    .control!.invocations.find((item) => item.id === reserved.id)!;
  expect(invocation).toEqual(
    expect.objectContaining({
      status: "reserved",
      childRunId: workflowInvocationChildRunId(reserved.id),
      reservedAt: T1,
    }),
  );
  expect(invocation.startedAt).toBeUndefined();

  h.invocations.claim({
    id: reserved.id,
    leaseOwner: "controller-test",
    claimedAt: T1,
    leaseExpiresAt: T2,
  });
  invocation = h.controller
    .projectRun(h.runs.getRun(root.id)!)
    .control!.invocations.find((item) => item.id === reserved.id)!;
  expect(invocation.status).toBe("starting");
  expect(invocation.startedAt).toBeUndefined();

  h.db
    .prepare(
      "UPDATE workflow_execution_runs SET status = 'needs_attention', updated_at = ? WHERE id = ?",
    )
    .run(T1, childRunId);
  invocation = h.controller.projectRun(h.runs.getRun(root.id)!).control!.invocations[0]!;
  expect(invocation).toMatchObject({ status: "needs_attention", startedAt: T0 });
  expect(h.controller.projectRun(h.runs.getRun(childRunId)!).control?.invocations).toEqual([
    expect.objectContaining({ id: attached.id, status: "needs_attention", startedAt: T0 }),
  ]);

  expect((await h.controller.reconcileOwned(childRunId))?.id).toBe(childRunId);
  expect(h.calls.reconcile).toBe(1);
  const cancelled = await h.controller.cancelIfInvocation(root.id, "Stop tree", ACTOR);
  expect(cancelled?.status).toBe("cancelled");
  expect(h.calls.cancel).toBe(1);
  expect(h.runs.getRun(childRunId)?.status).toBe("cancelled");
  const cancelledInvocations = h.controller.projectRun(h.runs.getRun(root.id)!).control!
    .invocations;
  expect(cancelledInvocations.find((item) => item.id === attached.id)).toMatchObject({
    status: "cancelled",
    startedAt: T0,
  });
  expect(cancelledInvocations.find((item) => item.id === reserved.id)?.status).toBe("cancelled");
  expect(cancelledInvocations.find((item) => item.id === reserved.id)?.startedAt).toBeUndefined();
  h.db.close();
});

test("bypasses ordinary runs without mutating or delegating them", async () => {
  const h = harness();
  seedVersion(h.db, "ordinary", 1, leaf("Ordinary"));
  const ordinary = await h.scheduler.start(request("ordinary"), ACTOR);

  expect(h.controller.projectRun(ordinary)).toEqual(ordinary);
  expect(h.controller.projectRuns([ordinary])).toEqual([ordinary]);
  expect(h.controller.rootRunId(ordinary.id)).toBeUndefined();
  expect(h.controller.treeRunIds(ordinary.id)).toEqual([ordinary.id]);
  expect(h.controller.treeRunIdsFor([ordinary.id])).toEqual([ordinary.id]);
  expect(await h.controller.cancelIfInvocation(ordinary.id, "No", ACTOR)).toBeUndefined();
  expect(await h.controller.reconcileOwned(ordinary.id)).toBeUndefined();
  expect(h.calls).toEqual({ start: 0, cancel: 0, reconcile: 0 });
  h.db.close();
});

test("binds a re-signed closure pack to the immutable root provenance", async () => {
  const h = harness();
  const child = seedVersion(h.db, "child", 1, leaf("Child"));
  seedVersion(h.db, "root", 1, invoke("Root", child));
  const root = (await h.controller.startIfInvocation(request("root"), ACTOR))!;
  const packs = h.invocations.getRootPacks(root.id)!;
  const closure = JSON.parse(packs.closureJson) as {
    version: 1;
    root: unknown;
    versions: unknown;
    eventContracts: unknown;
    integrations: unknown;
    limits: { maxInvocationDepth: number };
    digest: string;
  };
  closure.limits.maxInvocationDepth += 1;
  closure.digest = workflowCanonicalDigest({
    version: closure.version,
    root: closure.root,
    versions: closure.versions,
    eventContracts: closure.eventContracts,
    integrations: closure.integrations,
    limits: closure.limits,
  });
  const closureJson = canonicalWorkflowJson(closure);
  const closureDigest = exactJsonDigest(closureJson);
  h.db.exec("DROP TRIGGER workflow_invocation_root_packs_immutable");
  h.db
    .prepare(
      `UPDATE workflow_invocation_root_packs
       SET closure_json = ?, closure_digest = ? WHERE root_run_id = ?`,
    )
    .run(closureJson, closureDigest, root.id);

  expect(() => h.controller.projectRun(h.runs.getRun(root.id)!)).toThrow(
    WorkflowInvocationExecutionControllerError,
  );
  h.db.close();
});

test("rejects a provenance-bound but semantically empty resolution pack", async () => {
  const h = harness();
  const child = seedVersion(h.db, "child", 1, leaf("Decision child", true));
  seedVersion(h.db, "root", 1, invoke("Root", child));
  const root = (await h.controller.startIfInvocation(request("root"), ACTOR))!;
  const resolutionJson = canonicalWorkflowJson({});
  const resolutionDigest = exactJsonDigest(resolutionJson);
  const provenance = {
    ...h.runs.getRun(root.id)!.triggerProvenance!,
    resolutionDigest,
  };
  h.db.exec("DROP TRIGGER workflow_invocation_root_packs_immutable");
  h.db
    .prepare(
      `UPDATE workflow_invocation_root_packs
       SET resolution_json = ?, resolution_digest = ? WHERE root_run_id = ?`,
    )
    .run(resolutionJson, resolutionDigest, root.id);
  h.db
    .prepare("UPDATE workflow_execution_runs SET trigger_provenance_json = ? WHERE id = ?")
    .run(canonicalWorkflowJson(provenance), root.id);

  expect(() => h.controller.projectRun(h.runs.getRun(root.id)!)).toThrow(
    WorkflowInvocationExecutionControllerError,
  );
  h.db.close();
});

test.each([
  {
    name: "status",
    update: "status = 'failed'",
  },
  {
    name: "outputs",
    update: `outputs_json = '${canonicalWorkflowJson({ changed: true })}'`,
  },
  {
    name: "completion timestamp",
    update: `completed_at = '${T2}'`,
  },
] as const)("rejects terminal child $name divergence from its reservation", async ({ update }) => {
  const h = harness();
  const child = seedVersion(h.db, "child", 1, leaf("Child"));
  seedVersion(h.db, "root", 1, invoke("Root", child));
  const root = (await h.controller.startIfInvocation(request("root"), ACTOR))!;
  const reservation = h.invocations.list(root.id)[0]!;
  h.db.exec("DROP TRIGGER workflow_execution_terminal_runs_immutable");
  h.db
    .prepare(`UPDATE workflow_execution_runs SET ${update} WHERE id = ?`)
    .run(reservation.childRunId!);

  expect(() => h.controller.projectRun(h.runs.getRun(root.id)!)).toThrow(
    WorkflowInvocationExecutionControllerError,
  );
  h.db.close();
});

test("rejects cancellation timestamps that precede the durable child cancellation", async () => {
  const h = harness();
  const child = seedVersion(h.db, "child", 1, leaf("Decision child", true));
  seedVersion(h.db, "root", 1, invoke("Root", child));
  const root = (await h.controller.startIfInvocation(request("root"), ACTOR))!;
  const reservation = h.invocations.list(root.id)[0]!;
  h.setNow(T1);
  await h.controller.cancelIfInvocation(root.id, "Stop tree", ACTOR);
  h.db.exec("DROP TRIGGER workflow_execution_terminal_runs_immutable");
  h.db
    .prepare("UPDATE workflow_execution_runs SET cancelled_at = ? WHERE id = ?")
    .run(T2, reservation.childRunId!);

  expect(() => h.controller.projectRun(h.runs.getRun(root.id)!)).toThrow(
    WorkflowInvocationExecutionControllerError,
  );
  h.db.close();
});

test("fails closed on an invalid durable reservation status", async () => {
  const h = harness();
  const child = seedVersion(h.db, "child", 1, leaf("Child"));
  seedVersion(h.db, "root", 1, invoke("Root", child));
  const root = (await h.controller.startIfInvocation(request("root"), ACTOR))!;
  const reservation = h.invocations.list(root.id)[0]!;
  h.db.exec("DROP TRIGGER workflow_invocation_lifecycle_guard");
  h.db.exec("PRAGMA ignore_check_constraints = ON");
  h.db
    .prepare("UPDATE workflow_invocations SET status = 'unknown_status' WHERE id = ?")
    .run(reservation.id);

  expect(() => h.controller.projectRun(h.runs.getRun(root.id)!)).toThrow(/Persisted .*status/u);
  h.db.close();
});
