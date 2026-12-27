import { describe, expect, test } from "bun:test";
import {
  applyWorkflowDraftMutations,
  applyWorkflowDraftMutationBatch,
  emptyWorkflowLayout,
  workflowDraftMutationSchema,
  type WorkflowAuthoredDraft,
  type WorkflowExecutableDocument,
} from "@agent-canvas/shared";
import type {
  WorkflowDependencyEdgeV4,
  WorkflowDependencyJoinV4,
  WorkflowExecutableDocumentV4,
  WorkflowExecutableStepV4,
} from "../../../shared/src/workflow-branch-join-contract";
import {
  buildConnectWorkflowBindingBatch,
  buildConnectWorkflowDependencyBatch,
  buildDisconnectWorkflowBindingBatch,
  buildDisconnectWorkflowDependencyBatch,
  buildWorkflowBranchBatch,
  buildWorkflowJoinBatch,
  changeWorkflowBindingSource,
  changeWorkflowBranchSource,
  changeWorkflowDependencyPredecessor,
  changeWorkflowJoinKind,
  gateWorkflowBranchJoinSubmission,
  workflowBindingSourceOptions,
  workflowBindingTargetOptions,
  workflowBranchDraftFromStep,
  workflowBranchJoinAuthoringScope,
  workflowBranchSourceOptions,
  workflowGuardOptions,
  workflowJoinDraftFromStep,
  workflowJoinSelectorOptions,
  workflowV4UpgradeBatch,
  workflowV4UpgradeIssue,
} from "./workflow-branch-join-authoring-model";

const stringSchema = { type: "string" } as const;
const routeSchema = { type: "string", enum: ["docs", "code"] } as const;

function edge(
  stepId: string,
  availability: WorkflowDependencyEdgeV4["availability"] = { kind: "always" },
): WorkflowDependencyEdgeV4 {
  return { stepId, availability };
}

function action(input: {
  id: string;
  dependsOn?: readonly WorkflowDependencyEdgeV4[];
  dependencyJoin?: WorkflowDependencyJoinV4;
  inputIds?: readonly string[];
  outputIds?: readonly string[];
}): WorkflowExecutableStepV4 {
  return {
    id: input.id,
    kind: "action",
    title: input.id,
    dependsOn: input.dependsOn ?? [],
    dependencyJoin: input.dependencyJoin ?? { kind: "all" },
    inputPorts: (input.inputIds ?? []).map((id) => ({ id, schema: stringSchema, required: true })),
    outputPorts: (input.outputIds ?? []).map((id) => ({
      id,
      schema: stringSchema,
      required: true,
    })),
    capability: { capabilityId: `test.${input.id}`, version: 1 },
  };
}

function document(): WorkflowExecutableDocumentV4 {
  return {
    documentSchemaVersion: 4,
    title: "Branch join authoring",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [
      { id: "route", schema: routeSchema, required: true },
      { id: "payload", schema: stringSchema, required: true },
    ],
    outputs: [{ id: "result", schema: stringSchema, required: true }],
    steps: [
      {
        id: "classify",
        kind: "branch",
        title: "Classify",
        dependsOn: [],
        dependencyJoin: { kind: "all" },
        inputPorts: [],
        outputPorts: [],
        source: { kind: "workflow_input", inputId: "route" },
        outcomes: [
          { id: "docs", label: "Docs", match: { kind: "equals", value: "docs" } },
          { id: "code", label: "Code", match: { kind: "equals", value: "code" } },
        ],
      },
      action({
        id: "docs",
        dependsOn: [
          edge("classify", {
            kind: "branch_outcome_selected",
            stepId: "classify",
            outcomeId: "docs",
          }),
        ],
        outputIds: ["result"],
      }),
      action({
        id: "code",
        dependsOn: [
          edge("classify", {
            kind: "branch_outcome_selected",
            stepId: "classify",
            outcomeId: "code",
          }),
        ],
        outputIds: ["result"],
      }),
      action({
        id: "package",
        dependsOn: [edge("docs"), edge("code")],
        dependencyJoin: {
          kind: "selected",
          selector: { kind: "branch_outcome", stepId: "classify" },
          routes: [
            { outcomeId: "docs", predecessorStepIds: ["docs"] },
            { outcomeId: "code", predecessorStepIds: ["code"] },
          ],
          onSelectedNonSuccess: "fail",
        },
        inputIds: ["primary"],
        outputIds: ["result"],
      }),
    ],
    dataBindings: [
      {
        id: "docs-package",
        source: { kind: "step_output", stepId: "docs", outputId: "result" },
        availability: {
          kind: "join_predecessor_selected",
          stepId: "package",
          predecessorStepId: "docs",
        },
        target: { kind: "step_input", stepId: "package", inputId: "primary" },
      },
      {
        id: "code-package",
        source: { kind: "step_output", stepId: "code", outputId: "result" },
        availability: {
          kind: "join_predecessor_selected",
          stepId: "package",
          predecessorStepId: "code",
        },
        target: { kind: "step_input", stepId: "package", inputId: "primary" },
      },
      {
        id: "package-result",
        source: { kind: "step_output", stepId: "package", outputId: "result" },
        availability: { kind: "always" },
        target: { kind: "workflow_output", outputId: "result" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

function draft(executable: WorkflowExecutableDocumentV4 = document()): WorkflowAuthoredDraft {
  return {
    workflowId: "workflow-1",
    revision: 3,
    layoutRevision: 1,
    executable,
    layout: emptyWorkflowLayout(),
    createdAt: "2026-09-09T00:00:00.000Z",
    updatedAt: "2026-09-09T00:00:00.000Z",
  };
}

function v3Draft(condition = false): WorkflowAuthoredDraft {
  const executable: WorkflowExecutableDocument = {
    documentSchemaVersion: 3,
    title: "V3",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      {
        id: "review",
        kind: "decision",
        title: "Review",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
        inputSchema: { type: "object" },
        question: "Continue?",
        outcomes: [{ id: "yes", label: "Yes", response: "approve", runOutcome: "continue" }],
        ...(condition
          ? { condition: { kind: "input_equals" as const, inputId: "route", value: "docs" } }
          : {}),
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
  return { ...draft(), executable };
}

describe("workflow branch/join authoring model", () => {
  test("emits only the explicit v4 upgrade and blocks legacy conditions", () => {
    expect(workflowV4UpgradeBatch(v3Draft(false))).toEqual({
      ok: true,
      mutations: [{ type: "upgrade_document_schema", targetVersion: 4 }],
    });
    expect(workflowV4UpgradeIssue(v3Draft(true))).toContain("legacy condition");
    expect(workflowV4UpgradeBatch(v3Draft(true))).toEqual(expect.objectContaining({ ok: false }));
  });

  test("adds and edits finite typed branch outcomes without free-form document data", () => {
    const sourceValue = workflowBranchSourceOptions(document()).find(
      (option) =>
        option.data.source.kind === "workflow_input" && option.data.source.inputId === "route",
    )!.value;
    const added = buildWorkflowBranchBatch({
      draft: draft(),
      form: {
        id: "secondary-classifier",
        title: "Secondary classifier",
        sourceValue,
        equalityOutcomes: [{ id: "docs", label: "Docs", scalarKind: "string", value: "docs" }],
        fallback: "default",
        defaultOutcomeId: "otherwise",
        defaultOutcomeLabel: "Otherwise",
      },
    });
    expect(added).toEqual(
      expect.objectContaining({ ok: true, stepId: "secondary-classifier", isNew: true }),
    );
    if (!added.ok) return;
    expect(added.mutations).toEqual([
      {
        type: "add_step_v4",
        step: expect.objectContaining({
          id: "secondary-classifier",
          outcomes: [
            { id: "docs", label: "Docs", match: { kind: "equals", value: "docs" } },
            { id: "otherwise", label: "Otherwise", match: { kind: "default" } },
          ],
        }),
      },
    ]);
    expect(
      added.mutations.every((mutation) => workflowDraftMutationSchema.safeParse(mutation).success),
    ).toBe(true);

    const existing = document().steps[0];
    if (!existing || existing.kind !== "branch") throw new Error("branch fixture missing");
    const form = workflowBranchDraftFromStep(document(), existing);
    const edited = buildWorkflowBranchBatch({
      draft: draft(),
      existing,
      form: { ...form, title: "Classify request" },
    });
    expect(edited).toEqual(
      expect.objectContaining({
        ok: true,
        stepId: "classify",
        isNew: false,
        mutations: [
          expect.objectContaining({
            type: "replace_step_v4",
            stepId: "classify",
            step: expect.objectContaining({ id: "classify", title: "Classify request" }),
          }),
        ],
      }),
    );
  });

  test("offers only finite branch sources and schema-compatible binding targets", () => {
    const sources = workflowBranchSourceOptions(document());
    expect(sources.map((option) => option.label)).toContain("route");
    expect(sources.some((option) => option.label === "payload")).toBe(true);
    const bindingSource = workflowBindingSourceOptions(document()).find(
      (option) =>
        option.data.source.kind === "workflow_input" && option.data.source.inputId === "payload",
    )!;
    expect(
      workflowBindingTargetOptions(document(), bindingSource.value).map((option) => option.label),
    ).toContain("package · primary");
  });

  test("builds ALL, ANY, and SELECTED joins and rewrites predecessor bindings atomically", () => {
    const joinDocument: WorkflowExecutableDocumentV4 = {
      ...document(),
      steps: document().steps.map((step) =>
        step.id === "docs" || step.id === "code"
          ? { ...step, dependsOn: [] }
          : step.id === "package" && step.kind === "action"
            ? {
                ...step,
                inputPorts: [
                  { id: "docsInput", schema: stringSchema, required: false },
                  { id: "codeInput", schema: stringSchema, required: false },
                ],
              }
            : step,
      ),
      dataBindings: document().dataBindings.map((binding) =>
        binding.id === "docs-package" && binding.target.kind === "step_input"
          ? { ...binding, target: { ...binding.target, inputId: "docsInput" } }
          : binding.id === "code-package" && binding.target.kind === "step_input"
            ? { ...binding, target: { ...binding.target, inputId: "codeInput" } }
            : binding,
      ),
    };
    const all = buildWorkflowJoinBatch({
      draft: draft(joinDocument),
      targetStepId: "package",
      form: { kind: "all", terminalPolicy: "fail", selectorValue: "", routes: {} },
    });
    expect(all).toEqual(expect.objectContaining({ ok: true }));
    if (!all.ok) return;
    expect(all.mutations[0]).toEqual({
      type: "set_dependency_join_v4",
      stepId: "package",
      join: { kind: "all" },
    });
    expect(all.mutations.filter((mutation) => mutation.type === "disconnect_binding")).toHaveLength(
      2,
    );
    expect(
      all.mutations
        .filter((mutation) => mutation.type === "connect_binding_v4")
        .every(
          (mutation) =>
            mutation.type === "connect_binding_v4" &&
            mutation.binding.source.kind === "step_output" &&
            "availability" in mutation.binding &&
            mutation.binding.availability.kind === "always",
        ),
    ).toBe(true);

    const any = buildWorkflowJoinBatch({
      draft: draft(joinDocument),
      targetStepId: "package",
      form: { kind: "any", terminalPolicy: "needs_attention", selectorValue: "", routes: {} },
    });
    expect(any).toEqual(expect.objectContaining({ ok: true }));
    if (any.ok) {
      expect(any.mutations[0]).toEqual({
        type: "set_dependency_join_v4",
        stepId: "package",
        join: { kind: "any", onExhausted: "needs_attention" },
      });
    }

    const packageStep = joinDocument.steps.find((step) => step.id === "package")!;
    const selectedForm = workflowJoinDraftFromStep(joinDocument, packageStep);
    expect(
      buildWorkflowJoinBatch({
        draft: draft(joinDocument),
        targetStepId: "package",
        form: selectedForm,
      }),
    ).toEqual(expect.objectContaining({ ok: true }));
  });

  test("co-batches a new selected predecessor with explicit route membership", () => {
    const executable = { ...document(), steps: [...document().steps, action({ id: "security" })] };
    const result = buildConnectWorkflowDependencyBatch({
      draft: draft(executable),
      targetStepId: "package",
      form: {
        predecessorStepId: "security",
        guardValue: "always",
        selectedRouteOutcomeIds: ["code"],
      },
    });
    expect(result).toEqual(expect.objectContaining({ ok: true }));
    if (!result.ok) return;
    expect(result.mutations).toEqual([
      {
        type: "connect_dependency_v4",
        stepId: "package",
        dependency: { stepId: "security", availability: { kind: "always" } },
      },
      {
        type: "set_dependency_join_v4",
        stepId: "package",
        join: expect.objectContaining({
          kind: "selected",
          routes: [
            { outcomeId: "docs", predecessorStepIds: ["docs"] },
            { outcomeId: "code", predecessorStepIds: ["code", "security"] },
          ],
        }),
      },
    ]);
  });

  test("rejects disconnects that would empty a selected route", () => {
    expect(
      buildDisconnectWorkflowDependencyBatch({
        draft: draft(),
        targetStepId: "package",
        predecessorStepId: "docs",
      }),
    ).toEqual(
      expect.objectContaining({
        ok: false,
        issue: expect.stringContaining("would have no predecessor"),
      }),
    );
  });

  test("connects workflow inputs without availability and enforces winner guards for step outputs", () => {
    const executable: WorkflowExecutableDocumentV4 = {
      ...document(),
      steps: [...document().steps, action({ id: "sink", inputIds: ["payload"] })],
    };
    const source = workflowBindingSourceOptions(executable).find(
      (option) =>
        option.data.source.kind === "workflow_input" && option.data.source.inputId === "payload",
    )!;
    const target = workflowBindingTargetOptions(executable, source.value).find(
      (option) => option.data.kind === "step_input" && option.data.stepId === "sink",
    )!;
    const connected = buildConnectWorkflowBindingBatch({
      draft: draft(executable),
      form: {
        id: "payload-sink",
        sourceValue: source.value,
        targetValue: target.value,
        guardValue: "always",
      },
    });
    expect(connected).toEqual({
      ok: true,
      mutations: [
        {
          type: "connect_binding_v4",
          binding: {
            id: "payload-sink",
            source: { kind: "workflow_input", inputId: "payload" },
            target: { kind: "step_input", stepId: "sink", inputId: "payload" },
          },
        },
      ],
    });

    const docsSource = workflowBindingSourceOptions(document()).find(
      (option) => option.data.source.kind === "step_output" && option.data.source.stepId === "docs",
    )!;
    const packageTarget = workflowBindingTargetOptions(document(), docsSource.value).find(
      (option) => option.data.kind === "step_input" && option.data.stepId === "package",
    )!;
    expect(
      buildConnectWorkflowBindingBatch({
        draft: draft(),
        form: {
          id: "wrong-guard",
          sourceValue: docsSource.value,
          targetValue: packageTarget.value,
          guardValue: "always",
        },
      }),
    ).toEqual(
      expect.objectContaining({ ok: false, issue: expect.stringContaining("winner-membership") }),
    );
  });

  test("prevents removal of a binding required on a reachable path", () => {
    const result = buildDisconnectWorkflowBindingBatch({
      draft: draft(),
      bindingId: "docs-package",
    });
    expect(result).toEqual(expect.objectContaining({ ok: false }));
  });

  test("constructively upgrades v3, adds a branch, guards both routes, and selects a join", () => {
    const v3: WorkflowExecutableDocument = {
      documentSchemaVersion: 3,
      title: "Constructive authoring",
      triggers: [{ id: "manual", kind: "manual" }],
      inputs: [{ id: "route", schema: routeSchema, required: true }],
      outputs: [],
      steps: [
        {
          id: "docs",
          kind: "action",
          title: "Docs",
          dependsOn: [],
          dependencyJoin: "all",
          inputPorts: [],
          outputPorts: [],
          capability: { capabilityId: "test.docs", version: 1 },
        },
        {
          id: "code",
          kind: "action",
          title: "Code",
          dependsOn: [],
          dependencyJoin: "all",
          inputPorts: [],
          outputPorts: [],
          capability: { capabilityId: "test.code", version: 1 },
        },
        {
          id: "package",
          kind: "action",
          title: "Package",
          dependsOn: ["docs", "code"],
          dependencyJoin: "all",
          inputPorts: [],
          outputPorts: [],
          capability: { capabilityId: "test.package", version: 1 },
        },
      ],
      dataBindings: [],
      policies: { failureMode: "fail_fast" },
    };
    const original = { ...v3Draft(false), executable: v3 };
    const upgrade = workflowV4UpgradeBatch(original);
    expect(upgrade).toEqual(expect.objectContaining({ ok: true }));
    if (!upgrade.ok) return;
    const upgraded = applyWorkflowDraftMutationBatch(
      { executable: v3, layout: emptyWorkflowLayout() },
      upgrade.mutations,
      { actor: { kind: "human", id: "operator" }, at: "2026-09-09T00:00:01.000Z" },
    );
    if (upgraded.executable.documentSchemaVersion !== 4) {
      throw new Error("constructive upgrade did not produce schema v4");
    }
    let current = draft(upgraded.executable);
    const sourceValue = workflowBranchSourceOptions(upgraded.executable).find(
      (option) =>
        option.data.source.kind === "workflow_input" && option.data.source.inputId === "route",
    )!.value;
    const branchResult = buildWorkflowBranchBatch({
      draft: current,
      form: {
        id: "route-branch",
        title: "Route branch",
        sourceValue,
        equalityOutcomes: [
          { id: "docs", label: "Docs", scalarKind: "string", value: "docs" },
          { id: "code", label: "Code", scalarKind: "string", value: "code" },
        ],
        fallback: "none",
        defaultOutcomeId: "otherwise",
        defaultOutcomeLabel: "Otherwise",
      },
    });
    expect(branchResult).toEqual(expect.objectContaining({ ok: true }));
    if (!branchResult.ok) return;
    let applied = applyWorkflowDraftMutations(
      { executable: current.executable, layout: current.layout },
      branchResult.mutations,
    );
    current = { ...current, executable: applied.executable, layout: applied.layout, revision: 4 };
    if (current.executable.documentSchemaVersion !== 4) return;

    for (const [targetStepId, outcomeId] of [
      ["docs", "docs"],
      ["code", "code"],
    ] as const) {
      const guardValue = workflowGuardOptions(current.executable).find(
        (option) =>
          option.data.kind === "branch_outcome_selected" &&
          option.data.stepId === "route-branch" &&
          option.data.outcomeId === outcomeId,
      )!.value;
      const dependencyResult = buildConnectWorkflowDependencyBatch({
        draft: current,
        targetStepId,
        form: {
          predecessorStepId: "route-branch",
          guardValue,
          selectedRouteOutcomeIds: [],
        },
      });
      expect(dependencyResult).toEqual(expect.objectContaining({ ok: true }));
      if (!dependencyResult.ok) return;
      applied = applyWorkflowDraftMutations(
        { executable: current.executable, layout: current.layout },
        dependencyResult.mutations,
      );
      current = {
        ...current,
        executable: applied.executable,
        layout: applied.layout,
        revision: current.revision + 1,
      };
      if (current.executable.documentSchemaVersion !== 4) return;
    }

    const selectorValue = workflowJoinSelectorOptions(current.executable).find(
      (option) => option.data.kind === "branch_outcome" && option.data.stepId === "route-branch",
    )!.value;
    const joinResult = buildWorkflowJoinBatch({
      draft: current,
      targetStepId: "package",
      form: {
        kind: "selected",
        terminalPolicy: "needs_attention",
        selectorValue,
        routes: { docs: ["docs"], code: ["code"] },
      },
    });
    expect(joinResult).toEqual(expect.objectContaining({ ok: true }));
    if (!joinResult.ok) return;
    applied = applyWorkflowDraftMutations(
      { executable: current.executable, layout: current.layout },
      joinResult.mutations,
    );
    if (applied.executable.documentSchemaVersion !== 4) return;
    expect(applied.executable.steps.find((step) => step.id === "docs")?.dependsOn).toEqual([
      edge("route-branch", {
        kind: "branch_outcome_selected",
        stepId: "route-branch",
        outcomeId: "docs",
      }),
    ]);
    expect(applied.executable.steps.find((step) => step.id === "package")?.dependencyJoin).toEqual({
      kind: "selected",
      selector: { kind: "branch_outcome", stepId: "route-branch" },
      routes: [
        { outcomeId: "docs", predecessorStepIds: ["docs"] },
        { outcomeId: "code", predecessorStepIds: ["code"] },
      ],
      onSelectedNonSuccess: "needs_attention",
    });
  });

  test("clears dependent selector values when their controlling identity changes", () => {
    const branchForm = workflowBranchDraftFromStep(document(), undefined);
    expect(
      changeWorkflowBranchSource(
        {
          ...branchForm,
          equalityOutcomes: [{ id: "x", label: "X", scalarKind: "number", value: "7" }],
        },
        "new-source",
      ).equalityOutcomes,
    ).toEqual([{ id: "x", label: "X", scalarKind: "string", value: "" }]);
    expect(
      changeWorkflowDependencyPredecessor(
        {
          predecessorStepId: "old",
          guardValue: "branch:old",
          selectedRouteOutcomeIds: ["same-id"],
        },
        "new",
      ),
    ).toEqual({ predecessorStepId: "new", guardValue: "always", selectedRouteOutcomeIds: [] });
    expect(
      changeWorkflowJoinKind(
        {
          kind: "selected",
          terminalPolicy: "fail",
          selectorValue: "coincident-id",
          routes: { same: ["same-id"] },
        },
        "any",
      ),
    ).toEqual({
      kind: "any",
      terminalPolicy: "fail",
      selectorValue: "",
      routes: {},
    });
    expect(
      changeWorkflowBindingSource(
        {
          id: "binding",
          sourceValue: "old",
          targetValue: "same-input-schema",
          guardValue: "same-guard-id",
        },
        "new",
      ),
    ).toEqual({ id: "binding", sourceValue: "new", targetValue: "", guardValue: "always" });
  });

  test("enumerates selector outcomes and scoped render identities", () => {
    expect(workflowJoinSelectorOptions(document()).map((option) => option.label)).toContain(
      "Classify branch outcomes",
    );
    expect(workflowGuardOptions(document()).map((option) => option.label)).toEqual(
      expect.arrayContaining(["Always available", "Classify selects Docs", "package selects docs"]),
    );
    const classify = document().steps.find((step) => step.id === "classify")!;
    expect(workflowBranchJoinAuthoringScope(draft(), classify)).not.toBe(
      workflowBranchJoinAuthoringScope({ ...draft(), workflowId: "workflow-2" }, classify),
    );
    expect(workflowBranchJoinAuthoringScope(draft(), classify)).not.toBe(
      workflowBranchJoinAuthoringScope({ ...draft(), revision: 4 }, classify),
    );
    expect(
      gateWorkflowBranchJoinSubmission("workflow-b:work", "workflow-a:work", {
        ok: true,
        mutations: [{ type: "set_dependency_join_v4", stepId: "work", join: { kind: "all" } }],
      }),
    ).toEqual(
      expect.objectContaining({
        ok: false,
        issue: expect.stringContaining("workflow or selected step changed"),
      }),
    );
    const applied = applyWorkflowDraftMutations(
      { executable: document(), layout: emptyWorkflowLayout() },
      [
        {
          type: "set_dependency_join_v4",
          stepId: "package",
          join: { kind: "any", onExhausted: "fail" },
        },
      ],
    );
    expect(applied.executable.documentSchemaVersion).toBe(4);
  });
});
