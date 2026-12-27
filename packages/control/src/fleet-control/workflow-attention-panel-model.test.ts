import { describe, expect, test } from "bun:test";
import type { WorkflowAttentionItem } from "@agent-canvas/shared";
import {
  parseWorkflowDecisionResponse,
  workflowAttentionAction,
  workflowAttentionReasonLabel,
} from "./workflow-attention-panel-model";

const item: WorkflowAttentionItem = {
  id: "decision:decision-1",
  state: "open",
  workflowId: "workflow-1",
  workflowVersion: 7,
  workflowDigest: "workflow-digest",
  runId: "run-123456789",
  runStatus: "waiting_human",
  stepId: "review-change",
  decisionId: "decision-1",
  reason: "human_decision",
  reasonCode: "decision.open",
  severity: "normal",
  title: "Approve the release?",
  requiredInput: {
    kind: "decision_response",
    inputSchema: { type: "object" },
    outcomes: [{ id: "approve", label: "Approve", response: "approve", runOutcome: "continue" }],
  },
  evidence: [{ kind: "decision", decisionId: "decision-1", status: "open" }],
  expiry: { kind: "none" },
  allowedActions: [
    { kind: "respond_decision", runId: "run-123456789", decisionId: "decision-1" },
    { kind: "cancel_run", runId: "run-123456789" },
  ],
  createdAt: "2026-09-09T00:00:00.000Z",
  updatedAt: "2026-09-09T00:00:00.000Z",
};

describe("workflow attention panel model", () => {
  test("labels the attention reason", () => {
    expect(workflowAttentionReasonLabel(item.reason)).toBe("Human decision");
  });

  test("returns only actions advertised by the source projection", () => {
    expect(workflowAttentionAction(item, "respond_decision")).toEqual({
      kind: "respond_decision",
      runId: "run-123456789",
      decisionId: "decision-1",
    });
    expect(workflowAttentionAction(item, "open_session")).toBeUndefined();
  });

  test("accepts only JSON objects for decision responses", () => {
    expect(parseWorkflowDecisionResponse('{"reviewed":true}')).toEqual({
      ok: true,
      value: { reviewed: true },
    });
    expect(parseWorkflowDecisionResponse("[]")).toEqual({
      ok: false,
      error: "The decision response must be a JSON object.",
    });
    expect(parseWorkflowDecisionResponse("not-json")).toEqual({
      ok: false,
      error: "Enter valid JSON for this decision.",
    });
  });
});
