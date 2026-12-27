import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  type WorkflowExecutionAttempt,
  type WorkflowExecutionDecision,
  type WorkflowExecutionRecoveryEvent,
  type WorkflowExecutionRun,
} from "@agent-canvas/shared";
import { workflowAttentionListResponseSchema } from "@agent-canvas/shared/schemas/workflow-attention";
import type { WorkflowAgentExecutionRecord } from "./agent-runtime-contract";
import { createWorkflowAttentionReadModel, projectWorkflowAttention } from "./attention-read-model";
import { initializeDaemonDatabase } from "../db/schema";
import { createWorkflowExecutionStore } from "./execution-store";

const T0 = "2026-09-09T03:00:00.000Z";

function attempt(
  id: string,
  stepId: string,
  status: WorkflowExecutionAttempt["status"],
  ordinal = 1,
  overrides: Partial<WorkflowExecutionAttempt> = {},
): WorkflowExecutionAttempt {
  return {
    id,
    runId: "run-1",
    stepId,
    attempt: ordinal,
    attemptFence: `fence-${id}`,
    effectId: `effect-${id}`,
    status,
    error: status === "succeeded" ? undefined : `${id} detail`,
    startedAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function run(overrides: Partial<WorkflowExecutionRun> = {}): WorkflowExecutionRun {
  return {
    id: "run-1",
    workflowId: "workflow-1",
    workflowVersion: 1,
    workflowDigest: "workflow-digest",
    status: "running",
    versionSnapshot: {
      workflowId: "workflow-1",
      version: 1,
      digest: "workflow-digest",
      sourceDraftRevision: 1,
      executableSnapshot: "{}",
      executable: {
        documentSchemaVersion: 1,
        title: "Attention fixture",
        triggers: [{ id: "manual", kind: "manual" }],
        inputs: [],
        outputs: [],
        steps: [],
        dataBindings: [],
        policies: { failureMode: "fail_fast" },
      },
    },
    resolvedExecutions: {},
    resolvedActions: {},
    inputs: {},
    outputs: {},
    steps: [],
    attempts: [],
    decisions: [],
    evidence: [],
    artifacts: [],
    startedBy: { kind: "human", id: "operator" },
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function execution(
  sourceAttempt: WorkflowExecutionAttempt,
  overrides: Partial<WorkflowAgentExecutionRecord>,
): WorkflowAgentExecutionRecord {
  return {
    id: `executor-${sourceAttempt.id}`,
    effectId: sourceAttempt.effectId,
    runId: sourceAttempt.runId,
    stepId: sourceAttempt.stepId,
    attempt: sourceAttempt.attempt,
    attemptFence: sourceAttempt.attemptFence!,
    state: "running",
    request: {} as WorkflowAgentExecutionRecord["request"],
    execution: {} as WorkflowAgentExecutionRecord["execution"],
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function recoveryEvent(
  sourceAttempt: WorkflowExecutionAttempt,
  outcome: WorkflowExecutionRecoveryEvent["outcome"],
  overrides: Partial<WorkflowExecutionRecoveryEvent> = {},
): WorkflowExecutionRecoveryEvent {
  return {
    id: `recovery-${sourceAttempt.id}`,
    idempotencyKey: `idempotency-${sourceAttempt.id}`,
    requestDigest: "c".repeat(64),
    runId: sourceAttempt.runId,
    stepId: sourceAttempt.stepId,
    attemptId: sourceAttempt.id,
    attempt: sourceAttempt.attempt,
    effectId: sourceAttempt.effectId,
    expectedAttemptFence: sourceAttempt.attemptFence!,
    action: outcome === "failed_by_human" ? "fail" : "reconcile",
    outcome,
    actor: { kind: "human", id: "operator" },
    reason: "Resolve the exact retained attempt.",
    ...(outcome === "failed_by_human"
      ? {}
      : {
          receipt: {
            kind: "reconciliation" as const,
            source: "provider",
            reference: `provider-${sourceAttempt.id}`,
            digest: "d".repeat(64),
            observedAt: T0,
          },
          receiptDigest: "e".repeat(64),
        }),
    createdAt: T0,
    ...overrides,
  };
}

function pausedAgentRun(
  sourceAttempt: WorkflowExecutionAttempt,
  retrySafety: "automatic_safe" | "manual_only" | "never" = "manual_only",
): WorkflowExecutionRun {
  const stepId = sourceAttempt.stepId;
  const executable = run().versionSnapshot.executable;
  if (executable.documentSchemaVersion === 4 || executable.documentSchemaVersion === 5)
    throw new Error("Expected legacy fixture");
  return run({
    status: "waiting_human",
    versionSnapshot: {
      ...run().versionSnapshot,
      executable: {
        ...executable,
        steps: [
          {
            id: stepId,
            title: "Recover provider result",
            kind: "agent",
            objective: "Return a bounded result.",
            dependsOn: [],
            dependencyJoin: "all",
            inputPorts: [],
            outputPorts: [],
            execution: {
              profileId: "default",
              context: { kind: "run_default" },
              capabilityReferences: [{ capabilityId: "workspace.recover", version: 1 }],
              skillReferences: [],
              mcpReferences: [],
              authority: { mode: "read_only" },
              limits: {},
              resultContract: { acceptance: "accept_valid_report" },
            },
          },
        ],
        policies: {
          failureMode: "fail_fast",
          defaultRetry: { maxAttempts: 2, backoffMs: 0 },
        },
      },
    },
    resolvedExecutions: {
      [stepId]: {
        hostId: "host-1",
        contextId: "context-1",
        runtimeAdapter: "codex-cli",
        providerInstanceId: "codex-app-server",
        providerTransport: "codex-app-server",
        providerConfigDigest: "a".repeat(64),
        runtimeMode: "approval-required",
        profileId: "default",
        capabilityReferences: [{ capabilityId: "workspace.recover", version: 1 }],
        capabilities: [
          {
            capabilityId: "workspace.recover",
            version: 1,
            title: "Recover workspace",
            effect: "read",
            access: {
              authorityModes: ["read"],
              providerTransports: ["codex-app-server"],
              runtimeModes: ["approval-required"],
            },
            recovery: {
              retrySafety,
              reconciliation: {
                kind: "registered",
                reconcilerId: "agent_runtime.structured_result",
                version: 1,
              },
            },
            inputSchema: { type: "object" },
            outputSchema: { type: "object" },
            digest: "b".repeat(64),
          },
        ],
        skillReferences: [],
        mcpReferences: [],
        authority: { mode: "read_only" },
        limits: {},
      },
    },
    steps: [
      {
        runId: "run-1",
        stepId,
        kind: "agent",
        status: "waiting_human",
        attempt: sourceAttempt.attempt,
        inputs: {},
        outputs: {},
        updatedAt: T0,
      },
    ],
    attempts: [sourceAttempt],
  });
}

describe("workflow attention projection", () => {
  test("projects an open workflow decision and closes it only when source truth changes", () => {
    const decision: WorkflowExecutionDecision = {
      id: "decision-1",
      runId: "run-1",
      stepId: "approve",
      status: "open",
      question: "Continue?",
      inputSchema: { type: "object", additionalProperties: false },
      outcomes: [{ id: "yes", label: "Yes", response: "approve", runOutcome: "continue" }],
      requestedAt: T0,
    };
    const sourceRun = run({ status: "waiting_human", decisions: [decision] });
    const projected = projectWorkflowAttention({ runs: [sourceRun], agentExecutions: [] });

    expect(projected.items).toHaveLength(1);
    expect(projected.items[0]).toMatchObject({
      id: "workflow-decision:decision-1",
      reason: "human_decision",
      reasonCode: "decision.open",
      requiredInput: { kind: "decision_response" },
      expiry: { kind: "none" },
      allowedActions: [
        { kind: "respond_decision", runId: "run-1", decisionId: "decision-1" },
        { kind: "cancel_run", runId: "run-1" },
      ],
    });
    expect(workflowAttentionListResponseSchema.parse(projected)).toEqual(projected);

    const closed = projectWorkflowAttention({
      runs: [run({ decisions: [{ ...decision, status: "resolved", resolvedAt: T0 }] })],
      agentExecutions: [],
    });
    expect(closed.items).toEqual([]);
  });

  test("projects only actual agent and attempt states without unsafe recovery actions", () => {
    const waiting = attempt("waiting", "agent-waiting", "running");
    const invalid = attempt("invalid", "agent-invalid", "running");
    const unknownAgent = attempt("unknown-agent", "agent-unknown", "running");
    const known = attempt("known", "agent-known", "failed");
    const unknownAction = attempt("unknown-action", "write", "unknown_completion");
    const sourceRun = run({ attempts: [waiting, invalid, unknownAgent, known, unknownAction] });
    const projected = projectWorkflowAttention({
      runs: [sourceRun],
      agentExecutions: [
        execution(waiting, {
          state: "waiting_human",
          sessionId: "session-waiting",
          result: {
            version: 1,
            status: "needs_decision",
            summary: "Choose a path",
            outputs: {},
            decision: { question: "Which path?", options: [{ id: "a", label: "Path A" }] },
          },
        }),
        execution(invalid, {
          state: "awaiting_result",
          failureClass: "invalid_result",
          sessionId: "session-invalid",
          error: "Result did not match the closed schema.",
        }),
        execution(unknownAgent, {
          state: "unknown_completion",
          failureClass: "unknown_completion",
          sessionId: "session-unknown",
          error: "Session ended without a result.",
        }),
        execution(known, {
          state: "failed",
          failureClass: "known_failure",
          sessionId: "session-known",
          error: "Provider rejected the request.",
        }),
      ],
    });

    expect(projected.items.map((item) => item.reasonCode)).toEqual([
      "agent.unknown_completion",
      "action.unknown_completion",
      "agent.invalid_result",
      "agent.known_failure",
      "agent.human_boundary",
    ]);
    expect(
      projected.items
        .filter((item) => item.reason === "unknown_effect")
        .every(
          (item) =>
            item.requiredInput.kind === "none" &&
            item.allowedActions.every(
              (action) => action.kind === "open_session" || action.kind === "cancel_run",
            ),
        ),
    ).toBe(true);
    expect(
      projected.items.some((item) =>
        item.allowedActions.some((action) => action.kind === "respond_decision"),
      ),
    ).toBe(false);
    expect(workflowAttentionListResponseSchema.parse(projected)).toEqual(projected);
  });

  test("ignores an old fenced execution after a newer attempt exists", () => {
    const oldAttempt = attempt("old", "agent", "failed", 1);
    const currentAttempt = attempt("current", "agent", "running", 2);
    const projected = projectWorkflowAttention({
      runs: [run({ attempts: [oldAttempt, currentAttempt] })],
      agentExecutions: [
        execution(oldAttempt, {
          state: "unknown_completion",
          failureClass: "unknown_completion",
        }),
      ],
    });
    expect(projected.items).toEqual([]);
  });

  test("closes exact terminal recovery targets without rewriting unknown attempt history", () => {
    for (const [outcome, stepStatus] of [
      ["confirmed_succeeded", "succeeded"],
      ["confirmed_failed", "failed"],
      ["failed_by_human", "failed"],
    ] as const) {
      const sourceAttempt = attempt(`resolved-${outcome}`, "agent", "unknown_completion", 1, {
        failure: {
          class: "unknown_completion",
          code: "provider_completion_unknown",
          message: "Provider completion could not be proven.",
          evidence: [],
        },
      });
      const paused = pausedAgentRun(sourceAttempt);
      const resolvedRun = {
        ...paused,
        status: stepStatus === "succeeded" ? ("succeeded" as const) : ("failed" as const),
        steps: paused.steps.map((step) => ({ ...step, status: stepStatus })),
      };
      const projected = projectWorkflowAttention({
        runs: [resolvedRun],
        agentExecutions: [
          execution(sourceAttempt, {
            state: "unknown_completion",
            failureClass: "unknown_completion",
            sessionId: "session-resolved",
          }),
        ],
        recoveryEvents: [recoveryEvent(sourceAttempt, outcome)],
      });

      expect(projected.items, outcome).toEqual([]);
      expect(resolvedRun.attempts[0]?.status, outcome).toBe("unknown_completion");
    }
  });

  test("keeps unresolved or inexact recovery targets in attention", () => {
    const sourceAttempt = attempt("unresolved", "agent", "unknown_completion", 1, {
      failure: {
        class: "unknown_completion",
        code: "provider_completion_unknown",
        message: "Provider completion could not be proven.",
        evidence: [],
      },
    });
    const paused = pausedAgentRun(sourceAttempt);
    const succeededRun = {
      ...paused,
      status: "succeeded" as const,
      steps: paused.steps.map((step) => ({ ...step, status: "succeeded" as const })),
    };
    const candidates: Array<[string, WorkflowExecutionRun, WorkflowExecutionRecoveryEvent]> = [
      ["step still paused", paused, recoveryEvent(sourceAttempt, "confirmed_succeeded")],
      [
        "attempt id mismatch",
        succeededRun,
        recoveryEvent(sourceAttempt, "confirmed_succeeded", { attemptId: "attempt-other" }),
      ],
      [
        "fence mismatch",
        succeededRun,
        recoveryEvent(sourceAttempt, "confirmed_succeeded", {
          expectedAttemptFence: "fence-other",
        }),
      ],
      [
        "effect mismatch",
        succeededRun,
        recoveryEvent(sourceAttempt, "confirmed_succeeded", { effectId: "effect-other" }),
      ],
      ["nonterminal outcome", succeededRun, recoveryEvent(sourceAttempt, "confirmed_not_started")],
    ];

    for (const [label, candidateRun, event] of candidates) {
      const projected = projectWorkflowAttention({
        runs: [candidateRun],
        agentExecutions: [],
        recoveryEvents: [event],
      });
      expect(projected.items, label).toHaveLength(1);
      expect(projected.items[0]?.attemptId, label).toBe(sourceAttempt.id);
    }
  });

  test("joins executions only through the exact fenced attempt tuple", () => {
    const exactAttempt = attempt("exact", "agent", "running", 2, {
      executorId: "executor-exact",
    });
    const exactExecution = execution(exactAttempt, {
      id: "executor-exact",
      state: "awaiting_result",
      failureClass: "invalid_result",
      sessionId: "session-exact",
    });
    expect(
      projectWorkflowAttention({
        runs: [run({ attempts: [exactAttempt] })],
        agentExecutions: [exactExecution],
      }).items,
    ).toHaveLength(1);

    const mismatches: Array<[string, WorkflowExecutionAttempt, WorkflowAgentExecutionRecord]> = [
      ["runId", exactAttempt, { ...exactExecution, runId: "run-other" }],
      ["stepId", exactAttempt, { ...exactExecution, stepId: "agent-other" }],
      ["attempt ordinal", exactAttempt, { ...exactExecution, attempt: 3 }],
      ["effectId", exactAttempt, { ...exactExecution, effectId: "effect-other" }],
      ["attemptFence", exactAttempt, { ...exactExecution, attemptFence: "fence-other" }],
      ["executorId", { ...exactAttempt, executorId: "executor-other" }, exactExecution],
    ];
    for (const [field, candidateAttempt, candidateExecution] of mismatches) {
      const projected = projectWorkflowAttention({
        runs: [run({ attempts: [candidateAttempt] })],
        agentExecutions: [candidateExecution],
      });
      expect(projected.items, field).toEqual([]);
      expect(
        projected.items.some((item) =>
          item.allowedActions.some((action) => action.kind === "open_session"),
        ),
        field,
      ).toBe(false);
    }

    const preAttachment = { ...exactAttempt, executorId: undefined };
    expect(
      projectWorkflowAttention({
        runs: [run({ attempts: [preAttachment] })],
        agentExecutions: [exactExecution],
      }).items,
    ).toHaveLength(1);
  });

  test("bounds every copied presentation string and emits a valid full response", () => {
    const longQuestion = `  ${"q".repeat(10_000)}  `;
    const longError = `  ${"e".repeat(10_000)}  `;
    const sourceAttempt = attempt("bounded", "agent-bounded", "running");
    const summaryAttempt = attempt("summary", "agent-summary", "running");
    const actionAttempt = attempt("action-bounded", "action-bounded", "unknown_completion", 1, {
      error: longError,
    });
    const sourceDecision: WorkflowExecutionDecision = {
      id: "decision-bounded",
      runId: "run-1",
      stepId: "decision-bounded",
      status: "open",
      question: longQuestion,
      inputSchema: { type: "object" },
      outcomes: [{ id: "yes", label: "Yes", response: "approve", runOutcome: "continue" }],
      requestedAt: T0,
    };
    const sourceExecution = execution(sourceAttempt, {
      state: "waiting_human",
      sessionId: "session-bounded",
      error: longError,
      result: {
        version: 1,
        status: "needs_decision",
        summary: "s".repeat(10_000),
        outputs: {},
        decision: {
          question: longQuestion,
          options: [
            { id: "i".repeat(600), label: "l".repeat(600) },
            { id: "   ", label: "ignored" },
          ],
        },
      },
    });
    const summaryExecution = execution(summaryAttempt, {
      state: "awaiting_result",
      failureClass: "invalid_result",
      result: {
        version: 1,
        status: "succeeded",
        summary: "s".repeat(10_000),
        outputs: {},
      },
    });
    const projected = projectWorkflowAttention({
      runs: [
        run({
          attempts: [sourceAttempt, summaryAttempt, actionAttempt],
          decisions: [sourceDecision],
        }),
      ],
      agentExecutions: [sourceExecution, summaryExecution],
    });

    const decisionItem = projected.items.find((item) => item.reason === "human_decision")!;
    const agentItem = projected.items.find((item) => item.reason === "executor_human_boundary")!;
    const summaryItem = projected.items.find((item) => item.executionId === summaryExecution.id)!;
    const actionItem = projected.items.find((item) => item.attemptId === actionAttempt.id)!;
    expect(decisionItem.title).toHaveLength(1_000);
    expect(agentItem.title).toHaveLength(1_000);
    expect(agentItem.detail).toHaveLength(8_000);
    expect(summaryItem.detail).toHaveLength(8_000);
    expect(actionItem.detail).toHaveLength(8_000);
    expect(agentItem.requiredInput).toMatchObject({
      kind: "session_intervention",
      question: "q".repeat(4_000),
      options: [{ id: "i".repeat(500), label: "l".repeat(500) }],
    });
    expect(workflowAttentionListResponseSchema.parse(projected)).toEqual(projected);
    expect(sourceDecision.question).toBe(longQuestion);
    expect(sourceExecution.error).toBe(longError);
    expect(summaryExecution.result?.summary).toHaveLength(10_000);
    expect(actionAttempt.error).toBe(longError);
  });

  test("read model narrows durable reads and applies reason filters", () => {
    const sourceAttempt = attempt("unknown-action", "write", "unknown_completion");
    const sourceRun = run({ attempts: [sourceAttempt] });
    const runQueries: unknown[] = [];
    const executionQueries: unknown[] = [];
    const model = createWorkflowAttentionReadModel({
      runs: {
        getRun: () => undefined,
        listRuns: (query) => {
          runQueries.push(query);
          return [sourceRun];
        },
      },
      agentExecutions: {
        list: (runId) => {
          executionQueries.push(runId);
          return [];
        },
      },
    });

    expect(model.list({ workflowId: "workflow-1", reason: "unknown_effect" }).items).toHaveLength(
      1,
    );
    expect(model.list({ workflowId: "workflow-1", reason: "human_decision" }).items).toEqual([]);
    expect(runQueries).toEqual([{ workflowId: "workflow-1" }, { workflowId: "workflow-1" }]);
    expect(executionQueries).toEqual(["run-1"]);
  });

  test("SQLite decision selection preserves ordinary decisions and v5 snapshot approvals", () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    try {
      const addRun = (
        id: string,
        workflowId = "workflow-1",
        status = "waiting_external",
        primitive = false,
      ) => {
        const snapshot = run().versionSnapshot;
        if (primitive) {
          // Restore the persisted v5 loop identity used by getRun's approval projection.
          Object.assign(snapshot.executable, {
            documentSchemaVersion: 5,
            steps: [{ id: "loop", kind: "event_loop" }],
          });
        }
        db.prepare(
          `INSERT INTO workflow_execution_runs
          (id, workflow_id, workflow_version, workflow_digest, status, version_snapshot_json,
           resolved_executions_json, inputs_json, outputs_json, started_by_json, created_at, updated_at)
          VALUES (?, ?, 1, 'workflow-digest', ?, ?, '{}', '{}', '{}', '{"kind":"human","id":"operator"}', ?, ?)`,
        ).run(id, workflowId, status, JSON.stringify(snapshot), T0, T0);
      };
      for (const [id, status] of [
        ["ordinary-open", "open"],
        ["ordinary-resolved", "resolved"],
        ["ordinary-cancelled", "cancelled"],
      ]) {
        addRun(id!);
        db.prepare(
          `INSERT INTO workflow_execution_decisions
          (id, run_id, step_id, status, question, input_schema_json, outcomes_json, requested_at)
          VALUES (?, ?, 'decision', ?, 'Continue?', '{}', '[]', ?)`,
        ).run(`decision-${id}`, id!, status!, T0);
      }
      for (const [id, approvalStatus, phase, runStatus] of [
        ["primitive-open", "open", "planning", "waiting_external"],
        ["primitive-refreshing", "refreshing", "planning", "waiting_external"],
        ["primitive-approved", "approved", "executing", "running"],
        ["primitive-cancelled", "cancelled", "planning", "waiting_external"],
        ["primitive-paused", "open", "paused", "paused"],
        ["primitive-failed", "open", "planning", "failed"],
        ["primitive-run-cancelled", "open", "planning", "cancelled"],
      ]) {
        addRun(id!, "workflow-1", runStatus!, true);
        db.prepare(
          `INSERT INTO workflow_primitive_instances
          (run_id, workflow_id, workflow_version, entity_key, phase, created_at)
          VALUES (?, 'workflow-1', 1, ?, ?, ?)`,
        ).run(id!, id!, phase!, T0);
        db.prepare(
          `INSERT INTO workflow_primitive_approvals
          (id, run_id, revision, status, record_json) VALUES (?, ?, 1, ?, ?)`,
        ).run(
          `approval-${id}`,
          id!,
          approvalStatus!,
          JSON.stringify({
            id: `approval-${id}`,
            status: approvalStatus,
            revision: 1,
            snapshotDigest: "snapshot-digest",
            question: "Approve plan?",
            createdAt: T0,
          }),
        );
      }
      addRun("other-workflow", "workflow-2");
      db.prepare(
        `INSERT INTO workflow_execution_decisions
        (id, run_id, step_id, status, question, input_schema_json, outcomes_json, requested_at)
        VALUES ('other-decision', 'other-workflow', 'decision', 'open', 'Continue?', '{}', '[]', ?)`,
      ).run(T0);
      const store = createWorkflowExecutionStore({ db, newId: () => "unused" });
      let detailReads = 0;
      const model = createWorkflowAttentionReadModel({
        runs: {
          ...store,
          listRecoveryEvents: () => {
            detailReads++;
            return [];
          },
        },
        agentExecutions: {
          list: () => {
            detailReads++;
            return [];
          },
        },
      });
      const before = projectWorkflowAttention(
        { runs: store.listRuns(), agentExecutions: [] },
        { reason: "human_decision" },
      );
      expect(model.list({ reason: "human_decision" })).toEqual(before);
      expect(
        store
          .listRunsWithOpenDecisions()
          .map((item) => item.id)
          .sort(),
      ).toEqual(["ordinary-open", "other-workflow", "primitive-open"]);
      expect(
        model
          .list({ workflowId: "workflow-1", reason: "human_decision" })
          .items.map((item) => item.runId)
          .sort(),
      ).toEqual(["ordinary-open", "primitive-open"]);
      expect(model.list({ runId: "primitive-open", reason: "human_decision" }).items).toHaveLength(
        1,
      );
      expect(detailReads).toBe(0);
    } finally {
      db.close();
    }
  });

  test("advertises only integrated fenced recovery commands and explains unavailable ones", () => {
    const sourceAttempt = attempt("unknown", "agent", "unknown_completion", 1, {
      failure: {
        class: "unknown_completion",
        code: "provider_completion_unknown",
        message: "Provider completion could not be proven.",
        evidence: [{ kind: "workflow_agent_execution", id: "executor-unknown" }],
      },
    });
    const sourceRun = pausedAgentRun(sourceAttempt);
    const sourceExecution = execution(sourceAttempt, {
      state: "unknown_completion",
      failureClass: "unknown_completion",
      sessionId: "session-unknown",
    });
    const projected = projectWorkflowAttention({
      runs: [sourceRun],
      agentExecutions: [sourceExecution],
      recoveryEvents: [],
      recoverySupport: {
        commands: true,
        dependencyRecheck: true,
        reconcilers: [{ id: "agent_runtime.structured_result", version: 1 }],
      },
    });
    const item = projected.items[0]!;
    expect(item.recovery?.options).toEqual([
      {
        action: "retry",
        available: false,
        reason: "authoritative_not_started_required",
      },
      { action: "reconcile", available: true },
      { action: "fail", available: true },
    ]);
    expect(item.allowedActions).toEqual([
      {
        kind: "open_session",
        sessionId: "session-unknown",
        executionId: "executor-unknown",
        attemptFence: sourceAttempt.attemptFence!,
      },
      {
        kind: "recover_step",
        action: "reconcile",
        runId: "run-1",
        stepId: "agent",
        attempt: 1,
        attemptFence: sourceAttempt.attemptFence!,
        effectId: sourceAttempt.effectId,
      },
      {
        kind: "recover_step",
        action: "fail",
        runId: "run-1",
        stepId: "agent",
        attempt: 1,
        attemptFence: sourceAttempt.attemptFence!,
        effectId: sourceAttempt.effectId,
      },
      { kind: "cancel_run", runId: "run-1" },
    ]);
    expect(workflowAttentionListResponseSchema.parse(projected)).toEqual(projected);

    const notIntegrated = projectWorkflowAttention({
      runs: [sourceRun],
      agentExecutions: [sourceExecution],
    });
    expect(notIntegrated.items[0]?.recovery?.options).toEqual([
      { action: "retry", available: false, reason: "command_not_integrated" },
      { action: "reconcile", available: false, reason: "command_not_integrated" },
      { action: "fail", available: false, reason: "command_not_integrated" },
    ]);
    expect(
      notIntegrated.items[0]?.allowedActions.some((action) => action.kind === "recover_step"),
    ).toBe(false);

    const confirmed = projectWorkflowAttention({
      runs: [sourceRun],
      agentExecutions: [sourceExecution],
      recoveryEvents: [
        {
          id: "recovery-1",
          idempotencyKey: "reconcile-1",
          requestDigest: "c".repeat(64),
          runId: "run-1",
          stepId: "agent",
          attemptId: sourceAttempt.id,
          attempt: 1,
          effectId: sourceAttempt.effectId,
          expectedAttemptFence: sourceAttempt.attemptFence!,
          action: "reconcile",
          outcome: "confirmed_not_started",
          actor: { kind: "human", id: "operator" },
          reason: "Provider confirms no work started.",
          receipt: {
            kind: "reconciliation",
            source: "provider",
            reference: "provider-op-1",
            digest: "d".repeat(64),
            observedAt: T0,
          },
          receiptDigest: "e".repeat(64),
          createdAt: T0,
        },
      ],
      recoverySupport: {
        commands: true,
        dependencyRecheck: true,
        reconcilers: [{ id: "agent_runtime.structured_result", version: 1 }],
      },
    });
    expect(confirmed.items[0]?.recovery?.options[0]).toEqual({
      action: "retry",
      available: true,
    });
  });

  test("projects pinned missing credentials without leaking or inventing retry eligibility", () => {
    const bindingDigest = "f".repeat(64);
    const sourceAttempt = attempt("credential", "agent", "failed", 1, {
      failure: {
        class: "missing_credential",
        code: "credential_unavailable",
        message: "The exact repository binding is unavailable.",
        evidence: [],
        dependency: {
          kind: "credential",
          id: "binding-1",
          digest: bindingDigest,
          scopes: ["pull_request:read"],
        },
      },
    });
    const projected = projectWorkflowAttention({
      runs: [pausedAgentRun(sourceAttempt)],
      agentExecutions: [],
      recoverySupport: {
        commands: true,
        dependencyRecheck: true,
        reconcilers: [],
      },
    });
    expect(projected.items[0]).toMatchObject({
      reason: "missing_credential",
      reasonCode: "attempt.missing_credential",
      detail: "The exact repository binding is unavailable.",
      recovery: {
        failure: { class: "missing_credential", dependency: { id: "binding-1" } },
        options: [
          { action: "retry", available: true },
          { action: "reconcile", available: false, reason: "failure_not_reconcilable" },
          { action: "fail", available: true },
        ],
      },
    });
    expect(
      projected.items[0]?.allowedActions
        .filter((action) => action.kind === "recover_step")
        .map((action) => action.action),
    ).toEqual(["retry", "fail"]);
    expect(workflowAttentionListResponseSchema.parse(projected)).toEqual(projected);

    const unpinned = projectWorkflowAttention({
      runs: [
        pausedAgentRun({
          ...sourceAttempt,
          failure: {
            ...sourceAttempt.failure!,
            dependency: { kind: "credential", id: "binding-1", scopes: ["pull_request:read"] },
          },
        }),
      ],
      agentExecutions: [],
      recoverySupport: {
        commands: true,
        dependencyRecheck: true,
        reconcilers: [],
      },
    });
    expect(unpinned.items[0]?.recovery?.options[0]).toEqual({
      action: "retry",
      available: false,
      reason: "dependency_identity_unpinned",
    });
    expect(JSON.stringify(unpinned)).not.toContain('recover_step","action":"retry');
  });
});
