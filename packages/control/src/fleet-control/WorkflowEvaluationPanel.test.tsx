import { expect, test } from "bun:test";
import type {
  WorkflowEvaluationAttempt,
  WorkflowEvaluationCase,
  WorkflowEvaluationJob,
  WorkflowImprovementProposal,
} from "@agent-canvas/shared";
import { renderToStaticMarkup } from "react-dom/server";
import {
  WorkflowEvaluationPanel,
  workflowEvaluationCaseForKey,
  workflowEvaluationCaseKey,
  workflowEvaluationStartPlan,
} from "./WorkflowEvaluationPanel";

const proposal = {
  id: "proposal-1",
  workflowId: "workflow-1",
  baseDraftRevision: 1,
  baseLayoutRevision: 1,
  baseVersion: 1,
  baseExecutableDigest: "sha256:base",
  proposedExecutableDigest: "sha256:candidate",
  sourceSnapshotIds: [],
  mutations: [],
  structuralDiff: {
    addedStepIds: [],
    removedStepIds: [],
    changedStepIds: [],
    addedBindingIds: [],
    removedBindingIds: [],
    changedBindingIds: [],
    addedLayoutStepIds: [],
    removedLayoutStepIds: [],
    changedLayoutStepIds: [],
    addedLayoutGroupIds: [],
    removedLayoutGroupIds: [],
    changedLayoutGroupIds: [],
    policiesChanged: false,
  },
  rationale: "Evaluate the candidate.",
  createdBy: { kind: "human", id: "user-1" },
  createdAt: "2026-09-09T00:00:00.000Z",
  provenanceState: "grounded",
} satisfies WorkflowImprovementProposal;

const evaluationCase = {
  id: "case-1",
  workflowId: "workflow-1",
  revision: 3,
  title: "Summary output",
  inputs: { topic: "durable evidence" },
  expected: { assertions: [] },
  sourceSnapshotIds: [],
  createdBy: { kind: "human", id: "user-1" },
  createdAt: "2026-09-09T00:00:00.000Z",
  provenanceState: "grounded",
} satisfies WorkflowEvaluationCase;

const job = {
  id: "job-1",
  proposalId: proposal.id,
  executableDigest: "sha256:candidate",
  caseId: evaluationCase.id,
  caseRevision: evaluationCase.revision,
  mode: "recorded_replay",
  state: "completed",
  evaluator: { id: "workflow-output-assertions", version: 1 },
  sourceRunId: "run-source-1",
  runId: "run-evaluation-1",
  inputsDigest: "sha256:inputs",
  observationDigest: "sha256:observation",
  evaluatorResultDigest: "sha256:evaluator",
  evaluationAttemptId: "attempt-1",
  evaluatorResult: {
    evaluator: { id: "workflow-output-assertions", version: 1 },
    proposalId: proposal.id,
    caseId: evaluationCase.id,
    caseRevision: evaluationCase.revision,
    executableDigest: "sha256:candidate",
    runId: "run-evaluation-1",
    observationDigest: "sha256:observation",
    accepted: false,
    assertions: [{ id: "summary-present", passed: false, reason: "value_missing" }],
  },
  limitations: ["Recorded replay does not claim a provider."],
  createdBy: { kind: "human", id: "user-1" },
  createdAt: "2026-09-09T00:00:00.000Z",
  updatedAt: "2026-09-09T00:01:00.000Z",
  completedAt: "2026-09-09T00:01:00.000Z",
} satisfies WorkflowEvaluationJob;

const attempt = {
  id: "attempt-1",
  proposalId: proposal.id,
  executableDigest: "sha256:candidate",
  caseId: evaluationCase.id,
  caseRevision: evaluationCase.revision,
  mode: "recorded_replay",
  attemptIdentity: "attempt-identity-1",
  status: "completed",
  outcome: {},
  metrics: { durationMs: 743 },
  artifactIds: [],
  missingEvidence: [],
  observedAt: "2026-09-09T00:01:00.000Z",
  provenanceState: "grounded",
} satisfies WorkflowEvaluationAttempt;

test("builds a recorded replay request from the selected durable case and run", () => {
  expect(
    workflowEvaluationStartPlan({
      mode: "recorded_replay",
      evaluationCase,
      replayOption: { sourceRunId: "run-source-1", label: "Source run" },
      idempotencyKey: "evaluation-request-1",
    }),
  ).toEqual({
    request: {
      mode: "recorded_replay",
      caseId: "case-1",
      caseRevision: 3,
      sourceRunId: "run-source-1",
      idempotencyKey: "evaluation-request-1",
    },
  });
});

test("refuses unavailable mode and runtime choices before invoking the controlled callback", () => {
  expect(
    workflowEvaluationStartPlan({
      mode: "isolated",
      evaluationCase,
      idempotencyKey: "evaluation-request-1",
      modeAvailability: {
        isolated: { isAvailable: false, unavailableReason: "Managed checkout is unavailable." },
      },
    }),
  ).toEqual({ disabledReason: "Managed checkout is unavailable." });
});

test("keeps an explicitly selected persisted case revision instead of silently upgrading it", () => {
  const revisionOne = { ...evaluationCase, revision: 1 };
  const selected = workflowEvaluationCaseForKey(
    [revisionOne, evaluationCase],
    workflowEvaluationCaseKey(revisionOne),
  );

  expect(selected).toEqual(revisionOne);
  expect(
    workflowEvaluationStartPlan({
      mode: "recorded_replay",
      evaluationCase: selected,
      replayOption: { sourceRunId: "run-source-1", label: "Source run" },
      idempotencyKey: "evaluation-request-1",
    }),
  ).toEqual({
    request: {
      mode: "recorded_replay",
      caseId: "case-1",
      caseRevision: 1,
      sourceRunId: "run-source-1",
      idempotencyKey: "evaluation-request-1",
    },
  });
});

test("renders a rejected canonical result separately from failed jobs and leaves absent metrics unavailable", () => {
  const markup = renderToStaticMarkup(
    <WorkflowEvaluationPanel
      workflowId="workflow-1"
      proposals={[proposal]}
      evaluationCases={[evaluationCase]}
      replayOptions={[{ sourceRunId: "run-source-1", label: "Source run" }]}
      executionOptions={[]}
      selectedProposalId={proposal.id}
      selectedCaseKey={workflowEvaluationCaseKey(evaluationCase)}
      selectedMode="recorded_replay"
      selectedReplayRunId="run-source-1"
      idempotencyKey="evaluation-request-1"
      job={job}
      evaluationAttempt={attempt}
      onSelectedProposalChange={() => undefined}
      onSelectedCaseKeyChange={() => undefined}
      onSelectedModeChange={() => undefined}
      onSelectedReplayRunChange={() => undefined}
      onSelectedExecutionContextChange={() => undefined}
      onStartEvaluation={() => undefined}
      onReconcileEvaluation={() => undefined}
    />,
  );

  expect(markup).toContain("Evaluator rejected the result");
  expect(markup).not.toContain("Evaluation failed");
  expect(markup).toContain("743 ms");
  expect(markup).toMatch(/Cost<\/dt><dd[^>]*>Unavailable/);
  expect(markup).toMatch(/Interventions<\/dt><dd[^>]*>Unavailable/);
  expect(markup).toContain("sha256:candidate");
  expect(markup).toContain("Recorded replay does not claim a provider.");
});
