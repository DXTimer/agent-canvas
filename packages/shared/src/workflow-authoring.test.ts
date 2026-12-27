import { describe, expect, test } from "bun:test";
import {
  applyWorkflowDraftMutations,
  validateWorkflowDraft,
  workflowEffectiveDependencies,
  workflowExecutableDigest,
  type WorkflowDraft,
  type WorkflowExecutableDocument,
} from "./workflow-authoring";
import {
  createStandaloneWorkflowRequestSchema,
  mutateStandaloneWorkflowDraftRequestSchema,
  workflowExecutableDocumentSchema,
} from "./schemas/workflow-authoring";
import { submitWorkflowImprovementProposalRequestSchema } from "./schemas/workflow-improvement";

const executable: WorkflowExecutableDocument = {
  documentSchemaVersion: 2,
  title: "Triage an intake",
  triggers: [{ id: "manual", kind: "manual" }],
  inputs: [],
  outputs: [],
  steps: [
    {
      id: "triage",
      kind: "agent",
      title: "Triage",
      dependsOn: [],
      dependencyJoin: "all",
      inputPorts: [],
      outputPorts: [{ id: "classification", schema: { type: "string" } }],
      objective: "Classify the intake",
      execution: {
        profileId: "founder",
        context: { kind: "run_default" },
        capabilityReferences: [],
        skillReferences: [],
        mcpReferences: [],
        authority: { mode: "read_only" },
        limits: {},
        resultContract: { acceptance: "capture_only" },
      },
    },
    {
      id: "approve",
      kind: "decision",
      title: "Approve",
      dependsOn: [],
      dependencyJoin: "all",
      inputPorts: [{ id: "classification", schema: { type: "string" } }],
      outputPorts: [],
      question: "Proceed?",
      inputSchema: { type: "object" },
      outcomes: [
        { id: "yes", label: "Yes", response: "approve", runOutcome: "continue" },
        { id: "no", label: "No", response: "deny", runOutcome: "fail" },
        { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
      ],
    },
  ],
  dataBindings: [],
  policies: { failureMode: "fail_fast" },
};

function draft(): Pick<WorkflowDraft, "executable" | "layout"> {
  return {
    executable: structuredClone(executable),
    layout: {
      steps: [
        { stepId: "triage", x: 0, y: 0 },
        { stepId: "approve", x: 300, y: 0 },
      ],
      groups: [],
    },
  };
}

describe("workflow authoring contract", () => {
  test("accepts immutable agent profile pins through create, mutation, and proposal boundaries", () => {
    const pinnedExecutable = structuredClone(executable);
    const agent = pinnedExecutable.steps[0];
    if (agent?.kind !== "agent")
      throw new Error("Expected the fixture's first step to be an agent.");
    agent.execution.profile = { id: "founder", version: 7 };

    const replacement = {
      type: "replace_step" as const,
      stepId: agent.id,
      step: agent,
    };

    expect(
      createStandaloneWorkflowRequestSchema.safeParse({
        workflowId: "triage",
        executable: pinnedExecutable,
      }).success,
    ).toBe(true);
    expect(
      mutateStandaloneWorkflowDraftRequestSchema.safeParse({
        expectedRevision: 1,
        expectedLayoutRevision: 1,
        clientMutationId: "pin-profile",
        mutations: [replacement],
      }).success,
    ).toBe(true);
    expect(
      submitWorkflowImprovementProposalRequestSchema.safeParse({
        baseDraftRevision: 1,
        baseLayoutRevision: 1,
        sourceSnapshotIds: ["source-1"],
        mutations: [replacement],
        rationale: "Pin the exact execution profile revision.",
        evaluationCases: [
          {
            id: "case-1",
            revision: 1,
            title: "Pinned profile",
            inputs: {},
            expected: {},
            sourceSnapshotIds: ["source-1"],
          },
        ],
      }).success,
    ).toBe(true);

    const invalidVersion = structuredClone(replacement);
    if (invalidVersion.step.kind !== "agent") throw new Error("Expected an agent replacement.");
    invalidVersion.step.execution.profile = { id: "founder", version: 0 };
    expect(
      mutateStandaloneWorkflowDraftRequestSchema.safeParse({
        expectedRevision: 1,
        expectedLayoutRevision: 1,
        clientMutationId: "invalid-profile-version",
        mutations: [invalidVersion],
      }).success,
    ).toBe(false);

    const unknownProfileField = structuredClone(replacement) as unknown as {
      step: { execution: { profile: Record<string, unknown> } };
    };
    unknownProfileField.step.execution.profile.unexpected = true;
    expect(
      mutateStandaloneWorkflowDraftRequestSchema.safeParse({
        expectedRevision: 1,
        expectedLayoutRevision: 1,
        clientMutationId: "unknown-profile-field",
        mutations: [unknownProfileField],
      }).success,
    ).toBe(false);
  });

  test("keeps schema-v1 manual compatibility and closes schema-v2 trigger shapes", () => {
    const v1 = { ...structuredClone(executable), documentSchemaVersion: 1 as const };
    expect(workflowExecutableDocumentSchema.safeParse(v1).success).toBe(true);
    expect(validateWorkflowDraft({ executable: v1, layout: draft().layout })).toEqual([]);

    const v2: WorkflowExecutableDocument = {
      ...structuredClone(executable),
      documentSchemaVersion: 2,
      inputs: [{ id: "repositoryId", schema: { type: "string" }, required: true }],
      triggers: [
        {
          id: "opened",
          kind: "external_event",
          eventContract: { capabilityId: "pull_request", version: 1 },
          integrationId: "github-main",
          predicates: [{ fieldId: "action", operator: "equals", value: "opened" }],
          inputBindings: [{ fieldId: "repositoryId", inputId: "repositoryId" }],
          runtimePolicy: {
            profile: { id: "review", version: 3 },
            context: { kind: "subject_repository" },
          },
          correlation: { kind: "subject" },
          lateDelivery: { maxAgeMs: 60_000 },
        },
      ],
    };
    expect(workflowExecutableDocumentSchema.safeParse(v2).success).toBe(true);
    expect(validateWorkflowDraft({ executable: v2, layout: draft().layout })).toEqual([]);

    expect(
      workflowExecutableDocumentSchema.safeParse({
        ...v2,
        triggers: [{ ...v2.triggers[0], unexpectedProviderPayload: true }],
      }).success,
    ).toBe(false);
    expect(
      validateWorkflowDraft({
        executable: {
          ...v2,
          triggers: [
            { id: "one", kind: "manual" },
            { id: "two", kind: "manual" },
          ],
        },
        layout: draft().layout,
      }),
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "ambiguous_manual_trigger" })]),
    );
  });

  test("applies semantic and layout operations without mutating the source draft", () => {
    const before = draft();
    const beforeDigest = workflowExecutableDigest(before.executable);
    const changed = applyWorkflowDraftMutations(before, [
      { type: "connect_dependency", stepId: "approve", dependsOnStepId: "triage" },
      {
        type: "connect_binding",
        binding: {
          id: "classification",
          source: { kind: "step_output", stepId: "triage", outputId: "classification" },
          target: { kind: "step_input", stepId: "approve", inputId: "classification" },
        },
      },
      { type: "move_step", stepId: "triage", x: 42, y: 84 },
    ]);

    expect(before.executable.steps[1]?.dependsOn).toEqual([]);
    expect(changed.executable.steps[1]?.dependsOn).toEqual(["triage"]);
    expect(changed.executable.dataBindings.map((binding) => binding.id)).toEqual([
      "classification",
    ]);
    expect(changed.layout.steps[0]).toMatchObject({ stepId: "triage", x: 42, y: 84 });
    expect(workflowExecutableDigest(changed.executable)).not.toBe(beforeDigest);
  });

  test("layout-only edits preserve the executable digest", () => {
    const before = draft();
    const changed = applyWorkflowDraftMutations(before, [
      { type: "move_step", stepId: "triage", x: 900, y: -20 },
    ]);

    expect(workflowExecutableDigest(changed.executable)).toBe(
      workflowExecutableDigest(before.executable),
    );
  });

  test("draft validation reports activation blockers and non-semantic layout warnings", () => {
    const invalid = draft();
    invalid.executable = {
      ...invalid.executable,
      steps: invalid.executable.steps.map((step) =>
        step.id === "triage"
          ? { ...step, dependsOn: ["approve"] }
          : { ...step, dependsOn: ["triage"] },
      ),
    };
    invalid.layout = {
      ...invalid.layout,
      steps: [...invalid.layout.steps, { stepId: "removed", x: 1, y: 1 }],
    };

    expect(validateWorkflowDraft(invalid)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "dependency_cycle", severity: "error" }),
        expect.objectContaining({ code: "orphan_step_layout", severity: "warning" }),
      ]),
    );
  });

  test("removing a step cleans its dependencies, bindings, and layout references", () => {
    const connected = applyWorkflowDraftMutations(draft(), [
      { type: "connect_dependency", stepId: "approve", dependsOnStepId: "triage" },
      {
        type: "connect_binding",
        binding: {
          id: "classification",
          source: { kind: "step_output", stepId: "triage", outputId: "classification" },
          target: { kind: "step_input", stepId: "approve", inputId: "classification" },
        },
      },
    ]);
    const removed = applyWorkflowDraftMutations(connected, [
      { type: "remove_step", stepId: "triage" },
    ]);

    expect(removed.executable.steps.map((step) => step.id)).toEqual(["approve"]);
    expect(removed.executable.steps[0]?.dependsOn).toEqual([]);
    expect(removed.executable.dataBindings).toEqual([]);
    expect(removed.layout.steps.map((item) => item.stepId)).toEqual(["approve"]);
  });

  test("validates workflow boundary bindings, required ports, schemas, and conditions", () => {
    const candidate = draft();
    candidate.executable = {
      ...candidate.executable,
      inputs: [{ id: "request", schema: { type: "string" }, required: true }],
      outputs: [{ id: "decision", schema: { type: "string" }, required: true }],
      steps: candidate.executable.steps.map((step) => {
        if (step.id === "triage") {
          return {
            ...step,
            inputPorts: [{ id: "request", schema: { type: "string" }, required: true }],
          };
        }
        return {
          ...step,
          condition: {
            kind: "step_output_equals" as const,
            stepId: "triage",
            outputId: "classification",
            value: "ready",
          },
          outputPorts: [{ id: "decision", schema: { type: "string" } }],
        };
      }),
      dataBindings: [
        {
          id: "request",
          source: { kind: "workflow_input", inputId: "request" },
          target: { kind: "step_input", stepId: "triage", inputId: "request" },
        },
        {
          id: "classification",
          source: { kind: "step_output", stepId: "triage", outputId: "classification" },
          target: { kind: "step_input", stepId: "approve", inputId: "classification" },
        },
        {
          id: "decision",
          source: { kind: "step_output", stepId: "approve", outputId: "decision" },
          target: { kind: "workflow_output", outputId: "decision" },
        },
      ],
    };

    expect(validateWorkflowDraft(candidate).filter((issue) => issue.severity === "error")).toEqual(
      [],
    );

    candidate.executable = {
      ...candidate.executable,
      outputs: [{ id: "decision", schema: { type: "number" }, required: true }],
    };
    expect(validateWorkflowDraft(candidate)).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "incompatible_binding_schema" })]),
    );
  });

  test("blocks empty workflows and incomplete structured decisions", () => {
    const empty = draft();
    empty.executable = { ...empty.executable, steps: [] };
    expect(validateWorkflowDraft(empty)).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "step_required" })]),
    );

    const incomplete = draft();
    incomplete.executable = {
      ...incomplete.executable,
      steps: incomplete.executable.steps.map((step) =>
        step.kind === "decision"
          ? { ...step, outcomes: step.outcomes.filter((outcome) => outcome.response !== "cancel") }
          : step,
      ),
    };
    expect(validateWorkflowDraft(incomplete)).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "decision_outcome_required" })]),
    );
  });

  test("treats data bindings and output conditions as effective readiness dependencies", () => {
    const candidate = draft();
    candidate.executable = {
      ...candidate.executable,
      steps: candidate.executable.steps.map((step) =>
        step.id === "approve"
          ? {
              ...step,
              condition: {
                kind: "step_output_equals" as const,
                stepId: "triage",
                outputId: "classification",
                value: "ready",
              },
            }
          : step,
      ),
      dataBindings: [
        {
          id: "classification",
          source: { kind: "step_output", stepId: "triage", outputId: "classification" },
          target: { kind: "step_input", stepId: "approve", inputId: "classification" },
        },
      ],
    };

    expect([...workflowEffectiveDependencies(candidate.executable)]).toEqual([
      ["triage", []],
      ["approve", ["triage"]],
    ]);
    expect(validateWorkflowDraft(candidate).filter((issue) => issue.severity === "error")).toEqual(
      [],
    );
  });

  test("uses stable code-point canonicalization for executable digests", () => {
    const first = structuredClone(executable);
    const second = structuredClone(executable);
    first.inputs = [{ id: "unicode", schema: { é: true, "e\u0301": false }, required: false }];
    second.inputs = [{ id: "unicode", schema: { "e\u0301": false, é: true }, required: false }];

    expect(workflowExecutableDigest(first)).toBe(workflowExecutableDigest(second));
  });
});
