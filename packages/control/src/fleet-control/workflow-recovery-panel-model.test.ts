import { describe, expect, test } from "bun:test";
import type {
  WorkflowAttentionItem,
  WorkflowExecutionAttempt,
  WorkflowExecutionRecoveryEvent,
  WorkflowExecutionRun,
} from "@agent-canvas/shared";
import {
  availableWorkflowRecoveryCommands,
  prepareWorkflowRecoveryCommand,
  workflowRecoveryEventsForItem,
  workflowRecoveryRequestError,
  workflowRecoveryUnavailableReasonLabel,
} from "./workflow-recovery-panel-model";

const attempt = (overrides: Partial<WorkflowExecutionAttempt> = {}): WorkflowExecutionAttempt => ({
  id: "attempt-2",
  runId: "run-1",
  stepId: "step-1",
  attempt: 2,
  attemptFence: "fence-2",
  effectId: "effect-2",
  status: "unknown_completion",
  failure: {
    class: "unknown_completion",
    code: "provider.unknown",
    message: "The remote completion is unknown.",
    evidence: [],
  },
  startedAt: "2026-09-09T00:00:00.000Z",
  updatedAt: "2026-09-09T00:01:00.000Z",
  ...overrides,
});

const run = (attempts: readonly WorkflowExecutionAttempt[] = [attempt()]): WorkflowExecutionRun =>
  ({
    id: "run-1",
    workflowId: "workflow-1",
    workflowVersion: 1,
    workflowDigest: "workflow-digest",
    status: "waiting_human",
    versionSnapshot: {
      workflowId: "workflow-1",
      version: 1,
      digest: "workflow-digest",
      sourceDraftRevision: 1,
      executableSnapshot: "{}",
      executable: {
        documentSchemaVersion: 2,
        title: "Workflow",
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
    steps: [
      {
        runId: "run-1",
        stepId: "step-1",
        kind: "action",
        status: "waiting_human",
        attempt: 2,
        inputs: {},
        outputs: {},
        updatedAt: "2026-09-09T00:01:00.000Z",
      },
    ],
    attempts,
    decisions: [],
    evidence: [],
    artifacts: [],
    startedBy: { kind: "human", id: "operator" },
    createdAt: "2026-09-09T00:00:00.000Z",
    updatedAt: "2026-09-09T00:01:00.000Z",
  }) satisfies WorkflowExecutionRun;

const item = (overrides: Partial<WorkflowAttentionItem> = {}): WorkflowAttentionItem => ({
  id: "attention-1",
  state: "open",
  workflowId: "workflow-1",
  workflowVersion: 1,
  workflowDigest: "workflow-digest",
  runId: "run-1",
  runStatus: "waiting_human",
  stepId: "step-1",
  attempt: 2,
  attemptId: "attempt-2",
  effectId: "effect-2",
  reason: "unknown_effect",
  reasonCode: "action.unknown_completion",
  severity: "critical",
  title: "Completion is unknown",
  requiredInput: { kind: "none" },
  evidence: [
    {
      kind: "attempt",
      attemptId: "attempt-2",
      effectId: "effect-2",
      attempt: 2,
      status: "unknown_completion",
      attemptFence: "fence-2",
    },
  ],
  expiry: { kind: "none" },
  recovery: {
    failure: {
      class: "unknown_completion",
      code: "provider.unknown",
      message: "The remote completion is unknown.",
      evidence: [],
    },
    options: [
      { action: "retry", available: false, reason: "authoritative_not_started_required" },
      { action: "reconcile", available: true },
      { action: "fail", available: true },
    ],
  },
  allowedActions: [
    {
      kind: "recover_step",
      action: "reconcile",
      runId: "run-1",
      stepId: "step-1",
      attempt: 2,
      attemptFence: "fence-2",
      effectId: "effect-2",
    },
    {
      kind: "recover_step",
      action: "fail",
      runId: "run-1",
      stepId: "step-1",
      attempt: 2,
      attemptFence: "fence-2",
      effectId: "effect-2",
    },
  ],
  createdAt: "2026-09-09T00:00:00.000Z",
  updatedAt: "2026-09-09T00:01:00.000Z",
  ...overrides,
});

const event = (
  id: string,
  createdAt: string,
  overrides: Partial<WorkflowExecutionRecoveryEvent> = {},
): WorkflowExecutionRecoveryEvent => ({
  id,
  idempotencyKey: `key-${id}`,
  requestDigest: `digest-${id}`,
  runId: "run-1",
  stepId: "step-1",
  attemptId: "attempt-2",
  attempt: 2,
  effectId: "effect-2",
  expectedAttemptFence: "fence-2",
  action: "reconcile",
  outcome: "still_unknown",
  actor: { kind: "human", id: "operator" },
  reason: "Verify remote state",
  createdAt,
  ...overrides,
});

describe("workflow recovery panel model", () => {
  test("exposes only commands jointly advertised by the option table and exact fenced action", () => {
    expect(availableWorkflowRecoveryCommands(item()).map((command) => command.action)).toEqual([
      "reconcile",
      "fail",
    ]);

    const mismatched = item({
      allowedActions: [
        {
          kind: "recover_step",
          action: "reconcile",
          runId: "run-1",
          stepId: "step-1",
          attempt: 2,
          attemptFence: "stale-fence",
          effectId: "effect-2",
        },
      ],
    });
    expect(availableWorkflowRecoveryCommands(mismatched)).toEqual([]);
  });

  test("keeps unavailable reasons explicit instead of turning them into controls", () => {
    expect(workflowRecoveryUnavailableReasonLabel("authoritative_not_started_required")).toBe(
      "Retry requires an authoritative reconciliation confirming work never started.",
    );
  });

  test("builds the strict request from a freshly read latest attempt", () => {
    const command = availableWorkflowRecoveryCommands(item())[0]!;
    const result = prepareWorkflowRecoveryCommand({
      command,
      currentRun: run(),
      idempotencyKey: " recovery-1 ",
      reason: " Verify the provider receipt ",
    });

    expect(result).toEqual({
      ok: true,
      runId: "run-1",
      stepId: "step-1",
      request: {
        action: "reconcile",
        attempt: 2,
        attemptFence: "fence-2",
        effectId: "effect-2",
        idempotencyKey: "recovery-1",
        reason: "Verify the provider receipt",
      },
    });
    if (!result.ok) throw new Error("expected a valid recovery command");
    expect(Object.keys(result.request).sort()).toEqual([
      "action",
      "attempt",
      "attemptFence",
      "effectId",
      "idempotencyKey",
      "reason",
    ]);
    expect(result.request).not.toHaveProperty("result");
    expect(result.request).not.toHaveProperty("outcome");
    expect(result.request).not.toHaveProperty("receipt");
    expect(result.request).not.toHaveProperty("success");
  });

  test("refuses stale tuples and invalid reasons before POST", () => {
    const command = availableWorkflowRecoveryCommands(item())[0]!;
    const newer = attempt({
      id: "attempt-3",
      attempt: 3,
      attemptFence: "fence-3",
      effectId: "effect-3",
    });
    expect(
      prepareWorkflowRecoveryCommand({
        command,
        currentRun: run([attempt(), newer]),
        idempotencyKey: "recovery-1",
        reason: "Verify provider state",
      }),
    ).toEqual({
      ok: false,
      kind: "stale",
      error: "This recovery item is stale. Refresh Attention before acting.",
    });
    expect(
      prepareWorkflowRecoveryCommand({
        command,
        currentRun: run(),
        idempotencyKey: "recovery-1",
        reason: "  ",
      }),
    ).toEqual({
      ok: false,
      kind: "invalid_reason",
      error: "Enter a reason for this recovery action.",
    });
    expect(
      prepareWorkflowRecoveryCommand({
        command,
        currentRun: run([attempt(), attempt({ id: "ambiguous-attempt" })]),
        idempotencyKey: "recovery-1",
        reason: "Verify provider state",
      }),
    ).toEqual({
      ok: false,
      kind: "stale",
      error: "This recovery item is stale. Refresh Attention before acting.",
    });
  });

  test("filters immutable audit events to the item and orders newest first", () => {
    expect(
      workflowRecoveryEventsForItem(item(), [
        event("older", "2026-09-09T00:01:00.000Z"),
        event("other-step", "2026-09-09T00:03:00.000Z", { stepId: "step-2" }),
        event("newer", "2026-09-09T00:02:00.000Z"),
      ]).map((candidate) => candidate.id),
    ).toEqual(["newer", "older"]);
  });

  test("turns daemon conflict statuses into refresh guidance", () => {
    expect(workflowRecoveryRequestError(409, "conflict")).toContain("changed");
    expect(workflowRecoveryRequestError(422, "invalid")).toContain("no longer allows");
    expect(workflowRecoveryRequestError(500, "daemon failed")).toBe("daemon failed");
  });
});
