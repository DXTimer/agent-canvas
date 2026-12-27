import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  WorkflowEvaluationAttempt,
  WorkflowImprovementProposal,
  WorkflowImprovementSourceSnapshot,
} from "@agent-canvas/shared";
import {
  WorkflowEvaluationComparison,
  WorkflowImprovementProposalPanel,
} from "./WorkflowImprovementPanels";

const proposal: WorkflowImprovementProposal & {
  proposedExecutableDigest: string;
  provenanceState: "grounded";
} = {
  id: "proposal-1",
  workflowId: "workflow-1",
  baseDraftRevision: 3,
  baseLayoutRevision: 2,
  baseVersion: 1,
  baseExecutableDigest: "digest-v1",
  proposedExecutableDigest: "digest-v2",
  provenanceState: "grounded",
  sourceSnapshotIds: ["snapshot-1"],
  mutations: [{ type: "replace_policies", policies: { failureMode: "continue_independent" } }],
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
  rationale: "Reduce manual review work.",
  createdBy: { kind: "human", id: "user-1" },
  createdAt: "2026-09-09T00:00:00.000Z",
};

const snapshot: WorkflowImprovementSourceSnapshot = {
  id: "snapshot-1",
  digest: "snapshot-digest",
  sources: [
    {
      kind: "workflow_run",
      runId: "run-1",
      workflowId: "workflow-1",
      version: 1,
      executableDigest: "digest-v1",
      digest: "run-digest",
    },
  ],
  facts: [{ key: "run.status", value: "succeeded" }],
  summary: "One successful run captured.",
  createdBy: { kind: "agent", id: "session-1" },
  createdAt: "2026-09-09T00:00:00.000Z",
  provenanceState: "resolved",
};

const evaluation: WorkflowEvaluationAttempt & { provenanceState: "grounded" } = {
  id: "evaluation-1",
  proposalId: proposal.id,
  executableDigest: "digest-v1",
  caseId: "case-1",
  caseRevision: 1,
  mode: "recorded_replay",
  attemptIdentity: "attempt-1",
  status: "completed",
  outcome: {},
  metrics: {},
  artifactIds: [],
  missingEvidence: ["provider invocation"],
  observedAt: "2026-09-09T00:01:00.000Z",
  provenanceState: "grounded",
};

describe("workflow improvement panels", () => {
  test("disables an apply action when the proposal base revision is stale", () => {
    const markup = renderToStaticMarkup(
      <WorkflowImprovementProposalPanel
        proposals={[proposal]}
        sourceSnapshots={[snapshot]}
        selectedProposalId={proposal.id}
        current={{
          draftRevision: 4,
          layoutRevision: 2,
          version: 1,
          executableDigest: "digest-v1",
        }}
        onSelectProposal={() => undefined}
        onApplyProposal={() => undefined}
      />,
    );

    expect(markup).toContain("The workflow draft changed after this proposal was made.");
    expect(markup).toContain('aria-disabled="true"');
    expect(markup).toContain("One successful run captured.");
    expect(markup).toContain("replace_policies");
  });

  test("renders missing evaluation metrics as unavailable rather than zero", () => {
    const markup = renderToStaticMarkup(
      <WorkflowEvaluationComparison
        attempts={[evaluation]}
        currentExecutableDigest="digest-v1"
        caseRevisions={{ "case-1": 1 }}
      />,
    );

    expect(markup).toContain("Replay validates recorded routing only");
    expect(markup).toContain("provider invocation");
    expect(markup).toContain("—");
    expect(markup).not.toContain("$0.000");
  });
});
