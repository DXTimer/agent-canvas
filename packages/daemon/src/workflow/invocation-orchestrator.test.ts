import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  buildWorkflowControlClosureSnapshot,
  canonicalWorkflowJson,
  workflowCanonicalDigest,
  workflowExecutableDigest,
  type StartWorkflowExecutionRequest,
  type WorkflowActor,
  type WorkflowExecutableDocument,
  type WorkflowExecutionVersionSnapshot,
  type WorkflowVersion,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createBackupActions } from "../backup/actions";
import { createWorkflowExecutionStore } from "./execution-store";
import {
  buildWorkflowInvocationPreparedSnapshot,
  workflowInvocationFrozenResolutionDigest,
} from "./invocation-prepared-builder";
import {
  buildWorkflowInvocationRootResolutionPack,
  createWorkflowInvocationOrchestrator,
  inspectWorkflowInvocationStoredAuthority,
  workflowInvocationResolutionEntry,
} from "./invocation-orchestrator";
import { createWorkflowInvocationStore } from "./invocation-store";
import { createWorkflowScheduler } from "./scheduler";

const T0 = "2026-09-09T02:00:00.000Z";
const T1 = "2026-09-09T02:01:00.000Z";
const ACTOR: WorkflowActor = { kind: "human", id: "founder" };
const EXECUTION = {
  contextId: "context-1",
  providerInstanceId: "provider-1",
  runtimeMode: "approval-required" as const,
};

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

function exactDigest(value: unknown): string {
  return `sha256:${sha256(value)}`;
}

function resignClosure(closure: ReturnType<typeof fixture>["closure"]) {
  const unsigned = {
    version: closure.version,
    root: closure.root,
    versions: closure.versions,
    eventContracts: closure.eventContracts,
    integrations: closure.integrations,
    limits: closure.limits,
  };
  return { ...closure, digest: workflowCanonicalDigest(unsigned) };
}

function resignResolution(resolution: ReturnType<typeof fixture>["resolution"]) {
  const unsigned = {
    version: resolution.version,
    execution: resolution.execution,
    runPurpose: resolution.runPurpose,
    ...(resolution.evaluationMode ? { evaluationMode: resolution.evaluationMode } : {}),
    versions: resolution.versions,
  };
  return { ...resolution, digest: sha256(unsigned) };
}

function childDocument(waitForDecision: boolean): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 2,
    title: "Child",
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

function rootDocument(child: WorkflowExecutionVersionSnapshot): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 3,
    title: "Root",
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
        target: {
          workflowId: child.workflowId,
          version: child.version,
          digest: child.digest,
        },
        execution: { kind: "inherit_root" },
        inputBindings: [],
        outputBindings: [],
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  } as unknown as WorkflowExecutableDocument;
}

function snapshot(workflowId: string, executable: WorkflowExecutableDocument) {
  const digest = workflowExecutableDigest(executable);
  return {
    workflowId,
    version: 1,
    digest,
    sourceDraftRevision: 0,
    executableSnapshot: canonicalWorkflowJson(executable),
    executable,
  } satisfies WorkflowExecutionVersionSnapshot;
}

function activated(version: WorkflowExecutionVersionSnapshot): WorkflowVersion {
  return {
    ...version,
    activatedBy: ACTOR,
    activatedAt: T0,
  };
}

function fixture(waitForDecision: boolean) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  let id = 0;
  let currentTime = T0;
  const runs = createWorkflowExecutionStore({
    db,
    now: () => currentTime,
    newId: () => `execution-${++id}`,
  });
  const scheduler = createWorkflowScheduler({
    definitions: { getWorkflow: () => undefined, getWorkflowVersion: () => undefined },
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
    now: () => currentTime,
    newId: () => `scheduler-${++id}`,
    ownerId: "scheduler",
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
    ownerId: "invocation-worker",
  });
  const child = snapshot("child", childDocument(waitForDecision));
  const root = snapshot("root", rootDocument(child));
  const closureResult = buildWorkflowControlClosureSnapshot({
    root: activated(root),
    catalog: { versions: [activated(child)], eventContracts: [], integrations: [] },
  });
  expect(closureResult.issues).toEqual([]);
  const closure = closureResult.snapshot!;
  const rootEntry = workflowInvocationResolutionEntry({
    reference: closure.root,
    version: root,
    resolvedExecutions: {},
    resolvedActions: {},
  });
  const childEntry = workflowInvocationResolutionEntry({
    reference: {
      workflowId: child.workflowId,
      version: child.version,
      digest: child.digest,
    },
    version: child,
    resolvedExecutions: {},
    resolvedActions: {},
  });
  const resolution = buildWorkflowInvocationRootResolutionPack({
    execution: EXECUTION,
    runPurpose: "manual",
    versions: [rootEntry, childEntry],
  });
  const request: StartWorkflowExecutionRequest = {
    workflowId: root.workflowId,
    version: root.version,
    inputs: {},
    execution: EXECUTION,
  };
  const frozen = {
    versionDigest: rootEntry.versionDigest,
    execution: EXECUTION,
    runPurpose: "manual" as const,
    resolvedExecutions: rootEntry.resolvedExecutions,
    resolvedActions: rootEntry.resolvedActions,
  };
  const prepared = buildWorkflowInvocationPreparedSnapshot({
    request,
    version: root,
    frozen: { ...frozen, digest: workflowInvocationFrozenResolutionDigest(frozen) },
  });
  return {
    db,
    runs,
    scheduler,
    invocations,
    orchestrator,
    child,
    root,
    closure,
    resolution,
    request,
    prepared,
    setNow(value: string) {
      currentTime = value;
    },
  };
}

async function startRoot(
  fx: ReturnType<typeof fixture>,
  triggerProvenance?: Record<string, unknown>,
) {
  return fx.orchestrator.startRoot({
    runId: "root-run",
    request: fx.request,
    actor: ACTOR,
    version: fx.root,
    prepared: fx.prepared,
    closure: fx.closure,
    resolution: fx.resolution,
    ...(triggerProvenance ? { triggerProvenance } : {}),
  });
}

test("starts, attaches, folds, and restart-deduplicates an exact child run", async () => {
  const fx = fixture(false);
  expect((await startRoot(fx)).status).toBe("waiting_child");
  expect((await startRoot(fx)).status).toBe("waiting_child");
  expect(fx.runs.listRuns()).toHaveLength(1);
  const completed = await fx.orchestrator.reconcile("root-run");
  expect(completed.status).toBe("succeeded");
  const reservations = fx.invocations.list("root-run");
  expect(reservations).toHaveLength(1);
  expect(reservations[0]).toMatchObject({ status: "succeeded", parentStepId: "invoke-child" });
  expect(fx.runs.listRuns()).toHaveLength(2);

  const restarted = createWorkflowInvocationOrchestrator({
    invocations: fx.invocations,
    runs: fx.runs,
    scheduler: fx.scheduler,
    now: () => T1,
    ownerId: "restarted-worker",
  });
  expect((await restarted.reconcile("root-run")).status).toBe("succeeded");
  expect(fx.runs.listRuns()).toHaveLength(2);
  expect(fx.invocations.list("root-run")).toHaveLength(1);
  fx.db.close();
});

test("reconciles a root with signed external-event provenance", async () => {
  const fx = fixture(false);
  const provenance = {
    kind: "herald_generic_webhook",
    version: 3,
    dispatch_id: "dsp_0123456789abcdef",
    message_id: "msg_0123456789abcdef",
    release_id: "rel_0123456789abcdef",
    release_digest: `sha256:${"0".repeat(64)}`,
    source_id: "src_0123456789abcdef",
    trigger_id: "trigger_0123456789abcdef",
    payload: { inputs: { fact: "value" }, claims: [{ id: "fact", value: "value" }] },
  };
  await startRoot(fx, provenance);
  const root = fx.runs.getRun("root-run");
  const packs = fx.invocations.getRootPacks("root-run");
  expect(root).toBeDefined();
  expect(packs).toBeDefined();
  expect(
    inspectWorkflowInvocationStoredAuthority({ root: root!, packs: packs! }).resolution,
  ).toMatchObject({
    runPurpose: "manual",
  });
  const reconciled = await fx.orchestrator.reconcile("root-run");
  expect(reconciled.status).toBe("succeeded");
  expect(reconciled.triggerProvenance).toMatchObject({ event: provenance });
  fx.db.close();
});

test("rejects an external-event provenance extension during stored reconciliation", async () => {
  const fx = fixture(false);
  const malformed = {
    kind: "herald_generic_webhook",
    version: 3,
    dispatch_id: "dsp_0123456789abcdef",
    message_id: "msg_0123456789abcdef",
    release_id: "rel_0123456789abcdef",
    release_digest: `sha256:${"0".repeat(64)}`,
    source_id: "src_0123456789abcdef",
    trigger_id: "trigger_0123456789abcdef",
    payload: { inputs: { fact: "value" }, claims: [] },
    forged: true,
  };
  await startRoot(fx, malformed);
  const root = fx.runs.getRun("root-run");
  const packs = fx.invocations.getRootPacks("root-run");
  expect(root).toBeDefined();
  expect(packs).toBeDefined();
  expect(() => inspectWorkflowInvocationStoredAuthority({ root: root!, packs: packs! })).toThrow(
    /Invocation root provenance\.event has an invalid exact shape/u,
  );
  fx.db.close();
});

test("independent child cancellation terminalizes the reservation and parent in one transaction", async () => {
  const fx = fixture(true);
  await startRoot(fx);
  await fx.orchestrator.reconcile("root-run");
  const reservation = fx.invocations.list("root-run")[0]!;
  expect(reservation.status).toBe("child_attached");
  fx.setNow(T1);
  fx.runs.cancelRun(reservation.childRunId!, "independent cancellation", ACTOR, T1);

  fx.db
    .prepare(
      `UPDATE workflow_execution_steps SET status = 'running'
       WHERE run_id = 'root-run' AND step_id = 'invoke-child'`,
    )
    .run();
  await expect(fx.orchestrator.reconcile("root-run")).rejects.toThrow(/no longer accepts/u);
  expect(fx.invocations.get(reservation.id)?.status).toBe("child_attached");

  fx.db
    .prepare(
      `UPDATE workflow_execution_steps SET status = 'waiting_child'
       WHERE run_id = 'root-run' AND step_id = 'invoke-child'`,
    )
    .run();
  const failed = await fx.orchestrator.reconcile("root-run");
  expect(failed).toMatchObject({
    status: "failed",
    steps: [{ status: "failed" }],
  });
  expect(fx.invocations.get(reservation.id)).toMatchObject({
    status: "cancelled",
    cancellationReason: expect.stringContaining("cancelled independently"),
  });
  fx.db.close();
});

test("persists every descendant cancellation before executor cleanup", async () => {
  const fx = fixture(true);
  await startRoot(fx);
  await fx.orchestrator.reconcile("root-run");
  const reservation = fx.invocations.list("root-run")[0]!;
  const cleanupSnapshots: string[][] = [];
  const checkingScheduler = {
    ...fx.scheduler,
    cancel: async (runId: string, reason: string, actor: WorkflowActor) => {
      cleanupSnapshots.push(
        fx.runs
          .listRuns()
          .map((run) => `${run.id}:${run.status}`)
          .sort(),
      );
      return fx.scheduler.cancel(runId, reason, actor);
    },
  };
  const cancelling = createWorkflowInvocationOrchestrator({
    invocations: fx.invocations,
    runs: fx.runs,
    scheduler: checkingScheduler,
    now: () => T1,
    ownerId: "cancelling-worker",
  });
  const cancelled = await cancelling.cancelTree({
    runId: "root-run",
    reason: "stop the invocation tree",
    actor: ACTOR,
  });
  expect(cancelled.status).toBe("cancelled");
  expect(fx.runs.getRun(reservation.childRunId!)?.status).toBe("cancelled");
  expect(fx.invocations.get(reservation.id)?.status).toBe("cancelled");
  expect(cleanupSnapshots).toEqual([
    ["root-run:cancelled", `${reservation.childRunId}:cancelled`].sort(),
    ["root-run:cancelled", `${reservation.childRunId}:cancelled`].sort(),
  ]);
  fx.db.close();
});

test("rejects malformed root authority before sealing it", async () => {
  const missingLimit = fixture(true);
  const closure = structuredClone(missingLimit.closure) as typeof missingLimit.closure;
  delete (closure.limits as Partial<typeof closure.limits>).maxInvocationDepth;
  await expect(
    missingLimit.orchestrator.startRoot({
      runId: "root-run",
      request: missingLimit.request,
      actor: ACTOR,
      version: missingLimit.root,
      prepared: missingLimit.prepared,
      closure: resignClosure(closure),
      resolution: missingLimit.resolution,
    }),
  ).rejects.toThrow(/control limits.*exact shape/iu);
  expect(missingLimit.runs.listRuns()).toEqual([]);
  missingLimit.db.close();

  expect(() =>
    buildWorkflowInvocationRootResolutionPack({
      execution: { ...EXECUTION, contextId: "" },
      runPurpose: "manual",
      versions: [],
    }),
  ).toThrow(/invalid execution selection/u);
  expect(() =>
    buildWorkflowInvocationRootResolutionPack({
      execution: EXECUTION,
      runPurpose: "manual",
      evaluationMode: "real_provider",
      versions: [],
    }),
  ).toThrow(/invalid run purpose or evaluation mode/u);
  expect(() =>
    buildWorkflowInvocationRootResolutionPack({
      execution: EXECUTION,
      runPurpose: "evaluation",
      versions: [],
    }),
  ).toThrow(/invalid run purpose or evaluation mode/u);
});

test("rejects re-signed malformed stored authority packs", async () => {
  const cases = [
    {
      name: "missing control limit",
      mutate(fx: ReturnType<typeof fixture>) {
        const closure = structuredClone(fx.closure) as typeof fx.closure;
        delete (closure.limits as Partial<typeof closure.limits>).maxInvocationDepth;
        const resigned = resignClosure(closure);
        return {
          column: "closure",
          json: canonicalWorkflowJson(resigned),
          digest: exactDigest(resigned),
          error: /control limits.*exact shape/iu,
        };
      },
    },
    {
      name: "invalid execution selection",
      mutate(fx: ReturnType<typeof fixture>) {
        const resigned = resignResolution({
          ...fx.resolution,
          execution: { ...fx.resolution.execution, providerInstanceId: "" },
        });
        return {
          column: "resolution",
          json: canonicalWorkflowJson(resigned),
          digest: exactDigest(resigned),
          error: /invalid execution selection/u,
        };
      },
    },
    {
      name: "incoherent purpose and evaluation mode",
      mutate(fx: ReturnType<typeof fixture>) {
        const resigned = resignResolution({
          ...fx.resolution,
          runPurpose: "manual",
          evaluationMode: "real_provider",
        });
        return {
          column: "resolution",
          json: canonicalWorkflowJson(resigned),
          digest: exactDigest(resigned),
          error: /invalid run purpose or evaluation mode/u,
        };
      },
    },
  ] as const;

  for (const testCase of cases) {
    const fx = fixture(true);
    await startRoot(fx);
    const malformed = testCase.mutate(fx);
    fx.db.exec("DROP TRIGGER workflow_invocation_root_packs_immutable");
    fx.db
      .prepare(
        `UPDATE workflow_invocation_root_packs
         SET ${malformed.column}_json = ?, ${malformed.column}_digest = ?
         WHERE root_run_id = 'root-run'`,
      )
      .run(malformed.json, malformed.digest);
    await expect(fx.orchestrator.reconcile("root-run"), testCase.name).rejects.toThrow(
      malformed.error,
    );
    expect(fx.invocations.list("root-run"), testCase.name).toEqual([]);
    fx.db.close();
  }
});

test("same-database restart resumes before first reservation while portable restore stays inert", async () => {
  const sameDatabase = fixture(false);
  await startRoot(sameDatabase);
  expect(sameDatabase.invocations.list("root-run")).toEqual([]);
  const restarted = createWorkflowInvocationOrchestrator({
    invocations: sameDatabase.invocations,
    runs: sameDatabase.runs,
    scheduler: sameDatabase.scheduler,
    now: () => T1,
    ownerId: "same-database-restart-worker",
  });
  expect((await restarted.reconcile("root-run")).status).toBe("succeeded");
  expect(sameDatabase.invocations.list("root-run")).toHaveLength(1);
  expect(sameDatabase.runs.listRuns()).toHaveLength(2);
  sameDatabase.db.close();

  const source = fixture(false);
  await startRoot(source);
  expect(source.invocations.list("root-run")).toEqual([]);
  const bundle = createBackupActions({
    db: source.db,
    localHostId: "source-host",
    daemonVersion: "test",
    now: () => T0,
    assertLocalWritable: () => undefined,
  }).exportBackup();
  const destination = new Database(":memory:");
  initializeDaemonDatabase(destination);
  createBackupActions({
    db: destination,
    localHostId: "destination-host",
    daemonVersion: "test",
    now: () => T1,
    assertLocalWritable: () => undefined,
  }).importBackup({ bundle, mode: "merge" });
  const restoredRuns = createWorkflowExecutionStore({
    db: destination,
    now: () => T1,
    newId: () => "must-not-create-a-child",
  });
  const restoredScheduler = createWorkflowScheduler({
    definitions: { getWorkflow: () => undefined, getWorkflowVersion: () => undefined },
    runs: restoredRuns,
    outbox: { claimEffect: () => undefined },
    actions: [],
    installedActionCapabilities: [],
    resolveAgentExecution: async () => {
      throw new Error("restored history must not resolve execution");
    },
    dispatchAgent: async () => {
      throw new Error("restored history must not dispatch execution");
    },
    now: () => T1,
    newId: () => "must-not-create-scheduler-state",
    ownerId: "restored-scheduler",
  });
  const restoredInvocations = createWorkflowInvocationStore({
    db: destination,
    newFence: () => "must-not-claim",
    now: () => T1,
  });
  const restoredOrchestrator = createWorkflowInvocationOrchestrator({
    invocations: restoredInvocations,
    runs: restoredRuns,
    scheduler: restoredScheduler,
    now: () => T1,
    ownerId: "restored-invocation-worker",
  });
  expect(restoredRuns.getRun("root-run")?.status).toBe("cancelled");
  expect((await restoredOrchestrator.reconcile("root-run")).status).toBe("cancelled");
  expect(restoredInvocations.list("root-run")).toEqual([]);
  expect(restoredRuns.listRuns()).toHaveLength(1);

  source.db.close();
  destination.close();
});
