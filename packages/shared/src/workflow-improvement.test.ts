import { describe, expect, test } from "bun:test";
import {
  WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
  evaluateWorkflowOutputAssertions,
  type WorkflowEvaluationExpectation,
  type WorkflowEvaluationObservation,
} from "./workflow-improvement";
import {
  startWorkflowEvaluationComparisonRequestSchema,
  workflowEvaluationContextRevisionQuerySchema,
  workflowEvaluationExpectationSchema,
} from "./schemas/workflow-improvement";

describe("workflow output assertion evaluator", () => {
  test("evaluates only closed typed output, status, and artifact assertions", () => {
    const expectation: WorkflowEvaluationExpectation = {
      evaluator: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
      assertions: [
        {
          id: "summary",
          operator: "equals",
          target: { kind: "run_output", path: ["summary"] },
          expected: "Ready",
        },
        {
          id: "details",
          operator: "exists",
          target: { kind: "step_output", stepId: "summarize", path: ["details"] },
        },
        {
          id: "step",
          operator: "equals",
          target: { kind: "step_status", stepId: "summarize" },
          expected: "succeeded",
        },
        {
          id: "report",
          operator: "count_at_least",
          target: { kind: "artifacts", artifactKind: "markdown", mediaType: "text/markdown" },
          expected: 1,
        },
      ],
    };
    const observation: WorkflowEvaluationObservation = {
      runId: "run-1",
      executableDigest: "sha256:executable",
      outputs: { summary: "Ready" },
      steps: [
        {
          stepId: "summarize",
          status: "succeeded",
          outputs: { details: { count: 2 } },
        },
      ],
      artifacts: [
        {
          id: "artifact-1",
          stepId: "summarize",
          kind: "markdown",
          mediaType: "text/markdown",
          digest: "sha256:artifact",
        },
      ],
    };
    const result = evaluateWorkflowOutputAssertions({
      expectation,
      observation,
      observationDigest: "sha256:observation",
      proposalId: "proposal-1",
      caseId: "case-1",
      caseRevision: 2,
    });

    expect(result.accepted).toBe(true);
    expect(result.assertions).toEqual([
      { id: "summary", passed: true },
      { id: "details", passed: true },
      { id: "step", passed: true },
      { id: "report", passed: true },
    ]);
    expect(result).toEqual(
      expect.objectContaining({
        evaluator: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
        caseRevision: 2,
        executableDigest: "sha256:executable",
        observationDigest: "sha256:observation",
      }),
    );
  });

  test("rejects an empty assertion set and reports deterministic failure reasons", () => {
    const observation: WorkflowEvaluationObservation = {
      runId: "run-1",
      executableDigest: "sha256:executable",
      outputs: {},
      steps: [],
      artifacts: [],
    };
    const empty = evaluateWorkflowOutputAssertions({
      expectation: { evaluator: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR, assertions: [] },
      observation,
      observationDigest: "sha256:observation",
      proposalId: "proposal-1",
      caseId: "case-1",
      caseRevision: 1,
    });
    const failed = evaluateWorkflowOutputAssertions({
      expectation: {
        evaluator: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
        assertions: [
          {
            id: "missing",
            operator: "exists",
            target: { kind: "run_output", path: ["summary"] },
          },
          {
            id: "prototype",
            operator: "exists",
            target: { kind: "run_output", path: ["toString"] },
          },
        ],
      },
      observation,
      observationDigest: "sha256:observation",
      proposalId: "proposal-1",
      caseId: "case-1",
      caseRevision: 1,
    });

    expect(empty.accepted).toBe(false);
    expect(failed).toEqual(
      expect.objectContaining({
        accepted: false,
        assertions: [
          { id: "missing", passed: false, reason: "value_missing" },
          { id: "prototype", passed: false, reason: "value_missing" },
        ],
      }),
    );
  });

  test("never treats a missing step root or an empty public path as existing", () => {
    const observation: WorkflowEvaluationObservation = {
      runId: "run-1",
      executableDigest: "sha256:executable",
      outputs: {},
      steps: [],
      artifacts: [],
    };
    const legacyEmptyPath = evaluateWorkflowOutputAssertions({
      expectation: {
        evaluator: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
        assertions: [
          {
            id: "missing-step-root",
            operator: "exists",
            target: { kind: "step_output", stepId: "absent", path: [] },
          },
        ],
      },
      observation,
      observationDigest: "sha256:observation",
      proposalId: "proposal-1",
      caseId: "case-1",
      caseRevision: 1,
    });

    expect(legacyEmptyPath.accepted).toBe(false);
    expect(legacyEmptyPath.assertions).toEqual([
      { id: "missing-step-root", passed: false, reason: "value_missing" },
    ]);
    expect(
      workflowEvaluationExpectationSchema.safeParse({
        evaluator: WORKFLOW_OUTPUT_ASSERTION_EVALUATOR,
        assertions: [
          {
            id: "empty-path",
            operator: "exists",
            target: { kind: "run_output", path: [] },
          },
        ],
      }).success,
    ).toBe(false);
  });
});

describe("workflow evaluation comparison request schema", () => {
  test("requires both recorded subjects and rejects crossed mode fields", () => {
    expect(
      startWorkflowEvaluationComparisonRequestSchema.safeParse({
        mode: "recorded_replay",
        caseId: "case-1",
        caseRevision: 2,
        idempotencyKey: "comparison-1",
        baselineSourceRunId: "run-baseline",
        candidateSourceRunId: "run-candidate",
      }).success,
    ).toBe(true);
    expect(
      startWorkflowEvaluationComparisonRequestSchema.safeParse({
        mode: "recorded_replay",
        caseId: "case-1",
        caseRevision: 2,
        idempotencyKey: "comparison-1",
        baselineSourceRunId: "run-baseline",
        execution: {
          hostId: "host-1",
          contextId: "context-1",
          runtimeAdapter: "claude-code",
        },
      }).success,
    ).toBe(false);
  });
});

describe("workflow evaluation context revision query schema", () => {
  test("accepts one bounded host/context identity and rejects unknown or oversized values", () => {
    expect(
      workflowEvaluationContextRevisionQuerySchema.safeParse({
        hostId: "host-local",
        contextId: "context-1",
      }).success,
    ).toBe(true);
    expect(
      workflowEvaluationContextRevisionQuerySchema.safeParse({
        hostId: "host-local",
        contextId: "context-1",
        contextRevisionId: "client-supplied",
      }).success,
    ).toBe(false);
    expect(
      workflowEvaluationContextRevisionQuerySchema.safeParse({
        hostId: "x".repeat(201),
        contextId: "context-1",
      }).success,
    ).toBe(false);
  });
});
