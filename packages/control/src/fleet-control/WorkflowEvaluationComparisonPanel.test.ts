import { expect, test } from "bun:test";
import type { WorkflowEvaluationCase, WorkflowImprovementProposal } from "@agent-canvas/shared";
import {
  workflowComparisonOptionDescription,
  workflowComparisonStartPlan,
} from "./WorkflowEvaluationComparisonPanel";

const proposal = { id: "proposal-1" } as WorkflowImprovementProposal;
const evaluationCase = { id: "case-1", revision: 2 } as WorkflowEvaluationCase;

test("comparison start plan requires both exact replay subjects", () => {
  expect(
    workflowComparisonStartPlan({
      proposal,
      evaluationCase,
      mode: "recorded_replay",
      baselineRun: { sourceRunId: "baseline", label: "Baseline" },
      idempotencyKey: "request-1",
    }).reason,
  ).toContain("baseline and candidate");
  expect(
    workflowComparisonStartPlan({
      proposal,
      evaluationCase,
      mode: "recorded_replay",
      baselineRun: { sourceRunId: "baseline", label: "Baseline" },
      candidateRun: { sourceRunId: "candidate", label: "Candidate" },
      idempotencyKey: "request-1",
    }).request,
  ).toMatchObject({
    mode: "recorded_replay",
    baselineSourceRunId: "baseline",
    candidateSourceRunId: "candidate",
    caseRevision: 2,
  });
});

test("comparison start plan refuses a non-replay context without an immutable revision", () => {
  expect(
    workflowComparisonStartPlan({
      proposal,
      evaluationCase,
      mode: "real_provider",
      execution: {
        label: "Managed worktree",
        selection: {
          contextId: "context-1",
          providerInstanceId: "provider-1",
          runtimeMode: "auto",
        },
      },
      idempotencyKey: "request-1",
    }),
  ).toEqual({ reason: "The selected runtime context does not have an exact revision." });
});

test("comparison start plan sends the exact immutable non-replay revision", () => {
  expect(
    workflowComparisonStartPlan({
      proposal,
      evaluationCase,
      mode: "real_provider",
      execution: {
        label: "Managed worktree",
        availableModes: ["real_provider"],
        selection: {
          contextId: "context-1",
          contextRevisionId: "abc123",
          providerInstanceId: "provider-1",
          runtimeMode: "auto",
        },
      },
      idempotencyKey: "request-1",
    }).request,
  ).toMatchObject({
    mode: "real_provider",
    caseRevision: 2,
    execution: { contextId: "context-1", contextRevisionId: "abc123" },
  });
});

test("comparison options show an unavailable reason in their description", () => {
  expect(
    workflowComparisonOptionDescription({
      description: "Run run-1 · version 1",
      unavailableReason: "The run does not use this subject's exact executable digest.",
    }),
  ).toContain("exact executable digest");
});
