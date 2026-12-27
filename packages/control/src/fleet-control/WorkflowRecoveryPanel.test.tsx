import { describe, expect, test } from "bun:test";
import type { WorkflowAttentionItem, WorkflowExecutionRecoveryEvent } from "@agent-canvas/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkflowRecoveryPanel } from "./WorkflowRecoveryPanel";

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

const auditEvent: WorkflowExecutionRecoveryEvent = {
  id: "event-1",
  idempotencyKey: "recovery-previous",
  requestDigest: "request-digest",
  runId: "run-1",
  stepId: "step-1",
  attemptId: "attempt-2",
  attempt: 2,
  effectId: "effect-2",
  expectedAttemptFence: "fence-2",
  action: "reconcile",
  outcome: "still_unknown",
  actor: { kind: "human", id: "operator" },
  reason: "Check the provider before deciding",
  receipt: {
    kind: "reconciliation",
    source: "provider-reconciler",
    reference: "receipt-1",
    digest: "receipt-digest",
    observedAt: "2026-09-09T00:02:00.000Z",
  },
  receiptDigest: "receipt-envelope-digest",
  createdAt: "2026-09-09T00:02:00.000Z",
};

describe("WorkflowRecoveryPanel", () => {
  test("shows only advertised commands, explicit limits, and immutable audit truth", () => {
    const markup = renderToStaticMarkup(
      <WorkflowRecoveryPanel
        item={item()}
        initialEvents={[auditEvent]}
        createIdempotencyKey={() => "recovery-1"}
      />,
    );

    expect(markup).toContain("Step recovery");
    expect(markup).toContain("Reconcile execution");
    expect(markup).toContain("Fail step");
    expect(markup).toContain("Retry requires an authoritative reconciliation");
    expect(markup).toContain("You cannot supply a result or outcome");
    expect(markup).toContain("Completion remains unknown");
    expect(markup).toContain("receipt-envelope-digest");
    expect(markup).not.toContain("Mark success");
    expect(markup).not.toContain("Mark succeeded");
  });

  test("withholds controls when an available option has no matching fenced command", () => {
    const malformed = item({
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
    const markup = renderToStaticMarkup(
      <WorkflowRecoveryPanel
        item={malformed}
        initialEvents={[]}
        createIdempotencyKey={() => "recovery-1"}
      />,
    );

    expect(markup).toContain("Recovery controls withheld");
    expect(markup).toContain("No recovery command is currently advertised");
    expect(markup).not.toContain("Confirm terminal failure");
  });

  test("renders nothing when the source projection has no recovery contract", () => {
    const markup = renderToStaticMarkup(
      <WorkflowRecoveryPanel
        item={item({ recovery: undefined, allowedActions: [] })}
        initialEvents={[]}
      />,
    );
    expect(markup).toBe("");
  });
});
