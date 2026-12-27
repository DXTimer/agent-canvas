import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyWorkflowLayout, type WorkflowAuthoredDraft } from "@agent-canvas/shared";
import type {
  WorkflowExecutableDocumentV4,
  WorkflowExecutableStepV4,
} from "../../../shared/src/workflow-branch-join-contract";
import {
  currentWorkflowBranchJoinPanelState,
  WorkflowBranchJoinAuthoringPanel,
  type ScopedPanelState,
} from "./WorkflowBranchJoinAuthoringPanel";
import {
  emptyWorkflowBindingDraft,
  emptyWorkflowDependencyDraft,
  workflowBranchDraftFromStep,
  workflowBranchJoinAuthoringScope,
  workflowJoinDraftFromStep,
} from "./workflow-branch-join-authoring-model";

const stringSchema = { type: "string" } as const;

function document(): WorkflowExecutableDocumentV4 {
  return {
    documentSchemaVersion: 4,
    title: "Panel fixture",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [{ id: "route", title: "Route", schema: stringSchema, required: true }],
    outputs: [],
    steps: [
      {
        id: "branch",
        kind: "branch",
        title: "Choose route",
        dependsOn: [],
        dependencyJoin: { kind: "all" },
        inputPorts: [],
        outputPorts: [],
        source: { kind: "workflow_input", inputId: "route" },
        outcomes: [
          { id: "yes", label: "Yes", match: { kind: "equals", value: "yes" } },
          { id: "otherwise", label: "Otherwise", match: { kind: "default" } },
        ],
      },
      {
        id: "work",
        kind: "action",
        title: "Work",
        dependsOn: [
          {
            stepId: "branch",
            availability: {
              kind: "branch_outcome_selected",
              stepId: "branch",
              outcomeId: "yes",
            },
          },
        ],
        dependencyJoin: { kind: "all" },
        inputPorts: [],
        outputPorts: [],
        capability: { capabilityId: "test.work", version: 1 },
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

function draft(
  executable: WorkflowAuthoredDraft["executable"] = document(),
): WorkflowAuthoredDraft {
  return {
    workflowId: "workflow-panel",
    revision: 2,
    layoutRevision: 1,
    executable,
    layout: emptyWorkflowLayout(),
    createdAt: "2026-09-09T00:00:00.000Z",
    updatedAt: "2026-09-09T00:00:00.000Z",
  };
}

function renderPanel(input: {
  value: WorkflowAuthoredDraft;
  selectedStep?: WorkflowExecutableStepV4;
}) {
  return renderToStaticMarkup(
    createElement(WorkflowBranchJoinAuthoringPanel, {
      draft: input.value,
      selectedStep: input.selectedStep,
      onMutate: () => undefined,
    }),
  );
}

describe("WorkflowBranchJoinAuthoringPanel", () => {
  test("renders an explicit isolated v3-to-v4 upgrade without caller audit fields", () => {
    const v3 = {
      ...document(),
      documentSchemaVersion: 3 as const,
      steps: [],
      dataBindings: [],
    } as unknown as WorkflowAuthoredDraft["executable"];
    const markup = renderPanel({ value: draft(v3) });
    expect(markup).toContain("Enable branch and join authoring");
    expect(markup).not.toMatch(/Actor|Audit|Timestamp|JSON/u);
    expect(markup).not.toContain("textarea");
  });

  test("blocks the v4 upgrade while a legacy condition remains", () => {
    const v3 = {
      documentSchemaVersion: 3 as const,
      title: "Legacy condition",
      triggers: [{ id: "manual", kind: "manual" as const }],
      inputs: [],
      outputs: [],
      steps: [
        {
          id: "legacy",
          kind: "action" as const,
          title: "Legacy",
          dependsOn: [],
          dependencyJoin: "all" as const,
          inputPorts: [],
          outputPorts: [],
          capability: { capabilityId: "test.legacy", version: 1 },
          condition: { kind: "input_equals" as const, inputId: "route", value: "docs" },
        },
      ],
      dataBindings: [],
      policies: { failureMode: "fail_fast" as const },
    };
    const markup = renderPanel({ value: draft(v3) });
    expect(markup).toContain("Upgrade is not ready");
    expect(markup).toContain("legacy condition");
    expect(markup).toMatch(/aria-disabled="true"|disabled=""/u);
  });

  test("renders finite branch outcomes, guarded predecessor controls, all join modes, and typed bindings", () => {
    const executable = document();
    const selected = executable.steps.find((step) => step.id === "work")!;
    const markup = renderPanel({ value: draft(executable), selectedStep: selected });
    expect(markup).toContain("Schema v4 requires manual root admission");
    expect(markup).toContain("Add branch");
    expect(markup).toContain("Equality outcome 1");
    expect(markup).toContain("Default unmatched values");
    expect(markup).toContain("Predecessor availability");
    expect(markup).toContain("ALL predecessors");
    expect(markup).toContain("ANY successful predecessor");
    expect(markup).toContain("SELECTED route predecessors");
    expect(markup).toContain("Typed data binding");
    expect(markup).not.toContain("textarea");
    expect(markup).not.toMatch(/Paste JSON|Raw document|Audit actor/u);
  });

  test("shows stable branch editing and removal controls for a selected branch", () => {
    const executable = document();
    const selected = executable.steps[0]!;
    const markup = renderPanel({ value: draft(executable), selectedStep: selected });
    expect(markup).toContain("Branch settings");
    expect(markup).toContain("Save branch");
    expect(markup).toContain("Remove branch");
    expect(markup).toContain("A persisted step id cannot change");
  });

  test("synchronously fences form state across workflow, selection, and revision scopes", () => {
    const executable = document();
    const branch = executable.steps[0];
    if (!branch || branch.kind !== "branch") throw new Error("branch fixture missing");
    const scopeA = workflowBranchJoinAuthoringScope(draft(), branch);
    const scopeB = workflowBranchJoinAuthoringScope(
      { ...draft(), workflowId: "workflow-other" },
      branch,
    );
    const current: ScopedPanelState = {
      scope: scopeA,
      branch: { ...workflowBranchDraftFromStep(executable, branch), title: "Unsaved title" },
      dependency: emptyWorkflowDependencyDraft(),
      join: workflowJoinDraftFromStep(executable, branch),
      binding: emptyWorkflowBindingDraft(),
      issue: "Stale issue",
    };
    const fallback: ScopedPanelState = {
      scope: scopeB,
      branch: workflowBranchDraftFromStep(executable, undefined),
      dependency: emptyWorkflowDependencyDraft(),
      join: workflowJoinDraftFromStep(executable, branch),
      binding: emptyWorkflowBindingDraft(),
      issue: "",
    };
    expect(currentWorkflowBranchJoinPanelState(scopeA, current, fallback)).toBe(current);
    expect(currentWorkflowBranchJoinPanelState(scopeB, current, fallback)).toBe(fallback);
    expect(currentWorkflowBranchJoinPanelState(scopeB, current, fallback).issue).toBe("");
  });
});
