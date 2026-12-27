import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { WorkflowAuthoringStep, WorkflowDraft } from "@agent-canvas/shared";
import { WorkflowControlStepInspector } from "./WorkflowControlStepInspector";
import {
  isWorkflowControlStep,
  workflowControlStepCanApply,
  workflowControlStepCandidateIssues,
  workflowControlStepRuntimeStatus,
  workflowControlStepSummary,
} from "./workflow-control-step-presentation";

const common = {
  dependsOn: [],
  dependencyJoin: "all" as const,
  inputPorts: [],
  outputPorts: [],
};

const invoke: WorkflowAuthoringStep = {
  ...common,
  id: "invoke-child",
  kind: "invoke",
  title: "Invoke child",
  target: { workflowId: "child-workflow", version: 7, digest: "fnv1a64:child" },
  execution: { kind: "inherit_root" },
  inputBindings: [],
  outputBindings: [],
};

const repeat: WorkflowAuthoringStep = {
  ...common,
  id: "repeat-child",
  kind: "repeat",
  title: "Repeat child",
  target: { workflowId: "child-workflow", version: 7, digest: "fnv1a64:child" },
  execution: { kind: "inherit_root" },
  inputBindings: [],
  outputBindings: [],
  until: { kind: "child_output_equals", outputId: "status", value: "done" },
  maxIterations: 3,
  timeoutMs: 60_000,
  onExhausted: "needs_attention",
  onTimeout: "fail",
};

const externalWait: WorkflowAuthoringStep = {
  ...common,
  id: "wait-for-event",
  kind: "external_wait",
  title: "Wait for merge",
  inputPorts: [{ id: "pullRequestId", schema: { type: "string" }, required: true }],
  eventContract: { capabilityId: "pull_request_merged", version: 1 },
  integrationId: "github-main",
  predicates: [{ fieldId: "action", operator: "equals", value: "merged" }],
  correlation: { kind: "subject", subjectInputId: "pullRequestId" },
  causality: { kind: "run_started" },
  applicability: { kind: "immutable_context" },
  outputBindings: [],
  timeoutMs: 60_000,
  onTimeout: "needs_attention",
};

const draft: WorkflowDraft = {
  workflowId: "root-workflow",
  revision: 1,
  layoutRevision: 0,
  executable: {
    documentSchemaVersion: 3,
    title: "Control workflow",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [{ id: "pullRequestId", schema: { type: "string" }, required: true }],
    outputs: [],
    steps: [externalWait],
    dataBindings: [
      {
        id: "wait-subject",
        source: { kind: "workflow_input", inputId: "pullRequestId" },
        target: { kind: "step_input", stepId: "wait-for-event", inputId: "pullRequestId" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  },
  layout: { steps: [], groups: [] },
  createdAt: "2026-09-09T00:00:00.000Z",
  updatedAt: "2026-09-09T00:00:00.000Z",
};

describe("workflow control step presentation", () => {
  test("labels all accepted v3 control contracts without inventing v4 branch/join variants", () => {
    expect(isWorkflowControlStep(invoke)).toBe(true);
    expect(isWorkflowControlStep(repeat)).toBe(true);
    expect(isWorkflowControlStep(externalWait)).toBe(true);
    expect(workflowControlStepSummary(invoke)).toBe("child-workflow · v7");
    expect(workflowControlStepSummary(repeat)).toBe("child-workflow · up to 3 iterations");
    expect(workflowControlStepSummary(externalWait)).toBe("pull_request_merged · github-main");
    expect(workflowControlStepRuntimeStatus(2)).toContain("Enable workflow controls");
    expect(workflowControlStepRuntimeStatus(3)).toContain("cannot run workflow controls");
  });

  test("renders the v3 inspector as editable draft configuration with an explicit runtime denial", () => {
    const markup = renderToStaticMarkup(
      <WorkflowControlStepInspector
        workflowId="workflow-root"
        step={externalWait}
        draft={draft}
        documentSchemaVersion={3}
        onReplaceStep={() => undefined}
      />,
    );

    expect(markup).toContain("External wait");
    expect(markup).toContain("Execution unavailable");
    expect(markup).toContain("Saved contract");
    expect(markup).toContain("Saved integration");
    expect(markup).toContain("server cannot run workflow controls yet");
    expect(markup).toContain("Replace with advertised connection");
    expect(markup).toContain("Choose an advertised correlation mode");
    expect(markup).not.toContain("Event capability id");
    expect(markup).not.toContain("Applicability (JSON)");
    expect(markup).toContain("Apply control-step changes");
  });

  test("keeps Apply blocked after a different valid edit while visible invalid JSON remains", () => {
    const candidateIssues = workflowControlStepCandidateIssues(draft, externalWait);
    expect(candidateIssues).toEqual([]);

    const invalidPredicates = { predicates: "Enter valid JSON before applying this replacement." };
    expect(
      workflowControlStepCanApply({
        isDirty: true,
        fieldErrors: invalidPredicates,
        candidateIssues,
      }),
    ).toBe(false);

    const titleChanged = { ...externalWait, title: "Wait for approved merge" };
    expect(
      workflowControlStepCanApply({
        isDirty: true,
        fieldErrors: invalidPredicates,
        candidateIssues: workflowControlStepCandidateIssues(draft, titleChanged),
      }),
    ).toBe(false);
  });

  test("keeps Apply disabled during a workflow or selected-step identity transition", () => {
    const workflowBWait = { ...externalWait, title: "Wait for merge in workflow B" };
    const workflowBDraft = {
      ...draft,
      executable: { ...draft.executable, steps: [workflowBWait] },
    };
    // The old A candidate can be structurally valid against B when ids match;
    // identity, not schema validity, must make that transition non-actionable.
    expect(workflowControlStepCandidateIssues(workflowBDraft, externalWait)).toEqual([]);
    expect(
      workflowControlStepCanApply({
        isCurrent: false,
        isDirty: true,
        fieldErrors: {},
        candidateIssues: [],
      }),
    ).toBe(false);
  });

  test("blocks a syntactically valid but structurally invalid replacement", () => {
    const malformed = {
      ...externalWait,
      predicates: { fieldId: "action" },
    } as unknown as typeof externalWait;
    expect(workflowControlStepCandidateIssues(draft, malformed)).not.toEqual([]);
  });
});
