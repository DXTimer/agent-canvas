import { describe, expect, test } from "bun:test";
import {
  workflowAttentionItemSchema,
  workflowAttentionListQuerySchema,
  workflowAttentionListResponseSchema,
} from "./schemas/workflow-attention";

const T0 = "2026-09-09T03:00:00.000Z";

describe("workflow attention wire schemas", () => {
  test("accepts an exact durable decision projection", () => {
    const item = {
      id: "workflow-decision:decision-1",
      state: "open",
      workflowId: "workflow-1",
      workflowVersion: 1,
      workflowDigest: "digest-1",
      runId: "run-1",
      runStatus: "waiting_human",
      stepId: "approve",
      decisionId: "decision-1",
      reason: "human_decision",
      reasonCode: "decision.open",
      severity: "normal",
      title: "Continue?",
      requiredInput: {
        kind: "decision_response",
        inputSchema: { type: "object", additionalProperties: false },
        outcomes: [
          {
            id: "approve",
            label: "Approve",
            response: "approve",
            runOutcome: "continue",
          },
        ],
      },
      evidence: [{ kind: "decision", decisionId: "decision-1", status: "open" }],
      expiry: { kind: "none" },
      allowedActions: [
        { kind: "respond_decision", runId: "run-1", decisionId: "decision-1" },
        { kind: "cancel_run", runId: "run-1" },
      ],
      createdAt: T0,
      updatedAt: T0,
    } as const;

    expect(workflowAttentionItemSchema.parse(item)).toEqual(item);
    expect(workflowAttentionListResponseSchema.parse({ items: [item] })).toEqual({ items: [item] });
  });

  test("keeps query filters closed and reason-specific", () => {
    expect(
      workflowAttentionListQuerySchema.parse({
        workflowId: "workflow-1",
        reason: "unknown_effect",
      }),
    ).toEqual({ workflowId: "workflow-1", reason: "unknown_effect" });
    expect(() => workflowAttentionListQuerySchema.parse({ reason: "child_workflow" })).toThrow();
    expect(() =>
      workflowAttentionListQuerySchema.parse({ workflowId: "workflow-1", extra: true }),
    ).toThrow();
  });
});
