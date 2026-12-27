import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalWorkflowJson,
  workflowCanonicalDigest,
  workflowExecutableDigest,
  type WorkflowControlClosureSnapshot,
  type WorkflowExecutableDocument,
  type WorkflowTriggerReceipt,
} from "@agent-canvas/shared";
import { migrateWorkflowControlRuntime } from "../db/workflow-control-runtime-migration";
import {
  createWorkflowControlRuntimeController,
  type WorkflowControlInvocationAuthority,
  type WorkflowControlRootAuthority,
  type WorkflowControlStepTransitionSink,
} from "./control-runtime-controller";
import {
  createWorkflowControlRuntimeStore,
  type FoldWorkflowRepeatResult,
  type OpenWorkflowExternalWaitInput,
} from "./control-runtime-store";

const T0 = "2026-09-09T00:00:00.000Z";
const T0_HALF = "2026-09-09T00:00:00.500Z";
const T1 = "2026-09-09T00:00:01.000Z";
const T2 = "2026-09-09T00:00:02.000Z";
const T3 = "2026-09-09T00:00:03.000Z";
const temporaryDirectories: string[] = [];
const CHILD_EXECUTABLE = {
  documentSchemaVersion: 2,
  title: "Child",
  triggers: [{ id: "manual", kind: "manual" }],
  inputs: [],
  outputs: [],
  steps: [],
  dataBindings: [],
  policies: { failureMode: "fail_fast" },
} satisfies WorkflowExecutableDocument;
const CHILD_DIGEST = workflowExecutableDigest(CHILD_EXECUTABLE);

afterEach(() => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function closure(): WorkflowControlClosureSnapshot {
  const unsigned = {
    version: 1 as const,
    root: { workflowId: "root", version: 1, digest: "sha256:root" },
    versions: [
      {
        reference: { workflowId: "child", version: 1, digest: CHILD_DIGEST },
        sourceDraftRevision: 0,
        executableSnapshot: canonicalWorkflowJson(CHILD_EXECUTABLE),
        executable: CHILD_EXECUTABLE,
      },
    ],
    eventContracts: [
      {
        capabilityId: "pull_request.merged",
        version: 1,
        fields: [
          { id: "repositoryId", schema: { type: "string" } },
          { id: "headSha", schema: { type: "string" } },
          { id: "action", schema: { type: "string" } },
        ],
        repositorySubject: { repositoryIdField: "repositoryId" },
      },
    ],
    integrations: [
      {
        integrationId: "github-main",
        definitionId: "github",
        definitionVersion: 3,
        bindingDigest: "sha256:binding-1",
        eventContracts: [{ capabilityId: "pull_request.merged", version: 1 }],
        contextBindings: [
          {
            eventContract: { capabilityId: "pull_request.merged", version: 1 },
            eventContextFieldId: "repositoryId",
            eventRevisionFieldId: "headSha",
            eventContextId: "repo-1",
            localContextId: "context-1",
            revisionNamespace: "git_commit_sha",
          },
        ],
      },
    ],
    limits: {
      maxInvocationDepth: 4,
      maxTotalChildRuns: 8,
      maxRepeatIterations: 3,
      maxControlTimeoutMs: 60_000,
    },
  };
  return {
    ...unsigned,
    digest: workflowCanonicalDigest(unsigned),
  } as WorkflowControlClosureSnapshot;
}

function rootAuthority(): WorkflowControlRootAuthority {
  return {
    closureDigest: "sha256:closure-pack",
    resolutionDigest: "sha256:resolution-pack",
    closure: closure(),
  };
}

function initialize(db: Database) {
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE workflow_restore_markers (id TEXT PRIMARY KEY);
    CREATE TABLE workflow_execution_runs (id TEXT PRIMARY KEY);
    CREATE TABLE workflow_invocations (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'reserved'
    );
    CREATE TABLE workflow_trigger_receipts (
      id TEXT PRIMARY KEY,
      event_capability_id TEXT NOT NULL,
      event_contract_version INTEGER NOT NULL,
      integration_id TEXT NOT NULL,
      fact_id TEXT NOT NULL,
      fact_digest TEXT NOT NULL,
      fields_json TEXT NOT NULL,
      actor_json TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      accepted_at TEXT NOT NULL
    );
    INSERT INTO workflow_execution_runs (id) VALUES ('root-run'), ('parent-run');
  `);
  migrateWorkflowControlRuntime(db);
}

function transactions(db: Database, beforeBegin: () => void = () => {}) {
  return {
    run<T>(operation: () => T): T {
      beforeBegin();
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = operation();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

type KnownResult = Exclude<FoldWorkflowRepeatResult, { status: "needs_attention" }>;

function invocationAuthority(
  db: Database,
  options: {
    known?: Map<string, KnownResult>;
    reconcile?: Map<
      string,
      | { status: "pending" }
      | { status: "known"; result: KnownResult }
      | { status: "unknown_completion"; reason: string; observedAt: string }
    >;
  } = {},
) {
  const known = options.known ?? new Map<string, KnownResult>();
  const reconciliations = options.reconcile ?? new Map();
  const reserveCalls: string[] = [];
  const startCalls: string[] = [];
  const cancellations: Array<{ invocationId: string; reason: string; cancelledAt: string }> = [];
  const projections: ReturnType<WorkflowControlInvocationAuthority["listProjection"]>[number][] =
    [];
  const authority: WorkflowControlInvocationAuthority = {
    reserve(input) {
      const id = `invocation:${input.rootRunId}:${input.parentRunId}:${input.parentStepId}:${input.invocationIndex}`;
      const inserted = db
        .prepare("INSERT OR IGNORE INTO workflow_invocations (id) VALUES (?)")
        .run(id);
      if (inserted.changes === 1) reserveCalls.push(id);
      return { id };
    },
    readKnownResult(invocationId) {
      return known.get(invocationId);
    },
    async startOrReconcile(invocationId) {
      startCalls.push(invocationId);
      return reconciliations.get(invocationId) ?? { status: "pending" as const };
    },
    async cancel(cancel) {
      cancellations.push(cancel);
      db.prepare("UPDATE workflow_invocations SET status = 'cancelled' WHERE id = ?").run(
        cancel.invocationId,
      );
    },
    isCancellationDurable(invocationId) {
      const row = db
        .prepare("SELECT status FROM workflow_invocations WHERE id = ?")
        .get(invocationId) as { status: string } | undefined;
      return row?.status === "cancelled";
    },
    getRootAuthority(rootRunId) {
      return rootRunId === "root-run" ? rootAuthority() : undefined;
    },
    listProjection() {
      return projections;
    },
  };
  return {
    authority,
    known,
    reconciliations,
    reserveCalls,
    startCalls,
    cancellations,
    projections,
  };
}

function receiptSource(db: Database, receipts: WorkflowTriggerReceipt[] = []) {
  return {
    list(input: { acceptedThrough: string }) {
      if (!db.inTransaction) throw new Error("receipt enumeration escaped its transaction");
      return receipts.filter((receipt) => receipt.acceptedAt <= input.acceptedThrough);
    },
  };
}

function repeatInput(stepId = "repeat") {
  return {
    rootRunId: "root-run",
    runId: "parent-run",
    stepId,
    target: { workflowId: "child", version: 1, digest: CHILD_DIGEST },
    stepInputs: { draft: "first" },
    inputBindings: [
      {
        workflowInputId: "draft",
        initial: { kind: "step_input" as const, inputId: "draft" },
        subsequent: { kind: "previous_child_output" as const, outputId: "nextDraft" },
      },
    ],
    outputBindings: [{ workflowOutputId: "status", stepOutputId: "status" }],
    until: { outputId: "status", value: "done" },
    maxIterations: 3,
    timeoutMs: 30_000,
    onExhausted: "fail" as const,
    onTimeout: "needs_attention" as const,
    rootCreatedAt: T0,
    rootMaxDurationMs: 60_000,
    openedAt: T1,
  };
}

function waitInput(stepId = "wait"): OpenWorkflowExternalWaitInput {
  return {
    rootRunId: "root-run",
    runId: "parent-run",
    stepId,
    eventContract: { capabilityId: "pull_request.merged", version: 1 },
    integrationId: "github-main",
    ingressAuthority: {
      definitionId: "github",
      definitionVersion: 3,
      bindingDigest: "sha256:binding-1",
    },
    predicates: [{ fieldId: "action", operator: "equals", value: "merged" }],
    correlation: { kind: "fact", value: "fact-1" },
    applicability: { kind: "run" },
    outputBindings: [{ fieldId: "headSha", stepOutputId: "mergedHead" }],
    timeoutMs: 30_000,
    onTimeout: "fail",
    notBeforeAt: T0,
    rootCreatedAt: T0,
    rootMaxDurationMs: 60_000,
    openedAt: T1,
  };
}

function insertReceipt(db: Database, receipt: WorkflowTriggerReceipt) {
  db.prepare(
    `INSERT INTO workflow_trigger_receipts
     (id, event_capability_id, event_contract_version, integration_id, fact_id,
      fact_digest, fields_json, actor_json, observed_at, accepted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    receipt.id,
    receipt.contract.capabilityId,
    receipt.contract.version,
    receipt.integrationId,
    receipt.factId,
    receipt.factDigest,
    canonicalWorkflowJson(receipt.fields),
    canonicalWorkflowJson(receipt.actor),
    receipt.observedAt,
    receipt.acceptedAt,
  );
  db.prepare(
    `INSERT INTO workflow_trigger_receipt_ingress_authority
     (receipt_id, definition_id, definition_version, binding_digest, recorded_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    receipt.id,
    receipt.ingressAuthority!.definitionId,
    receipt.ingressAuthority!.definitionVersion,
    receipt.ingressAuthority!.bindingDigest,
    receipt.acceptedAt,
  );
}

function controllerHarness(
  db: Database,
  invocation: ReturnType<typeof invocationAuthority>,
  now: () => string,
  receipts: WorkflowTriggerReceipt[] = [],
  transactionOwner = transactions(db),
  transitionSink?: WorkflowControlStepTransitionSink,
) {
  const store = createWorkflowControlRuntimeStore({ db });
  const controller = createWorkflowControlRuntimeController({
    store,
    transactions: transactionOwner,
    invocations: invocation.authority,
    receipts: receiptSource(db, receipts),
    transitionSink,
    now,
  });
  return { store, controller };
}

test("a terminal transition-sink failure rolls back controller and generic step state", () => {
  const db = new Database(":memory:");
  initialize(db);
  db.exec(
    "CREATE TABLE generic_control_steps (id TEXT PRIMARY KEY, status TEXT NOT NULL); INSERT INTO generic_control_steps VALUES ('wait-atomic', 'waiting_external')",
  );
  let currentTime = T1;
  const receipt: WorkflowTriggerReceipt = {
    id: "receipt-atomic",
    contract: { capabilityId: "pull_request.merged", version: 1 },
    integrationId: "github-main",
    ingressAuthority: {
      definitionId: "github",
      definitionVersion: 3,
      bindingDigest: "sha256:binding-1",
    },
    factId: "atomic-fact",
    factDigest: "sha256:atomic-fact",
    fields: { action: "merged", headSha: "atomic-head" },
    actor: { kind: "system", id: "github-adapter" },
    observedAt: T1,
    acceptedAt: T2,
  };
  const receipts: WorkflowTriggerReceipt[] = [];
  const invocation = invocationAuthority(db);
  const transitionSink: WorkflowControlStepTransitionSink = {
    apply() {
      db.prepare(
        "UPDATE generic_control_steps SET status = 'succeeded' WHERE id = 'wait-atomic'",
      ).run();
      throw new Error("injected generic transition failure");
    },
  };
  const harness = controllerHarness(
    db,
    invocation,
    () => currentTime,
    receipts,
    transactions(db),
    transitionSink,
  );
  const opened = harness.controller.openExternalWait({
    ...waitInput("wait-atomic"),
    correlation: { kind: "fact", value: receipt.factId },
  });
  expect(opened.disposition).toBe("none");
  insertReceipt(db, receipt);
  receipts.push(receipt);
  currentTime = T2;

  expect(() => harness.controller.reconcileWait(opened.controllerId)).toThrow(
    "injected generic transition failure",
  );
  expect(harness.store.getWait(opened.controllerId)?.status).toBe("open");
  expect(
    db.prepare("SELECT status FROM generic_control_steps WHERE id = 'wait-atomic'").get(),
  ).toEqual({ status: "waiting_external" });
  db.close();
});

test("restart resumes one durable repeat reservation and rejects stale or forged callbacks", async () => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-control-controller-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "daemon.sqlite");
  let db = new Database(path);
  initialize(db);
  let currentTime = T1;
  const firstInvocation = invocationAuthority(db);
  const first = controllerHarness(db, firstInvocation, () => currentTime);

  const opened = await first.controller.openRepeat(repeatInput());
  expect(opened).toMatchObject({ controllerKind: "repeat", disposition: "none", applied: false });
  expect(firstInvocation.reserveCalls).toHaveLength(1);
  const repeat = first.store.getRepeat(opened.controllerId)!;
  const invocationId = repeat.activeInvocationId!;
  expect(repeat).toMatchObject({ startedIterations: 1, completedIterations: 0, status: "running" });
  db.close();

  db = new Database(path);
  db.exec("PRAGMA foreign_keys = ON");
  const knownResult: KnownResult = {
    status: "succeeded",
    childRunId: "child-run-1",
    resultDigest: "sha256:child-result-1",
    outputs: { status: "again", nextDraft: "second" },
    completedAt: T2,
  };
  const secondInvocation = invocationAuthority(db, {
    known: new Map([[invocationId, knownResult]]),
    reconcile: new Map([[invocationId, { status: "known", result: knownResult }]]),
  });
  const second = controllerHarness(db, secondInvocation, () => currentTime);
  const recovered = await second.controller.recoverStartup();
  expect(recovered).toEqual([
    expect.objectContaining({ controllerId: repeat.id, disposition: "continue", applied: true }),
  ]);
  expect(secondInvocation.reserveCalls).toEqual([]);
  expect(second.store.getRepeat(repeat.id)).toMatchObject({
    startedIterations: 1,
    completedIterations: 1,
    status: "running",
  });
  expect(second.store.getRepeat(repeat.id)?.activeInvocationId).toBeUndefined();
  const projection = second.controller.project("root-run");
  expect(projection.repeats[0]).toMatchObject({
    runId: "parent-run",
    stepId: "repeat",
    startedIterations: 1,
    completedIterations: 1,
    iterations: [
      {
        iteration: 1,
        invocationId,
        childRunId: "child-run-1",
        childResultDigest: "sha256:child-result-1",
        stop: {
          kind: "evaluated",
          valueJson: canonicalWorkflowJson("again"),
          valueDigest: workflowCanonicalDigest("again"),
          matched: false,
        },
        completedAt: T2,
      },
    ],
  });
  currentTime = T2;
  expect(await second.controller.reconcileRepeat(repeat.id)).toMatchObject({
    disposition: "none",
    applied: false,
  });
  const secondInvocationId = second.store.getRepeat(repeat.id)!.activeInvocationId!;
  const terminalResult: KnownResult = {
    status: "succeeded",
    childRunId: "child-run-2",
    resultDigest: "sha256:child-result-2",
    outputs: { status: "done", nextDraft: "final" },
    completedAt: T3,
  };
  secondInvocation.known.set(secondInvocationId, terminalResult);
  secondInvocation.reconciliations.set(secondInvocationId, {
    status: "known",
    result: terminalResult,
  });
  currentTime = T3;
  expect(await second.controller.reconcileRepeat(repeat.id)).toMatchObject({
    disposition: "succeed",
    applied: true,
    outputs: { status: "done" },
  });
  expect(second.store.getRepeat(repeat.id)).toMatchObject({
    startedIterations: 2,
    completedIterations: 2,
    status: "succeeded",
    finalInvocationId: secondInvocationId,
  });
  expect(
    second.controller.reportRepeatInvocationResult({
      repeatId: repeat.id,
      invocationId,
      result: knownResult,
    }).applied,
  ).toBe(false);
  expect(() =>
    second.controller.reportRepeatInvocationResult({
      repeatId: repeat.id,
      invocationId,
      result: { ...knownResult, resultDigest: "sha256:forged" },
    }),
  ).toThrow(/not active|does not match/u);
  db.close();
});

test("repeat reservation shares the controller transaction and recovers after rollback", async () => {
  const db = new Database(":memory:");
  initialize(db);
  const invocation = invocationAuthority(db);
  const reserve = invocation.authority.reserve;
  invocation.authority.reserve = (input) => {
    reserve(input);
    throw new Error("injected reservation failure");
  };
  const harness = controllerHarness(db, invocation, () => T1);

  await expect(harness.controller.openRepeat(repeatInput("repeat-rollback"))).rejects.toThrow(
    "injected reservation failure",
  );
  const repeat = harness.store
    .listRepeats("root-run")
    .find((candidate) => candidate.stepId === "repeat-rollback")!;
  expect(repeat).toMatchObject({ startedIterations: 0, completedIterations: 0 });
  expect(repeat.activeInvocationId).toBeUndefined();
  expect(
    db.prepare("SELECT COUNT(*) AS count FROM workflow_invocations").get() as { count: number },
  ).toEqual({ count: 0 });

  invocation.authority.reserve = reserve;
  expect(await harness.controller.reconcileRepeat(repeat.id)).toMatchObject({
    disposition: "none",
    applied: false,
  });
  expect(harness.store.getRepeat(repeat.id)).toMatchObject({ startedIterations: 1 });
  expect(
    db.prepare("SELECT COUNT(*) AS count FROM workflow_invocations").get() as { count: number },
  ).toEqual({ count: 1 });
  db.close();
});

test("a durable child result completed by the deadline wins over late timeout reconciliation", async () => {
  const db = new Database(":memory:");
  initialize(db);
  let currentTime = T1;
  const invocation = invocationAuthority(db);
  const harness = controllerHarness(db, invocation, () => currentTime);
  const opened = await harness.controller.openRepeat({
    ...repeatInput("repeat-deadline-result"),
    timeoutMs: 1_000,
  });
  const invocationId = harness.store.getRepeat(opened.controllerId)!.activeInvocationId!;
  invocation.known.set(invocationId, {
    status: "succeeded",
    childRunId: "child-by-deadline",
    resultDigest: "sha256:child-by-deadline",
    outputs: { status: "done", nextDraft: "final" },
    completedAt: T2,
  });

  currentTime = T3;
  expect(await harness.controller.reconcileRepeat(opened.controllerId)).toMatchObject({
    disposition: "succeed",
    applied: true,
    outputs: { status: "done" },
  });
  expect(harness.store.getRepeat(opened.controllerId)).toMatchObject({
    status: "succeeded",
    completedAt: T2,
  });
  expect(invocation.cancellations).toEqual([]);
  db.close();
});

test("late durable child results cannot bypass the deadline through callback or post-await folding", async () => {
  const db = new Database(":memory:");
  initialize(db);
  const invocation = invocationAuthority(db);
  const harness = controllerHarness(db, invocation, () => T1);
  const lateResult: KnownResult = {
    status: "succeeded",
    childRunId: "child-after-deadline",
    resultDigest: "sha256:child-after-deadline",
    outputs: { status: "done", nextDraft: "too-late" },
    completedAt: T3,
  };

  const callback = await harness.controller.openRepeat({
    ...repeatInput("repeat-late-callback"),
    timeoutMs: 1_000,
    onTimeout: "fail",
  });
  const callbackInvocationId = harness.store.getRepeat(callback.controllerId)!.activeInvocationId!;
  invocation.known.set(callbackInvocationId, lateResult);
  expect(
    harness.controller.reportRepeatInvocationResult({
      repeatId: callback.controllerId,
      invocationId: callbackInvocationId,
      result: lateResult,
    }),
  ).toMatchObject({ disposition: "fail", applied: true });
  expect(harness.store.getRepeat(callback.controllerId)).toMatchObject({ status: "timed_out" });

  const afterAwait = await harness.controller.openRepeat({
    ...repeatInput("repeat-late-after-await"),
    timeoutMs: 1_000,
    onTimeout: "fail",
  });
  const afterAwaitInvocationId = harness.store.getRepeat(
    afterAwait.controllerId,
  )!.activeInvocationId!;
  invocation.authority.startOrReconcile = async (invocationId) => {
    if (invocationId !== afterAwaitInvocationId) return { status: "pending" };
    invocation.known.set(invocationId, lateResult);
    return { status: "known", result: lateResult };
  };
  expect(await harness.controller.reconcileRepeat(afterAwait.controllerId)).toMatchObject({
    disposition: "fail",
    applied: true,
  });
  expect(harness.store.getRepeat(afterAwait.controllerId)).toMatchObject({ status: "timed_out" });
  expect(invocation.cancellations).toEqual([]);
  db.close();
});

test("durable wait matching, timeout, and cancellation are idempotent and projected deterministically", () => {
  const db = new Database(":memory:");
  initialize(db);
  let currentTime = T1;
  const receipt: WorkflowTriggerReceipt = {
    id: "receipt-1",
    contract: { capabilityId: "pull_request.merged", version: 1 },
    integrationId: "github-main",
    ingressAuthority: {
      definitionId: "github",
      definitionVersion: 3,
      bindingDigest: "sha256:binding-1",
    },
    factId: "fact-1",
    factDigest: "sha256:fact-1",
    fields: { action: "merged", headSha: "abc123" },
    actor: { kind: "system", id: "github-adapter" },
    observedAt: T1,
    acceptedAt: T2,
  };
  const priorReceipt: WorkflowTriggerReceipt = {
    ...receipt,
    id: "receipt-0",
    factId: "fact-0",
    factDigest: "sha256:fact-0",
    fields: { action: "merged", headSha: "before-open" },
    observedAt: T0_HALF,
    acceptedAt: T1,
  };
  insertReceipt(db, priorReceipt);
  const invocation = invocationAuthority(db);
  const harness = controllerHarness(db, invocation, () => currentTime, [receipt, priorReceipt]);
  const matchedOnOpen = harness.controller.openExternalWait({
    ...waitInput("wait-prior"),
    correlation: { kind: "fact", value: "fact-0" },
  });
  expect(matchedOnOpen).toMatchObject({
    disposition: "succeed",
    applied: true,
    outputs: { mergedHead: "before-open" },
  });
  expect(
    harness.controller.openExternalWait({
      ...waitInput("wait-prior"),
      correlation: { kind: "fact", value: "fact-0" },
    }),
  ).toMatchObject({ disposition: "succeed", applied: false });
  const open = harness.controller.openExternalWait(waitInput("wait-b"));
  expect(open).toMatchObject({ disposition: "none", applied: false });
  insertReceipt(db, receipt);
  currentTime = T2;
  expect(harness.controller.matchDurableReceipt(receipt)).toEqual([
    expect.objectContaining({ controllerId: open.controllerId, disposition: "succeed" }),
  ]);
  expect(harness.controller.matchDurableReceipt(receipt)).toEqual([]);
  expect(harness.controller.openExternalWait(waitInput("wait-b"))).toMatchObject({
    disposition: "succeed",
    applied: false,
    outputs: { mergedHead: "abc123" },
  });

  currentTime = T1;
  const timeout = harness.controller.openExternalWait({
    ...waitInput("wait-a"),
    correlation: { kind: "fact", value: "other-fact" },
    timeoutMs: 1_000,
  });
  currentTime = T3;
  expect(harness.controller.reconcileWait(timeout.controllerId)).toMatchObject({
    disposition: "fail",
    applied: true,
  });
  currentTime = T1;
  const cancellable = harness.controller.openExternalWait({
    ...waitInput("wait-c"),
    correlation: { kind: "fact", value: "cancel-fact" },
  });
  expect(
    harness.controller.cancelExternalWait({
      id: cancellable.controllerId,
      reason: "root cancelled",
    }),
  ).toMatchObject({ disposition: "fail", applied: true });
  expect(
    harness.controller.cancelExternalWait({ id: cancellable.controllerId, reason: "duplicate" }),
  ).toMatchObject({ disposition: "none", applied: false });

  expect(harness.controller.project("root-run").waits.map((wait) => wait.stepId)).toEqual([
    "wait-a",
    "wait-b",
    "wait-c",
    "wait-prior",
  ]);
  expect(harness.controller.project("root-run").waits[1]).toMatchObject({
    status: "matched",
    matchedReceiptId: receipt.id,
    matchedFactDigest: receipt.factDigest,
  });
  db.close();
});

test("a receipt committed before the timeout transaction is enumerated in that transaction", () => {
  const db = new Database(":memory:");
  initialize(db);
  let currentTime = T1;
  let injectReceipt = false;
  const receipts: WorkflowTriggerReceipt[] = [];
  const receipt: WorkflowTriggerReceipt = {
    id: "receipt-race",
    contract: { capabilityId: "pull_request.merged", version: 1 },
    integrationId: "github-main",
    ingressAuthority: {
      definitionId: "github",
      definitionVersion: 3,
      bindingDigest: "sha256:binding-1",
    },
    factId: "race-fact",
    factDigest: "sha256:race-fact",
    fields: { action: "merged", headSha: "race-head" },
    actor: { kind: "system", id: "github-adapter" },
    observedAt: T1,
    acceptedAt: T2,
  };
  const transactionOwner = transactions(db, () => {
    if (!injectReceipt) return;
    injectReceipt = false;
    insertReceipt(db, receipt);
    receipts.push(receipt);
  });
  const invocation = invocationAuthority(db);
  const harness = controllerHarness(db, invocation, () => currentTime, receipts, transactionOwner);
  const opened = harness.controller.openExternalWait({
    ...waitInput("wait-receipt-race"),
    correlation: { kind: "fact", value: "race-fact" },
    timeoutMs: 1_000,
  });

  currentTime = T3;
  injectReceipt = true;
  expect(harness.controller.reconcileWait(opened.controllerId)).toMatchObject({
    disposition: "succeed",
    applied: true,
    outputs: { mergedHead: "race-head" },
  });
  expect(harness.store.getWait(opened.controllerId)).toMatchObject({
    status: "matched",
    matchedReceiptId: receipt.id,
  });
  db.close();
});

test("failed child cancellation remains durable and retries after process restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "workflow-control-cancellation-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "daemon.sqlite");
  let db = new Database(path);
  initialize(db);
  const firstInvocation = invocationAuthority(db);
  firstInvocation.authority.cancel = async () => {
    throw new Error("injected child cancellation failure");
  };
  const first = controllerHarness(db, firstInvocation, () => T2);
  const opened = await first.controller.openRepeat(repeatInput("repeat-cancel-retry"));
  const invocationId = first.store.getRepeat(opened.controllerId)!.activeInvocationId!;

  await expect(
    first.controller.cancelRepeat({ id: opened.controllerId, reason: "root cancelled" }),
  ).rejects.toThrow("injected child cancellation failure");
  expect(first.store.getRepeat(opened.controllerId)).toMatchObject({
    status: "cancelled",
    activeInvocationId: invocationId,
  });
  db.close();

  db = new Database(path);
  db.exec("PRAGMA foreign_keys = ON");
  const secondInvocation = invocationAuthority(db);
  const second = controllerHarness(db, secondInvocation, () => T3);
  expect(await second.controller.recoverStartup()).toEqual([
    expect.objectContaining({
      controllerId: opened.controllerId,
      disposition: "none",
      applied: false,
      childCancellationId: invocationId,
    }),
  ]);
  expect(secondInvocation.cancellations).toEqual([
    { invocationId, reason: "root cancelled", cancelledAt: T3 },
  ]);
  expect(second.store.getRepeat(opened.controllerId)?.activeInvocationId).toBe(invocationId);
  expect(secondInvocation.authority.isCancellationDurable(invocationId)).toBe(true);
  expect(await second.controller.recoverStartup()).toEqual([]);
  db.close();

  db = new Database(path);
  db.exec("PRAGMA foreign_keys = ON");
  const thirdInvocation = invocationAuthority(db);
  const third = controllerHarness(db, thirdInvocation, () => T3);
  expect(await third.controller.recoverStartup()).toEqual([]);
  expect(thirdInvocation.cancellations).toEqual([]);
  db.close();
});

test("unknown completion, timeout, cancellation, imports, and sealed bounds fail closed", async () => {
  const db = new Database(":memory:");
  initialize(db);
  let currentTime = T1;
  const invocation = invocationAuthority(db);
  const harness = controllerHarness(db, invocation, () => currentTime);

  const unknown = await harness.controller.openRepeat(repeatInput("repeat-unknown"));
  const unknownInvocationId = harness.store.getRepeat(unknown.controllerId)!.activeInvocationId!;
  invocation.reconciliations.set(unknownInvocationId, {
    status: "unknown_completion",
    reason: "child completion cannot be corroborated",
    observedAt: T2,
  });
  expect(await harness.controller.reconcileRepeat(unknown.controllerId)).toMatchObject({
    disposition: "needs_attention",
    applied: true,
  });
  expect(harness.controller.project("root-run").recoveries).toEqual([
    expect.objectContaining({
      kind: "child_unknown_completion",
      target: { kind: "controller", controllerKind: "repeat", controllerId: unknown.controllerId },
    }),
  ]);
  currentTime = T3;
  expect(
    await harness.controller.cancelRepeat({ id: unknown.controllerId, reason: "human cancelled" }),
  ).toMatchObject({ disposition: "fail", applied: true, childCancellationId: unknownInvocationId });
  expect(invocation.cancellations.at(-1)?.invocationId).toBe(unknownInvocationId);

  currentTime = T1;
  const timed = await harness.controller.openRepeat({
    ...repeatInput("repeat-timeout"),
    timeoutMs: 1_000,
    onTimeout: "fail",
  });
  const timedInvocationId = harness.store.getRepeat(timed.controllerId)!.activeInvocationId!;
  currentTime = T3;
  expect(await harness.controller.reconcileRepeat(timed.controllerId)).toMatchObject({
    disposition: "fail",
    applied: true,
    childCancellationId: timedInvocationId,
  });
  expect(invocation.cancellations.at(-1)?.invocationId).toBe(timedInvocationId);

  currentTime = T1;
  const imported = await harness.controller.openRepeat(repeatInput("repeat-imported"));
  const reservesBeforeImport = invocation.reserveCalls.length;
  transactions(db).run(() => harness.store.interruptImportedControllers({ interruptedAt: T2 }));
  expect(await harness.controller.recoverStartup()).toEqual([]);
  expect(invocation.reserveCalls).toHaveLength(reservesBeforeImport);
  expect(
    await harness.controller.cancelRepeat({ id: imported.controllerId, reason: "must stay inert" }),
  ).toMatchObject({ disposition: "none", applied: false });

  const revisionWait = harness.controller.openExternalWait({
    ...waitInput("wait-revision"),
    applicability: {
      kind: "context_revision",
      contextId: "context-1",
      eventContextId: "repo-1",
      eventContextFieldId: "repositoryId",
      revisionId: "abc123",
      eventRevisionFieldId: "headSha",
      revisionNamespace: "git_commit_sha",
    },
  });
  expect(revisionWait).toMatchObject({ disposition: "none", applied: false });
  expect(() =>
    harness.controller.openExternalWait({
      ...waitInput("wait-wrong-context"),
      applicability: {
        kind: "context_revision",
        contextId: "another-context",
        eventContextId: "repo-1",
        eventContextFieldId: "repositoryId",
        revisionId: "abc123",
        eventRevisionFieldId: "headSha",
        revisionNamespace: "git_commit_sha",
      },
    }),
  ).toThrow(/sealed ingress authority/u);

  await expect(
    harness.controller.openRepeat({
      ...repeatInput("repeat-too-large"),
      maxIterations: rootAuthority().closure.limits.maxRepeatIterations + 1,
    }),
  ).rejects.toThrow(/sealed root limit/u);
  await expect(
    harness.controller.openRepeat({
      ...repeatInput("repeat-unsealed-target"),
      target: { workflowId: "other-child", version: 1, digest: "sha256:other-child" },
    }),
  ).rejects.toThrow(/absent from its sealed root closure/u);
  expect(() =>
    harness.controller.openExternalWait({
      ...waitInput("wait-too-long"),
      timeoutMs: rootAuthority().closure.limits.maxControlTimeoutMs + 1,
    }),
  ).toThrow(/sealed root limit/u);
  expect(harness.store.listRepeats().some((repeat) => repeat.stepId === "repeat-too-large")).toBe(
    false,
  );
  expect(
    harness.store.listRepeats().some((repeat) => repeat.stepId === "repeat-unsealed-target"),
  ).toBe(false);
  expect(harness.store.listWaits().some((wait) => wait.stepId === "wait-too-long")).toBe(false);
  expect(harness.store.listWaits().some((wait) => wait.stepId === "wait-wrong-context")).toBe(
    false,
  );
  db.close();
});
