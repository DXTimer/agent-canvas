import { describe, expect, test } from "bun:test";
import type { WorkflowAttentionItem } from "@agent-canvas/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkflowAttentionPanelView } from "./WorkflowAttentionPanel";

function attentionItem(overrides: Partial<WorkflowAttentionItem> = {}): WorkflowAttentionItem {
  return {
    id: "decision:decision-1",
    state: "open",
    workflowId: "workflow-1",
    workflowVersion: 3,
    workflowDigest: "workflow-digest",
    runId: "run-123456789",
    runStatus: "waiting_human",
    stepId: "release-review",
    decisionId: "decision-1",
    reason: "human_decision",
    reasonCode: "decision.open",
    severity: "normal",
    title: "Approve the release?",
    detail: "Confirm the captured release evidence before continuing.",
    requiredInput: {
      kind: "decision_response",
      inputSchema: { type: "object" },
      outcomes: [
        { id: "approve", label: "Approve", response: "approve", runOutcome: "continue" },
        { id: "deny", label: "Deny", response: "deny", runOutcome: "fail" },
      ],
    },
    evidence: [{ kind: "decision", decisionId: "decision-1", status: "open" }],
    expiry: { kind: "none" },
    allowedActions: [
      { kind: "respond_decision", runId: "run-123456789", decisionId: "decision-1" },
      { kind: "cancel_run", runId: "run-123456789" },
    ],
    createdAt: "2026-09-09T00:00:00.000Z",
    updatedAt: "2026-09-09T00:00:00.000Z",
    ...overrides,
  };
}

const handlers = {
  onRefresh: () => undefined,
  onRespondDecision: async () => undefined,
  onOpenSession: () => undefined,
  onCancelRun: () => undefined,
};

describe("WorkflowAttentionPanelView", () => {
  test("leaves the run open beside the panel to the run view", () => {
    const markup = renderToStaticMarkup(
      <WorkflowAttentionPanelView items={[]} hiddenCount={1} {...handlers} />,
    );
    expect(markup).toContain("Only the run you have open needs you");
    expect(markup).not.toContain("No workflow attention needed");
  });

  test("renders bounded source context and exactly the advertised decision actions", () => {
    const markup = renderToStaticMarkup(
      <WorkflowAttentionPanelView items={[attentionItem()]} {...handlers} />,
    );

    expect(markup).toContain("Human decision");
    // Raw source and run ids stay out of the row.
    expect(markup).not.toContain("run-1234");
    expect(markup).not.toContain("Step release-review");
    // Decisions are answered with the schema form, labelled by outcome.
    expect(markup).toContain("data-workflow-decision-form");
    expect(markup).toContain(">Approve<");
    expect(markup).toContain(">Deny<");
    expect(markup).toContain("Cancel active run");
    expect(markup).not.toContain("Open executor session");
    expect(markup).not.toContain("Retry");
    expect(markup).not.toContain("Reconcile");
    expect(markup).not.toContain("Mark success");
  });

  test("does not infer a decision mutation from required input alone", () => {
    const markup = renderToStaticMarkup(
      <WorkflowAttentionPanelView
        items={[
          attentionItem({
            allowedActions: [{ kind: "cancel_run", runId: "run-123456789" }],
          }),
        ]}
        {...handlers}
      />,
    );

    expect(markup).not.toContain("data-workflow-decision-form");
    expect(markup).toContain("Cancel active run");
  });

  test("renders the session action only when it is advertised", () => {
    const markup = renderToStaticMarkup(
      <WorkflowAttentionPanelView
        items={[
          attentionItem({
            id: "agent:execution-1",
            reason: "executor_human_boundary",
            reasonCode: "agent.human_boundary",
            requiredInput: { kind: "session_intervention", sessionId: "session-1" },
            allowedActions: [
              {
                kind: "open_session",
                sessionId: "session-1",
                executionId: "execution-1",
                attemptFence: "fence-1",
              },
            ],
          }),
        ]}
        canOpenSession
        {...handlers}
      />,
    );

    expect(markup).toContain("Open executor session");
    expect(markup).not.toContain("Cancel active run");
    expect(markup).not.toContain("Decision response");
  });

  test("mounts fenced recovery controls only from a recovery-capable attention item", () => {
    const markup = renderToStaticMarkup(
      <WorkflowAttentionPanelView
        items={[
          attentionItem({
            id: "attempt:attempt-2",
            runStatus: "waiting_human",
            attempt: 2,
            attemptId: "attempt-2",
            effectId: "effect-2",
            reason: "unknown_effect",
            reasonCode: "action.unknown_completion",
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
                runId: "run-123456789",
                stepId: "release-review",
                attempt: 2,
                attemptFence: "fence-2",
                effectId: "effect-2",
              },
              {
                kind: "recover_step",
                action: "fail",
                runId: "run-123456789",
                stepId: "release-review",
                attempt: 2,
                attemptFence: "fence-2",
                effectId: "effect-2",
              },
            ],
          }),
        ]}
        {...handlers}
      />,
    );

    expect(markup).toContain("Step recovery");
    expect(markup).toContain("Reconcile execution");
    expect(markup).toContain("Fail step");
    expect(markup).not.toContain("Mark success");
  });

  test("renders loading, empty, and error states", () => {
    const loading = renderToStaticMarkup(
      <WorkflowAttentionPanelView items={[]} isLoading {...handlers} />,
    );
    const empty = renderToStaticMarkup(<WorkflowAttentionPanelView items={[]} {...handlers} />);
    const error = renderToStaticMarkup(
      <WorkflowAttentionPanelView items={[]} loadError="daemon unavailable" {...handlers} />,
    );

    expect(loading).toContain("Loading workflow attention");
    expect(empty).toContain("No workflow attention needed");
    expect(error).toContain("Attention could not be refreshed");
    expect(error).toContain("daemon unavailable");
  });
});
