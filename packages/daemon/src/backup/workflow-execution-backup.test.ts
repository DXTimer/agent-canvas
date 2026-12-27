import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  WORKFLOW_DOCUMENT_SCHEMA_VERSION,
  canonicalWorkflowJson,
  workflowCanonicalDigest,
  workflowExecutableDigest,
  type WorkflowExecutableDocument,
  type WorkflowTriggerReceipt,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { workflowExecutionProfileDigest } from "../workflow/execution-profile-store";
import { createWorkflowExecutionProfileStore } from "../workflow/execution-profile-store";
import {
  createWorkflowInvocationStore,
  workflowInvocationChildProvenance,
  workflowInvocationChildRunId,
} from "../workflow/invocation-store";
import { createWorkflowControlRuntimeStore } from "../workflow/control-runtime-store";
import { createBackupActions } from "./actions";

const EXPORTED_AT = "2026-09-09T02:00:00.000Z";
const IMPORTED_AT = "2026-09-09T03:00:00.000Z";

function actions(db: Database, hostId: string, at: string) {
  return createBackupActions({
    db,
    localHostId: hostId,
    daemonVersion: "test",
    now: () => at,
    assertLocalWritable: () => {},
  });
}

test("portable workflow execution history cannot resume live effects after restore", () => {
  const source = new Database(":memory:");
  initializeDaemonDatabase(source);
  const childExecutable: WorkflowExecutableDocument = {
    documentSchemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
    title: "Child workflow",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
  const childDigest = workflowExecutableDigest(childExecutable);
  const rootExecutable = {
    documentSchemaVersion: 3,
    title: "Root workflow",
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
        target: { workflowId: "child-workflow", version: 1, digest: childDigest },
        execution: { kind: "inherit_root" },
        inputBindings: [],
        outputBindings: [],
      },
      {
        id: "repeat-child",
        title: "Repeat child",
        kind: "repeat",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
        target: { workflowId: "child-workflow", version: 1, digest: childDigest },
        execution: { kind: "inherit_root" },
        inputBindings: [],
        outputBindings: [],
        until: { kind: "child_output_equals", outputId: "done", value: true },
        maxIterations: 2,
        timeoutMs: 60_000,
        onExhausted: "fail",
        onTimeout: "needs_attention",
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  } as unknown as WorkflowExecutableDocument;
  const rootDigest = workflowExecutableDigest(rootExecutable);
  const providerConfigDigest = "a".repeat(64);
  const profileDigest = workflowExecutionProfileDigest({
    id: "codex-readonly",
    version: 1,
    title: "Codex read-only",
    providerInstanceId: "codex-app-server",
    providerTransport: "codex-app-server",
    providerConfigDigest,
    runtimeAdapter: "codex-cli",
    runtimeMode: "approval-required",
    model: "gpt-6-astra",
  });
  source.exec(`
    INSERT INTO workflow_execution_profiles
      (id, version, title, provider_instance_id, provider_transport, provider_config_digest,
       runtime_adapter, runtime_mode, model, digest, created_by_json, created_at)
    VALUES
      ('codex-readonly', 1, 'Codex read-only', 'codex-app-server', 'codex-app-server',
       '${providerConfigDigest}', 'codex-cli', 'approval-required', 'gpt-6-astra',
       '${profileDigest}', '{"kind":"human","id":"founder"}', '${EXPORTED_AT}');
    INSERT INTO workflow_execution_runs
      (id, workflow_id, workflow_version, workflow_digest, status, version_snapshot_json,
       resolved_executions_json, inputs_json, outputs_json, started_by_json, created_at, updated_at)
    VALUES
      ('run-1', 'workflow-1', 1, 'digest-1', 'waiting_human', '{}', '{}', '{}', '{}', '{}',
       '${EXPORTED_AT}', '${EXPORTED_AT}');
    INSERT INTO workflow_execution_steps
      (run_id, step_id, ordinal, kind, status, attempt, inputs_json, outputs_json, updated_at)
    VALUES ('run-1', 'step-1', 0, 'agent', 'running', 1, '{}', '{}', '${EXPORTED_AT}');
    INSERT INTO workflow_execution_attempts
      (id, run_id, step_id, attempt, attempt_fence, effect_id, status, started_at, updated_at)
    VALUES
      ('attempt-1', 'run-1', 'step-1', 1, 'fence-1', 'effect-1', 'running',
       '${EXPORTED_AT}', '${EXPORTED_AT}');
    INSERT INTO workflow_execution_steps
      (run_id, step_id, ordinal, kind, status, attempt, inputs_json, outputs_json, updated_at)
    VALUES ('run-1', 'step-2', 1, 'action', 'failed', 1, '{}', '{}', '${EXPORTED_AT}');
    INSERT INTO workflow_execution_steps
      (run_id, step_id, ordinal, kind, status, attempt, inputs_json, outputs_json, updated_at)
    VALUES ('run-1', 'invoke-child', 2, 'invoke', 'waiting_child', 0, '{}', '{}',
            '${EXPORTED_AT}');
    INSERT INTO workflow_execution_steps
      (run_id, step_id, ordinal, kind, status, attempt, inputs_json, outputs_json, updated_at)
    VALUES ('run-1', 'repeat-child', 3, 'repeat', 'waiting_child', 0, '{}', '{}',
            '${EXPORTED_AT}');
    INSERT INTO workflow_execution_steps
      (run_id, step_id, ordinal, kind, status, attempt, inputs_json, outputs_json, updated_at)
    VALUES ('run-1', 'wait-open', 4, 'external_wait', 'waiting_external', 0, '{}', '{}',
            '${EXPORTED_AT}');
    INSERT INTO workflow_execution_steps
      (run_id, step_id, ordinal, kind, status, attempt, inputs_json, outputs_json, updated_at)
    VALUES ('run-1', 'wait-matched', 5, 'external_wait', 'succeeded', 0, '{}', '{}',
            '${EXPORTED_AT}');
    INSERT INTO workflow_execution_runs
      (id, workflow_id, workflow_version, workflow_digest, status, version_snapshot_json,
       resolved_executions_json, inputs_json, outputs_json, started_by_json, created_at, updated_at)
    VALUES
      ('run-pre-controller', 'workflow-pre-controller', 1, 'digest-pre-controller',
       'waiting_child', '{}', '{}', '{}', '{}', '{}', '${EXPORTED_AT}', '${EXPORTED_AT}');
    INSERT INTO workflow_execution_steps
      (run_id, step_id, ordinal, kind, status, attempt, inputs_json, outputs_json, updated_at)
    VALUES ('run-pre-controller', 'legacy-repeat', 0, 'repeat', 'waiting_child', 0, '{}', '{}',
            '${EXPORTED_AT}');
    INSERT INTO workflow_execution_attempts
      (id, run_id, step_id, attempt, attempt_fence, effect_id, status, failure_json,
       started_at, updated_at, completed_at)
    VALUES
      ('attempt-2', 'run-1', 'step-2', 1, 'fence-2', 'effect-2', 'unknown_completion',
       '{"classification":"unknown_completion"}', '${EXPORTED_AT}', '${EXPORTED_AT}',
       '${EXPORTED_AT}');
    INSERT INTO workflow_execution_recovery_events
      (id, idempotency_key, request_digest, run_id, step_id, attempt_id, attempt, effect_id,
       expected_attempt_fence, action, outcome, actor_json, reason, receipt_json, receipt_digest,
       created_at)
    VALUES
      ('recovery-1', 'recovery-key-1', 'recovery-request-digest', 'run-1', 'step-2',
       'attempt-2', 1, 'effect-2', 'fence-2', 'reconcile', 'still_unknown',
       '{"id":"founder","kind":"human"}', 'No authoritative completion receipt yet.',
       NULL, NULL, '${EXPORTED_AT}');
    INSERT INTO workflow_execution_decisions
      (id, run_id, step_id, status, question, input_schema_json, outcomes_json, requested_at)
    VALUES ('decision-1', 'run-1', 'step-1', 'open', 'Continue?', '{}', '[]', '${EXPORTED_AT}');
    INSERT INTO workflow_execution_artifacts
      (id, run_id, step_id, kind, name, uri, digest, applicability_json, created_at)
    VALUES
      ('artifact-1', 'run-1', 'step-1', 'reference', 'Local report',
       '/Users/private/report.md', 'artifact-digest', '{}', '${EXPORTED_AT}');
  `);
  source
    .prepare(
      `UPDATE workflow_execution_runs
       SET workflow_digest = ?, version_snapshot_json = ?
       WHERE id = 'run-1'`,
    )
    .run(
      rootDigest,
      canonicalWorkflowJson({
        workflowId: "workflow-1",
        version: 1,
        digest: rootDigest,
        sourceDraftRevision: 0,
        executableSnapshot: canonicalWorkflowJson(rootExecutable),
        executable: rootExecutable,
      }),
    );
  let invocationFence = 0;
  const invocations = createWorkflowInvocationStore({
    db: source,
    newFence: () => `invocation-fence-${++invocationFence}`,
    now: () => EXPORTED_AT,
  });
  invocations.sealRootPacks({
    rootRunId: "run-1",
    closure: { versions: [{ workflowId: "child-workflow", version: 1 }] },
    resolution: { resolvedExecutions: {}, resolvedActions: {} },
    createdAt: EXPORTED_AT,
  });
  const reservation = invocations.reserve({
    rootRunId: "run-1",
    parentRunId: "run-1",
    parentStepId: "invoke-child",
    invocationIndex: 0,
    target: { workflowId: "child-workflow", version: 1, digest: childDigest },
    inputs: {},
    versionSnapshot: {
      workflowId: "child-workflow",
      version: 1,
      digest: childDigest,
      sourceDraftRevision: 0,
      executableSnapshot: canonicalWorkflowJson(childExecutable),
      executable: childExecutable,
    },
    resolution: { resolvedExecutions: {}, resolvedActions: {} },
    createdAt: EXPORTED_AT,
  }).reservation;
  const claimed = invocations.claim({
    id: reservation.id,
    leaseOwner: "worker-1",
    claimedAt: EXPORTED_AT,
    leaseExpiresAt: "2026-09-09T04:00:00.000Z",
  });
  expect(claimed.claimed).toBe(true);
  if (!claimed.claimed) throw new Error("fixture");
  const childRunId = workflowInvocationChildRunId(reservation.id);
  source
    .prepare(
      `INSERT INTO workflow_execution_runs
       (id, workflow_id, workflow_version, workflow_digest, status, version_snapshot_json,
        resolved_executions_json, resolved_action_executions_json, trigger_provenance_json,
        inputs_json, outputs_json, started_by_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'running', ?, '{}', '{}', ?, '{}', '{}', '{}', ?, ?)`,
    )
    .run(
      childRunId,
      reservation.target.workflowId,
      reservation.target.version,
      reservation.target.digest,
      reservation.childVersionJson,
      canonicalWorkflowJson(workflowInvocationChildProvenance(reservation)),
      EXPORTED_AT,
      EXPORTED_AT,
    );
  expect(
    invocations.attachClaimedChild({
      id: reservation.id,
      claimFence: claimed.reservation.claimFence!,
      claimGeneration: claimed.reservation.claimGeneration,
      leaseOwner: "worker-1",
      attachedAt: EXPORTED_AT,
    }).adopted,
  ).toBe(true);

  const controls = createWorkflowControlRuntimeStore({ db: source });
  const rootPacks = invocations.getRootPacks("run-1")!;
  const childVersionSnapshot = {
    workflowId: "child-workflow",
    version: 1,
    digest: childDigest,
    sourceDraftRevision: 0,
    executableSnapshot: canonicalWorkflowJson(childExecutable),
    executable: childExecutable,
  };
  const controlInvocationPort = {
    reserve(input: {
      rootRunId: string;
      parentRunId: string;
      parentStepId: string;
      invocationIndex: number;
      target: { workflowId: string; version: number; digest: string };
      inputs: Readonly<Record<string, unknown>>;
    }) {
      return {
        id: invocations.reserve({
          ...input,
          versionSnapshot: childVersionSnapshot,
          resolution: { resolvedExecutions: {}, resolvedActions: {} },
          createdAt: EXPORTED_AT,
        }).reservation.id,
      };
    },
    readKnownResult(invocationId: string) {
      const stored = invocations.get(invocationId);
      if (
        !stored?.childRunId ||
        !stored.resultDigest ||
        !stored.resultJson ||
        !stored.completedAt ||
        (stored.status !== "succeeded" && stored.status !== "failed")
      ) {
        return undefined;
      }
      const result = JSON.parse(stored.resultJson) as {
        status: "succeeded" | "failed";
        outputs: Readonly<Record<string, unknown>>;
      };
      return {
        status: result.status,
        childRunId: stored.childRunId,
        resultDigest: stored.resultDigest,
        outputs: result.outputs,
        completedAt: stored.completedAt,
      };
    },
  };
  const repeat = source.transaction(
    () =>
      controls.openRepeat({
        rootRunId: "run-1",
        runId: "run-1",
        stepId: "repeat-child",
        rootClosureDigest: rootPacks.closureDigest,
        rootResolutionDigest: rootPacks.resolutionDigest,
        target: { workflowId: "child-workflow", version: 1, digest: childDigest },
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
        maxIterations: 2,
        timeoutMs: 60_000,
        onExhausted: "fail",
        onTimeout: "needs_attention",
        rootCreatedAt: EXPORTED_AT,
        rootMaxDurationMs: 120_000,
        openedAt: EXPORTED_AT,
      }).repeat,
  )();
  const repeatInvocationId = source.transaction(
    () =>
      controls.reserveNextIteration({
        id: repeat.id,
        reservedAt: EXPORTED_AT,
        invocations: controlInvocationPort,
      }).invocationId!,
  )();
  const repeatReservation = invocations.get(repeatInvocationId)!;
  const repeatClaim = invocations.claim({
    id: repeatInvocationId,
    leaseOwner: "repeat-worker",
    claimedAt: EXPORTED_AT,
    leaseExpiresAt: "2026-09-09T04:00:00.000Z",
  });
  expect(repeatClaim.claimed).toBe(true);
  if (!repeatClaim.claimed) throw new Error("fixture");
  const repeatChildRunId = workflowInvocationChildRunId(repeatInvocationId);
  source
    .prepare(
      `INSERT INTO workflow_execution_runs
       (id, workflow_id, workflow_version, workflow_digest, status, version_snapshot_json,
        resolved_executions_json, resolved_action_executions_json, trigger_provenance_json,
        inputs_json, outputs_json, started_by_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'running', ?, '{}', '{}', ?, ?, '{}', '{}', ?, ?)`,
    )
    .run(
      repeatChildRunId,
      repeatReservation.target.workflowId,
      repeatReservation.target.version,
      repeatReservation.target.digest,
      repeatReservation.childVersionJson,
      canonicalWorkflowJson(workflowInvocationChildProvenance(repeatReservation)),
      repeatReservation.inputJson,
      EXPORTED_AT,
      EXPORTED_AT,
    );
  expect(
    invocations.attachClaimedChild({
      id: repeatInvocationId,
      claimFence: repeatClaim.reservation.claimFence!,
      claimGeneration: repeatClaim.reservation.claimGeneration,
      leaseOwner: "repeat-worker",
      attachedAt: EXPORTED_AT,
    }).adopted,
  ).toBe(true);
  const repeatOutputs = { nextDraft: "second", status: "again" };
  source
    .prepare(
      `UPDATE workflow_execution_runs
       SET status = 'succeeded', outputs_json = ?, completed_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(canonicalWorkflowJson(repeatOutputs), EXPORTED_AT, EXPORTED_AT, repeatChildRunId);
  const completedRepeatInvocation = invocations.reconcileStoredChildOutcome({
    id: repeatInvocationId,
    reconciledAt: EXPORTED_AT,
  }).reservation;
  source.transaction(() =>
    controls.foldIterationResult({
      id: repeat.id,
      invocationId: repeatInvocationId,
      result: {
        status: "succeeded",
        childRunId: repeatChildRunId,
        resultDigest: completedRepeatInvocation.resultDigest!,
        outputs: repeatOutputs,
        completedAt: EXPORTED_AT,
      },
      invocations: controlInvocationPort,
    }),
  )();

  const authority = {
    definitionId: "github",
    definitionVersion: 3,
    bindingDigest: "sha256:binding-1",
  };
  const matchedReceipt = {
    id: "receipt-matched",
    contract: { capabilityId: "pull_request.merged", version: 1 },
    integrationId: "github-main",
    factId: "pull-request-7",
    factDigest: "sha256:matched-fact" as const,
    fields: { action: "merged", headSha: "abc123" },
    actor: { kind: "system" as const, id: "github-adapter" },
    observedAt: "2026-09-09T01:59:58.000Z",
    acceptedAt: "2026-09-09T01:59:59.000Z",
  } satisfies WorkflowTriggerReceipt;
  source
    .prepare(
      `INSERT INTO workflow_trigger_receipts
       (id, event_capability_id, event_contract_version, integration_id, fact_id,
        fact_digest, fields_json, actor_json, observed_at, accepted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      matchedReceipt.id,
      matchedReceipt.contract.capabilityId,
      matchedReceipt.contract.version,
      matchedReceipt.integrationId,
      matchedReceipt.factId,
      matchedReceipt.factDigest,
      canonicalWorkflowJson(matchedReceipt.fields),
      canonicalWorkflowJson(matchedReceipt.actor),
      matchedReceipt.observedAt,
      matchedReceipt.acceptedAt,
    );
  source
    .prepare(
      `INSERT INTO workflow_trigger_receipt_ingress_authority
       (receipt_id, definition_id, definition_version, binding_digest, recorded_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      matchedReceipt.id,
      authority.definitionId,
      authority.definitionVersion,
      authority.bindingDigest,
      matchedReceipt.acceptedAt,
    );
  const waitInput = (stepId: string) => ({
    rootRunId: "run-1",
    runId: "run-1",
    stepId,
    eventContract: matchedReceipt.contract,
    integrationId: matchedReceipt.integrationId,
    ingressAuthority: authority,
    predicates: [{ fieldId: "action", operator: "equals" as const, value: "merged" }],
    correlation: { kind: "fact" as const, value: matchedReceipt.factId },
    applicability: { kind: "run" as const },
    outputBindings: [{ fieldId: "headSha", stepOutputId: "mergedHead" }],
    timeoutMs: 60_000,
    onTimeout: "fail" as const,
    notBeforeAt: "2026-09-09T01:59:00.000Z",
    rootCreatedAt: EXPORTED_AT,
    rootMaxDurationMs: 120_000,
    openedAt: EXPORTED_AT,
  });
  const openWait = source.transaction(
    () => controls.openExternalWaitAndScan({ wait: waitInput("wait-open"), receipts: [] }).wait,
  )();
  const historicalMatchedWait = source.transaction(
    () =>
      controls.openExternalWaitAndScan({
        wait: waitInput("wait-matched"),
        receipts: [matchedReceipt],
      }).wait,
  )();
  expect(historicalMatchedWait.status).toBe("matched");

  invocations.reserve({
    rootRunId: "run-1",
    parentRunId: "run-1",
    parentStepId: "repeat-child",
    invocationIndex: 2,
    target: { workflowId: "child-workflow", version: 1, digest: childDigest },
    inputs: {},
    versionSnapshot: {
      workflowId: "child-workflow",
      version: 1,
      digest: childDigest,
      sourceDraftRevision: 0,
      executableSnapshot: canonicalWorkflowJson(childExecutable),
      executable: childExecutable,
    },
    resolution: { resolvedExecutions: {}, resolvedActions: {} },
    createdAt: EXPORTED_AT,
  });

  const restartedControls = createWorkflowControlRuntimeStore({ db: source });
  expect(restartedControls.listRecoverableRepeats().map((item) => item.id)).toEqual([repeat.id]);
  expect(restartedControls.listRecoverableWaits().map((item) => item.id)).toEqual([openWait.id]);

  const bundle = actions(source, "source-host", EXPORTED_AT).exportBackup();
  expect(bundle.tables.workflow_execution_artifacts[0]?.uri).toBeNull();
  expect(bundle.tables.workflow_execution_profiles).toHaveLength(1);
  expect(bundle.tables.workflow_execution_attempts[1]?.failure_json).toBe(
    '{"classification":"unknown_completion"}',
  );
  expect(bundle.tables.workflow_execution_recovery_events).toHaveLength(1);
  expect(bundle.tables.workflow_invocations[0]?.status).toBe("child_attached");
  expect(bundle.tables.workflow_execution_repeats).toHaveLength(1);
  expect(bundle.tables.workflow_execution_repeat_results).toEqual([
    expect.objectContaining({
      repeat_id: repeat.id,
      iteration: 1,
      invocation_id: repeatInvocationId,
      outcome: "continue",
      predicate_value_json: canonicalWorkflowJson("again"),
      predicate_value_digest: workflowCanonicalDigest("again"),
    }),
  ]);
  expect(bundle.tables.workflow_execution_external_waits).toHaveLength(2);
  expect(
    bundle.tables.workflow_execution_external_waits.find(
      (wait) => wait.id === historicalMatchedWait.id,
    ),
  ).toEqual(
    expect.objectContaining({
      status: "matched",
      matched_receipt_id: matchedReceipt.id,
      output_json: canonicalWorkflowJson({ mergedHead: "abc123" }),
    }),
  );
  expect("workflow_trigger_receipts" in bundle.tables).toBe(false);
  expect("workflow_trigger_receipt_ingress_authority" in bundle.tables).toBe(false);

  const expectRejected = (mutate: (copy: typeof bundle) => void) => {
    const copy = structuredClone(bundle);
    mutate(copy);
    const rejected = new Database(":memory:");
    initializeDaemonDatabase(rejected);
    expect(() =>
      actions(rejected, "rejected-host", IMPORTED_AT).importBackup({
        bundle: copy,
        mode: "merge",
      }),
    ).toThrow();
    rejected.close();
  };
  expectRejected((copy) => {
    copy.tables.workflow_invocation_root_packs[0]!.closure_json = '{ "tampered": true }';
  });
  expectRejected((copy) => {
    copy.tables.workflow_invocations[0]!.input_digest = "sha256:tampered";
  });
  expectRejected((copy) => {
    copy.tables.workflow_execution_repeats[0]!.controller_digest = "fnv1a64:tampered";
  });
  expectRejected((copy) => {
    copy.tables.workflow_execution_repeat_results[0]!.predicate_value_digest = "fnv1a64:tampered";
  });
  expectRejected((copy) => {
    const repeat = copy.tables.workflow_execution_repeats[0]!;
    const result = copy.tables.workflow_execution_repeat_results[0]!;
    result.predicate_value_json = repeat.predicate_value_json;
    result.predicate_value_digest = workflowCanonicalDigest(
      JSON.parse(String(repeat.predicate_value_json)),
    );
  });
  for (const field of [
    "terminal_reason",
    "output_digest",
    "final_invocation_id",
    "completed_at",
    "cancelled_at",
  ] as const) {
    expectRejected((copy) => {
      copy.tables.workflow_execution_repeats[0]![field] = field.endsWith("_at")
        ? EXPORTED_AT
        : `invalid-${field}`;
    });
  }
  for (const status of [
    "succeeded",
    "failed",
    "exhausted",
    "timed_out",
    "cancelled",
    "needs_attention",
  ]) {
    expectRejected((copy) => {
      copy.tables.workflow_execution_repeats[0]!.status = status;
    });
  }
  expectRejected((copy) => {
    const matched = copy.tables.workflow_execution_external_waits.find(
      (wait) => wait.status === "matched",
    )!;
    matched.output_digest = "fnv1a64:tampered";
  });
  expectRejected((copy) => {
    const child = copy.tables.workflow_execution_runs.find((run) => run.id === childRunId)!;
    child.workflow_id = "different-child";
  });
  expectRejected((copy) => {
    const child = copy.tables.workflow_execution_runs.find((run) => run.id === childRunId)!;
    child.trigger_provenance_json = '{"kind":"manual"}';
  });
  expectRejected((copy) => {
    copy.tables.workflow_execution_recovery_events[0]!.expected_attempt_fence = "wrong-fence";
  });
  expectRejected((copy) => {
    const parent = copy.tables.workflow_execution_steps.find(
      (step) => step.run_id === "run-1" && step.step_id === "invoke-child",
    )!;
    parent.kind = "agent";
  });
  expectRejected((copy) => {
    const root = copy.tables.workflow_execution_runs.find((run) => run.id === "run-1")!;
    const version = JSON.parse(String(root.version_snapshot_json)) as Record<string, unknown>;
    version.sourceDraftRevision = "evil";
    root.version_snapshot_json = canonicalWorkflowJson(version);
  });
  expectRejected((copy) => {
    const root = copy.tables.workflow_execution_runs.find((run) => run.id === "run-1")!;
    const version = JSON.parse(String(root.version_snapshot_json)) as {
      digest: string;
      executableSnapshot: string;
      executable: WorkflowExecutableDocument;
    };
    const repeat = version.executable.steps.find((step) => step.id === "repeat-child") as Extract<
      (typeof version.executable.steps)[number],
      { kind: "repeat" }
    >;
    repeat.maxIterations = 1;
    version.executableSnapshot = canonicalWorkflowJson(version.executable);
    version.digest = workflowExecutableDigest(version.executable);
    root.workflow_digest = version.digest;
    root.version_snapshot_json = canonicalWorkflowJson(version);
  });
  expectRejected((copy) => {
    copy.tables.workflow_invocations = [];
  });

  const preControlBundle = structuredClone(bundle);
  const preControlTables = (preControlBundle as unknown as { tables: Record<string, unknown> })
    .tables;
  delete preControlTables.workflow_execution_repeats;
  delete preControlTables.workflow_execution_repeat_results;
  delete preControlTables.workflow_execution_external_waits;
  const preControlDestination = new Database(":memory:");
  initializeDaemonDatabase(preControlDestination);
  actions(preControlDestination, "pre-control-destination", IMPORTED_AT).importBackup({
    bundle: preControlBundle,
    mode: "merge",
  });
  expect(
    preControlDestination.prepare("SELECT COUNT(*) AS count FROM workflow_execution_repeats").get(),
  ).toEqual({ count: 0 });
  preControlDestination.close();

  const legacyV1 = structuredClone(bundle);
  for (const run of legacyV1.tables.workflow_execution_runs) {
    delete run.resolved_action_executions_json;
    delete run.trigger_provenance_json;
  }
  const legacyDestination = new Database(":memory:");
  initializeDaemonDatabase(legacyDestination);
  actions(legacyDestination, "legacy-destination", IMPORTED_AT).importBackup({
    bundle: legacyV1,
    mode: "merge",
  });
  expect(
    legacyDestination
      .prepare(
        `SELECT resolved_action_executions_json, trigger_provenance_json
         FROM workflow_execution_runs WHERE id = ?`,
      )
      .get(childRunId),
  ).toEqual({
    resolved_action_executions_json: "{}",
    trigger_provenance_json: canonicalWorkflowJson(workflowInvocationChildProvenance(reservation)),
  });
  legacyDestination.close();

  const destination = new Database(":memory:");
  initializeDaemonDatabase(destination);
  actions(destination, "destination-host", IMPORTED_AT).importBackup({ bundle, mode: "merge" });

  const collision = structuredClone(bundle);
  collision.tables.workflow_invocations[0]!.created_at = "2026-09-09T01:59:00.000Z";
  expect(() =>
    actions(destination, "destination-host", IMPORTED_AT).importBackup({
      bundle: collision,
      mode: "merge",
    }),
  ).toThrow(/identity collision/u);

  expect(
    destination.prepare("SELECT status FROM workflow_execution_runs WHERE id = 'run-1'").get(),
  ).toEqual({ status: "cancelled" });
  expect(destination.prepare("SELECT status FROM workflow_execution_steps").get()).toEqual({
    status: "cancelled",
  });
  expect(destination.prepare("SELECT status FROM workflow_execution_attempts").get()).toEqual({
    status: "cancelled",
  });
  expect(destination.prepare("SELECT status FROM workflow_execution_decisions").get()).toEqual({
    status: "cancelled",
  });
  expect(
    destination
      .prepare(
        "SELECT status, lease_owner, lease_expires_at, cancellation_reason FROM workflow_invocations",
      )
      .get(),
  ).toEqual({
    status: "cancelled",
    lease_owner: null,
    lease_expires_at: null,
    cancellation_reason: "Restored as historical state without a live invocation worker.",
  });
  expect(
    createWorkflowInvocationStore({
      db: destination,
      newFence: () => "unused",
      now: () => IMPORTED_AT,
    }).get(reservation.id)?.status,
  ).toBe("cancelled");
  expect(
    destination
      .prepare(
        `SELECT started_iterations, completed_iterations, active_invocation_id, status,
                resume_state, interrupted_at
         FROM workflow_execution_repeats WHERE id = ?`,
      )
      .get(repeat.id),
  ).toEqual({
    started_iterations: 1,
    completed_iterations: 1,
    active_invocation_id: null,
    status: "running",
    resume_state: "imported_interrupted",
    interrupted_at: IMPORTED_AT,
  });
  expect(
    destination
      .prepare(
        `SELECT repeat_id, iteration, invocation_id, child_run_id, child_result_digest,
                predicate_value_json, predicate_value_digest, predicate_matched,
                mapped_output_digest, outcome, completed_at
         FROM workflow_execution_repeat_results WHERE repeat_id = ?`,
      )
      .get(repeat.id),
  ).toEqual(bundle.tables.workflow_execution_repeat_results[0]);
  expect(
    destination
      .prepare(
        "SELECT status, resume_state, interrupted_at FROM workflow_execution_external_waits WHERE id = ?",
      )
      .get(openWait.id),
  ).toEqual({
    status: "open",
    resume_state: "imported_interrupted",
    interrupted_at: IMPORTED_AT,
  });
  expect(
    destination
      .prepare(
        `SELECT status, matched_receipt_id, matched_fact_digest, output_json, output_digest,
                resume_state, interrupted_at
         FROM workflow_execution_external_waits WHERE id = ?`,
      )
      .get(historicalMatchedWait.id),
  ).toEqual({
    status: "matched",
    matched_receipt_id: matchedReceipt.id,
    matched_fact_digest: matchedReceipt.factDigest,
    output_json: canonicalWorkflowJson({ mergedHead: "abc123" }),
    output_digest: workflowCanonicalDigest({ mergedHead: "abc123" }),
    resume_state: "eligible",
    interrupted_at: null,
  });
  expect(
    destination.prepare("SELECT COUNT(*) AS count FROM workflow_trigger_receipts").get(),
  ).toEqual({
    count: 0,
  });
  expect(
    destination
      .prepare("SELECT COUNT(*) AS count FROM workflow_trigger_receipt_ingress_authority")
      .get(),
  ).toEqual({ count: 0 });
  const restoredControls = createWorkflowControlRuntimeStore({ db: destination });
  expect(restoredControls.listRecoverableRepeats()).toEqual([]);
  expect(restoredControls.listRecoverableWaits()).toEqual([]);
  expect(
    destination.transaction(() =>
      restoredControls.reserveNextIteration({
        id: repeat.id,
        reservedAt: IMPORTED_AT,
        invocations: {
          reserve() {
            throw new Error("imported repeat attempted to reserve an invocation");
          },
          readKnownResult() {
            return undefined;
          },
        },
      }),
    )().created,
  ).toBe(false);
  expect(
    destination.transaction(() =>
      restoredControls.cancelRepeat({
        id: repeat.id,
        reason: "must stay inert",
        cancelledAt: IMPORTED_AT,
      }),
    )().applied,
  ).toBe(false);
  expect(
    destination.transaction(() =>
      restoredControls.cancelExternalWait({
        id: openWait.id,
        reason: "must stay inert",
        cancelledAt: IMPORTED_AT,
      }),
    )().applied,
  ).toBe(false);
  expect(
    destination
      .prepare("SELECT status FROM workflow_execution_runs WHERE id = 'run-pre-controller'")
      .get(),
  ).toEqual({ status: "cancelled" });
  expect(
    destination
      .prepare(
        `SELECT COUNT(*) AS count FROM workflow_execution_repeats
         WHERE root_run_id = 'run-pre-controller'`,
      )
      .get(),
  ).toEqual({ count: 0 });
  expect(
    destination
      .prepare(
        `SELECT COUNT(*) AS count FROM workflow_invocations
         WHERE root_run_id = 'run-pre-controller'`,
      )
      .get(),
  ).toEqual({ count: 0 });
  expect(
    destination.prepare("SELECT COUNT(*) AS count FROM workflow_invocation_root_packs").get(),
  ).toEqual({
    count: 1,
  });
  expect(
    destination.prepare("SELECT COUNT(*) AS count FROM workflow_execution_recovery_events").get(),
  ).toEqual({
    count: 1,
  });
  expect(
    destination
      .prepare("SELECT failure_json FROM workflow_execution_attempts WHERE id = 'attempt-2'")
      .get(),
  ).toEqual({ failure_json: '{"classification":"unknown_completion"}' });
  expect(
    destination
      .prepare("SELECT cancellation_reason FROM workflow_execution_runs WHERE id = 'run-1'")
      .get(),
  ).toEqual({ cancellation_reason: "Restored as historical state without live effects." });
  expect(
    destination.prepare("SELECT id, version, model FROM workflow_execution_profiles").get(),
  ).toEqual({ id: "codex-readonly", version: 1, model: "gpt-6-astra" });
  expect(
    createWorkflowExecutionProfileStore({ db: destination }).get("codex-readonly", 1)?.digest,
  ).toBe(profileDigest);

  source.close();
  destination.close();
});
