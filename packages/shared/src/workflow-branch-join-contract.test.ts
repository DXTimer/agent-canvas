import { describe, expect, test } from "bun:test";
import {
  createStandaloneWorkflowRequestSchema,
  workflowAuthoredExecutableDocumentSchema,
  workflowDraftMutationSchema,
  workflowExecutableDocumentSchema,
} from "./schemas/workflow-authoring";
import {
  applyWorkflowDraftMutationBatch,
  applyWorkflowDraftMutations,
  emptyWorkflowLayout,
  validateWorkflowDraft,
  type WorkflowExecutableDocument,
} from "./workflow-authoring";
import {
  isWorkflowSchemaV4Marker,
  resolveWorkflowAnyJoin,
  resolveWorkflowSelectedJoin,
  selectWorkflowBranchOutcome,
  upgradeWorkflowDocumentV3ToV4,
  validateWorkflowBranchJoinContract,
  workflowBranchJoinCanonicalDigest,
  workflowV4PublicActivationDecision,
  type WorkflowDependencyEdgeV4,
  type WorkflowDependencyJoinV4,
  type WorkflowExecutableDocumentV4,
  type WorkflowExecutableStepV4,
  type WorkflowJoinSelectionRecord,
} from "./workflow-branch-join-contract";
import { canonicalWorkflowJson } from "./workflow-domain";

const stringSchema = { type: "string" };
const routeSchema = { type: "string", enum: ["docs", "code"] };

function edge(
  stepId: string,
  availability: WorkflowDependencyEdgeV4["availability"] = { kind: "always" },
): WorkflowDependencyEdgeV4 {
  return { stepId, availability };
}

function actionStep(input: {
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

function selectedDocument(): WorkflowExecutableDocumentV4 {
  return {
    documentSchemaVersion: 4,
    title: "Explicit PR branch and join",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [
      { id: "route", schema: routeSchema, required: true },
      { id: "payload", schema: stringSchema, required: true },
    ],
    outputs: [{ id: "package", schema: stringSchema, required: true }],
    steps: [
      {
        id: "classify",
        kind: "branch",
        title: "Classify PR",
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
      actionStep({
        id: "docs-review",
        dependsOn: [
          edge("classify", {
            kind: "branch_outcome_selected",
            stepId: "classify",
            outcomeId: "docs",
          }),
        ],
        inputIds: ["payload"],
        outputIds: ["result"],
      }),
      actionStep({
        id: "unit",
        dependsOn: [
          edge("classify", {
            kind: "branch_outcome_selected",
            stepId: "classify",
            outcomeId: "code",
          }),
        ],
        inputIds: ["payload"],
        outputIds: ["result"],
      }),
      actionStep({
        id: "security",
        dependsOn: [
          edge("classify", {
            kind: "branch_outcome_selected",
            stepId: "classify",
            outcomeId: "code",
          }),
        ],
        inputIds: ["payload"],
      }),
      actionStep({
        id: "package",
        dependsOn: [edge("docs-review"), edge("unit"), edge("security")],
        dependencyJoin: {
          kind: "selected",
          selector: { kind: "branch_outcome", stepId: "classify" },
          routes: [
            { outcomeId: "docs", predecessorStepIds: ["docs-review"] },
            { outcomeId: "code", predecessorStepIds: ["unit", "security"] },
          ],
          onSelectedNonSuccess: "fail",
        },
        inputIds: ["primary"],
        outputIds: ["package"],
      }),
    ],
    dataBindings: [
      {
        id: "payload-docs",
        source: { kind: "workflow_input", inputId: "payload" },
        target: { kind: "step_input", stepId: "docs-review", inputId: "payload" },
      },
      {
        id: "payload-unit",
        source: { kind: "workflow_input", inputId: "payload" },
        target: { kind: "step_input", stepId: "unit", inputId: "payload" },
      },
      {
        id: "payload-security",
        source: { kind: "workflow_input", inputId: "payload" },
        target: { kind: "step_input", stepId: "security", inputId: "payload" },
      },
      {
        id: "docs-package",
        source: { kind: "step_output", stepId: "docs-review", outputId: "result" },
        availability: {
          kind: "join_predecessor_selected",
          stepId: "package",
          predecessorStepId: "docs-review",
        },
        target: { kind: "step_input", stepId: "package", inputId: "primary" },
      },
      {
        id: "unit-package",
        source: { kind: "step_output", stepId: "unit", outputId: "result" },
        availability: {
          kind: "join_predecessor_selected",
          stepId: "package",
          predecessorStepId: "unit",
        },
        target: { kind: "step_input", stepId: "package", inputId: "primary" },
      },
      {
        id: "package-output",
        source: { kind: "step_output", stepId: "package", outputId: "package" },
        availability: { kind: "always" },
        target: { kind: "workflow_output", outputId: "package" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

function v3Document(): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 3,
    title: "V3 source",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [{ id: "result", schema: stringSchema, required: true }],
    steps: [
      {
        id: "work",
        kind: "action",
        title: "Work",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [{ id: "result", schema: stringSchema, required: true }],
        capability: { capabilityId: "test.work", version: 1 },
      },
    ],
    dataBindings: [
      {
        id: "result",
        source: { kind: "step_output", stepId: "work", outputId: "result" },
        target: { kind: "workflow_output", outputId: "result" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

function branchSourceReachabilityDocument(): WorkflowExecutableDocumentV4 {
  const producer = actionStep({ id: "producer", outputIds: ["route"] });
  producer.dependsOn = [
    edge("gate", { kind: "branch_outcome_selected", stepId: "gate", outcomeId: "open" }),
  ];
  producer.outputPorts = [{ id: "route", schema: routeSchema, required: true }];
  return {
    documentSchemaVersion: 4,
    title: "Branch source reachability",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [{ id: "gate", schema: { type: "string", enum: ["open", "closed"] } }],
    outputs: [{ id: "result", schema: stringSchema, required: true }],
    steps: [
      {
        id: "gate",
        kind: "branch",
        title: "Gate",
        dependsOn: [],
        dependencyJoin: { kind: "all" },
        inputPorts: [],
        outputPorts: [],
        source: { kind: "workflow_input", inputId: "gate" },
        outcomes: [
          { id: "open", label: "Open", match: { kind: "equals", value: "open" } },
          { id: "closed", label: "Closed", match: { kind: "equals", value: "closed" } },
        ],
      },
      producer,
      {
        id: "route",
        kind: "branch",
        title: "Route",
        dependsOn: [],
        dependencyJoin: { kind: "all" },
        inputPorts: [],
        outputPorts: [],
        source: { kind: "step_output", stepId: "producer", outputId: "route" },
        outcomes: [
          { id: "docs", label: "Docs", match: { kind: "equals", value: "docs" } },
          { id: "code", label: "Code", match: { kind: "equals", value: "code" } },
        ],
      },
      actionStep({
        id: "docs",
        dependsOn: [
          edge("route", {
            kind: "branch_outcome_selected",
            stepId: "route",
            outcomeId: "docs",
          }),
        ],
        outputIds: ["result"],
      }),
      actionStep({
        id: "code",
        dependsOn: [
          edge("route", {
            kind: "branch_outcome_selected",
            stepId: "route",
            outcomeId: "code",
          }),
        ],
        outputIds: ["result"],
      }),
    ],
    dataBindings: [
      {
        id: "docs-result",
        source: { kind: "step_output", stepId: "docs", outputId: "result" },
        availability: { kind: "always" },
        target: { kind: "workflow_output", outputId: "result" },
      },
      {
        id: "code-result",
        source: { kind: "step_output", stepId: "code", outputId: "result" },
        availability: { kind: "always" },
        target: { kind: "workflow_output", outputId: "result" },
      },
    ],
    policies: { failureMode: "fail_fast" },
  };
}

describe("schema-v4 branch/join contract", () => {
  test("accepts explicit exhaustive branch routes, selected joins, and mutually exclusive bindings", () => {
    expect(validateWorkflowBranchJoinContract(selectedDocument())).toEqual([]);
  });

  test("requires finite enum exhaustiveness or one default branch outcome", () => {
    const document = selectedDocument();
    const branch = document.steps[0];
    if (branch?.kind !== "branch") throw new Error("fixture branch missing");
    branch.outcomes = [branch.outcomes[0]!];

    expect(validateWorkflowBranchJoinContract(document)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "branch_outcomes_required" }),
        expect.objectContaining({ code: "branch_not_exhaustive" }),
        expect.objectContaining({ code: "unknown_selected_outcome" }),
      ]),
    );
  });

  test("selects canonical equality outcomes and uses only an explicit default", () => {
    const document = selectedDocument();
    const branch = document.steps[0];
    if (branch?.kind !== "branch") throw new Error("fixture branch missing");
    expect(selectWorkflowBranchOutcome(branch, "code")).toEqual({
      state: "selected",
      outcomeId: "code",
    });
    expect(selectWorkflowBranchOutcome(branch, "other")).toEqual({
      state: "invalid",
      reason: "no_matching_outcome",
    });
    branch.outcomes = [
      ...branch.outcomes,
      { id: "other", label: "Other", match: { kind: "default" } },
    ];
    expect(selectWorkflowBranchOutcome(branch, "other")).toEqual({
      state: "selected",
      outcomeId: "other",
    });
  });

  test("rejects incomplete selected routes and implicit unguarded predecessor flow", () => {
    const document = selectedDocument();
    const join = document.steps.find((step) => step.id === "package");
    if (!join || join.dependencyJoin.kind !== "selected") throw new Error("fixture join missing");
    join.dependencyJoin.routes = [join.dependencyJoin.routes[0]!];
    const binding = document.dataBindings.find((item) => item.id === "docs-package");
    if (!binding || !("availability" in binding)) throw new Error("fixture binding missing");
    binding.availability = { kind: "always" };

    expect(validateWorkflowBranchJoinContract(document)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing_selected_route" }),
        expect.objectContaining({ code: "unrouted_selected_dependency" }),
        expect.objectContaining({ code: "selected_join_binding_must_select_predecessor" }),
      ]),
    );
  });

  test("includes binding and selector references in effective cycle detection", () => {
    const document = selectedDocument();
    document.dataBindings = [
      ...document.dataBindings,
      {
        id: "cycle",
        source: { kind: "step_output", stepId: "package", outputId: "package" },
        availability: { kind: "always" },
        target: { kind: "step_input", stepId: "docs-review", inputId: "payload" },
      },
    ];
    expect(validateWorkflowBranchJoinContract(document)).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "effective_graph_cycle" })]),
    );
  });

  test("does not evaluate a branch when its step-output producer is unreachable", () => {
    expect(validateWorkflowBranchJoinContract(branchSourceReachabilityDocument())).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "required_target_cardinality",
          message: expect.stringContaining("branch:gate=closed"),
        }),
      ]),
    );
  });

  test("does not resolve a SELECTED join from a counterfactual unreachable selector", () => {
    const document = selectedDocument();
    document.inputs = [
      ...document.inputs,
      { id: "gate", schema: { type: "string", enum: ["open", "closed"] } },
    ];
    const classify = document.steps.find((step) => step.id === "classify");
    if (!classify) throw new Error("fixture selector missing");
    classify.dependsOn = [
      edge("gate", { kind: "branch_outcome_selected", stepId: "gate", outcomeId: "open" }),
    ];
    for (const step of document.steps) {
      if (["docs-review", "unit", "security"].includes(step.id)) step.dependsOn = [];
    }
    document.steps = [
      {
        id: "gate",
        kind: "branch",
        title: "Gate",
        dependsOn: [],
        dependencyJoin: { kind: "all" },
        inputPorts: [],
        outputPorts: [],
        source: { kind: "workflow_input", inputId: "gate" },
        outcomes: [
          { id: "open", label: "Open", match: { kind: "equals", value: "open" } },
          { id: "closed", label: "Closed", match: { kind: "equals", value: "closed" } },
        ],
      },
      ...document.steps,
    ];

    expect(validateWorkflowBranchJoinContract(document)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "required_target_cardinality",
          message: expect.stringContaining("branch:gate=closed"),
        }),
      ]),
    );
  });

  test("validates every reachable path and caps combinatorial expansion", () => {
    const document = selectedDocument();
    document.dataBindings = document.dataBindings.filter(
      (binding) => binding.id !== "unit-package",
    );
    expect(validateWorkflowBranchJoinContract(document)).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "required_target_cardinality" })]),
    );
    expect(validateWorkflowBranchJoinContract(selectedDocument(), { pathLimit: 1 })).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "path_validation_limit_exceeded" })]),
    );
  });

  test("upgrades v3 explicitly without mutating its accepted bytes and records both digests", () => {
    const source = v3Document();
    const before = canonicalWorkflowJson(source);
    const upgraded = upgradeWorkflowDocumentV3ToV4({
      executable: source,
      upgradedBy: { kind: "human", id: "owner" },
      upgradedAt: "2026-09-09T03:00:00.000Z",
    });

    expect(canonicalWorkflowJson(source)).toBe(before);
    expect(upgraded.document.documentSchemaVersion).toBe(4);
    expect(upgraded.document.steps[0]?.dependencyJoin).toEqual({ kind: "all" });
    expect(upgraded.document.dataBindings[0]).toEqual(
      expect.objectContaining({ availability: { kind: "always" } }),
    );
    expect(upgraded.audit).toEqual(
      expect.objectContaining({
        fromVersion: 3,
        toVersion: 4,
        sourceDigest: workflowBranchJoinCanonicalDigest(source),
        targetDigest: workflowBranchJoinCanonicalDigest(upgraded.document),
      }),
    );
    expect(validateWorkflowBranchJoinContract(upgraded.document)).toEqual([]);
  });

  test("upgrades through the draft reducer with a trusted audit and forbids mixed executable edits", () => {
    const source = v3Document();
    const before = canonicalWorkflowJson(source);
    const context = {
      actor: { kind: "agent" as const, id: "author" },
      at: "2026-09-09T04:00:00.000Z",
    };
    const result = applyWorkflowDraftMutationBatch(
      { executable: source, layout: emptyWorkflowLayout() },
      [{ type: "upgrade_document_schema", targetVersion: 4 }],
      context,
    );

    expect(canonicalWorkflowJson(source)).toBe(before);
    expect(result.executable.documentSchemaVersion).toBe(4);
    expect(result.changes).toEqual([
      { type: "upgrade_document_schema", targetVersion: 4 },
      {
        type: "document_schema_upgrade_audit",
        audit: expect.objectContaining({
          sourceDigest: workflowBranchJoinCanonicalDigest(source),
          targetDigest: workflowBranchJoinCanonicalDigest(result.executable),
          upgradedBy: context.actor,
          upgradedAt: context.at,
        }),
      },
    ]);
    expect(() =>
      applyWorkflowDraftMutations(
        { executable: source, layout: emptyWorkflowLayout() },
        [
          { type: "upgrade_document_schema", targetVersion: 4 },
          { type: "replace_policies", policies: { failureMode: "continue_independent" } },
        ],
        context,
      ),
    ).toThrow("only executable mutation");
    expect(() =>
      applyWorkflowDraftMutations({ executable: source, layout: emptyWorkflowLayout() }, [
        { type: "upgrade_document_schema", targetVersion: 4 },
      ]),
    ).toThrow("trusted actor and timestamp");
  });

  test("edits branch steps and ALL, ANY, and SELECTED joins through typed v4 mutations", () => {
    const source = selectedDocument();
    const packageStep = source.steps.find((step) => step.id === "package");
    if (!packageStep || packageStep.dependencyJoin.kind !== "selected") {
      throw new Error("selected package fixture missing");
    }
    const selectedJoin = packageStep.dependencyJoin;
    const mutations = [
      {
        type: "replace_step_v4" as const,
        stepId: "classify",
        step: {
          ...source.steps[0]!,
          title: "Choose route",
        },
      },
      {
        type: "set_dependency_join_v4" as const,
        stepId: "package",
        join: { kind: "all" as const },
      },
      {
        type: "set_dependency_join_v4" as const,
        stepId: "package",
        join: { kind: "any" as const, onExhausted: "needs_attention" as const },
      },
      {
        type: "set_dependency_join_v4" as const,
        stepId: "package",
        join: selectedJoin,
      },
      {
        type: "add_step_v4" as const,
        step: actionStep({ id: "archive", inputIds: ["payload"] }),
      },
      {
        type: "connect_dependency_v4" as const,
        stepId: "archive",
        dependency: edge("classify", {
          kind: "branch_outcome_selected" as const,
          stepId: "classify",
          outcomeId: "code",
        }),
      },
      {
        type: "set_dependency_join_v4" as const,
        stepId: "archive",
        join: { kind: "any" as const, onExhausted: "skip" as const },
      },
      {
        type: "connect_binding_v4" as const,
        binding: {
          id: "payload-archive",
          source: { kind: "workflow_input" as const, inputId: "payload" },
          target: { kind: "step_input" as const, stepId: "archive", inputId: "payload" },
        },
      },
    ];
    for (const mutation of mutations) {
      expect(workflowDraftMutationSchema.safeParse(mutation).success).toBe(true);
    }
    const edited = applyWorkflowDraftMutations(
      { executable: source, layout: emptyWorkflowLayout() },
      mutations,
    );
    expect(edited.executable.documentSchemaVersion).toBe(4);
    if (edited.executable.documentSchemaVersion !== 4) return;
    expect(edited.executable.steps.find((step) => step.id === "classify")?.title).toBe(
      "Choose route",
    );
    expect(edited.executable.steps.find((step) => step.id === "package")?.dependencyJoin).toEqual(
      selectedJoin,
    );
    expect(edited.executable.steps.find((step) => step.id === "archive")?.dependencyJoin).toEqual({
      kind: "any",
      onExhausted: "skip",
    });
    expect(workflowAuthoredExecutableDocumentSchema.safeParse(edited.executable).success).toBe(
      true,
    );
    expect(
      workflowDraftMutationSchema.safeParse({
        type: "document_schema_upgrade_audit",
        audit: {},
      }).success,
    ).toBe(false);
  });

  test("requires manual conversion of legacy conditions and accepts authored v4 while activation stays denied", () => {
    const source = v3Document();
    source.steps[0]!.condition = { kind: "input_equals", inputId: "route", value: "docs" };
    expect(() =>
      upgradeWorkflowDocumentV3ToV4({
        executable: source,
        upgradedBy: { kind: "human", id: "owner" },
        upgradedAt: "2026-09-09T03:00:00.000Z",
      }),
    ).toThrow("must be converted to an explicit branch");

    const document = selectedDocument();
    expect(workflowExecutableDocumentSchema.safeParse(document).success).toBe(false);
    expect(
      createStandaloneWorkflowRequestSchema.safeParse({
        workflowId: "explicit-branch-join",
        executable: document,
      }).success,
    ).toBe(true);
    const parsed = workflowAuthoredExecutableDocumentSchema.safeParse(document);
    expect(parsed.success).toBe(true);
    if (!parsed.success || parsed.data.documentSchemaVersion !== 4) return;
    const selected = parsed.data.steps.find((step) => step.id === "package");
    expect(selected?.dependencyJoin.kind).toBe("selected");
    if (selected?.dependencyJoin.kind === "selected") {
      expect(selected.dependencyJoin.routes.map((route) => route.outcomeId)).toEqual([
        "docs",
        "code",
      ]);
    }
    expect(workflowV4PublicActivationDecision(document)).toEqual(
      expect.objectContaining({
        allowed: false,
        code: "workflow_schema_v4_runtime_unavailable",
      }),
    );
    expect(validateWorkflowDraft({ executable: document, layout: emptyWorkflowLayout() })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "workflow_schema_v4_runtime_unavailable" }),
      ]),
    );
  });

  test("retains common semantic validation for authored v4 drafts", () => {
    const empty: WorkflowExecutableDocumentV4 = {
      documentSchemaVersion: 4,
      title: "Empty contract",
      triggers: [{ id: "manual", kind: "manual" }],
      inputs: [],
      outputs: [],
      steps: [],
      dataBindings: [],
      policies: { failureMode: "fail_fast" },
    };
    expect(workflowAuthoredExecutableDocumentSchema.safeParse(empty).success).toBe(true);
    expect(validateWorkflowDraft({ executable: empty, layout: emptyWorkflowLayout() })).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "step_required" })]),
    );

    const source = selectedDocument();
    const invalidAgent: WorkflowExecutableDocumentV4 = {
      ...source,
      steps: source.steps.map((step) =>
        step.id === "docs-review"
          ? {
              ...step,
              kind: "agent" as const,
              objective: "Review documentation",
              execution: {
                profileId: "reviewer",
                profile: { id: "other-profile", version: 1 },
                context: { kind: "run_default" as const },
                capabilityReferences: [],
                skillReferences: [{ id: "unpinned-skill" }],
                mcpReferences: [],
                authority: { mode: "read_only" as const },
                limits: {},
                resultContract: { acceptance: "capture_only" as const },
              },
              capability: undefined,
            }
          : step,
      ),
    };
    const semanticIssues = validateWorkflowDraft({
      executable: invalidAgent,
      layout: emptyWorkflowLayout(),
    });
    expect(semanticIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "agent_profile_identity_mismatch" }),
        expect.objectContaining({ code: "asset_version_required" }),
      ]),
    );
  });

  test("rejects structurally plausible v4 documents with invalid routes and unknown versions", () => {
    const source = selectedDocument();
    const invalid: WorkflowExecutableDocumentV4 = {
      ...source,
      steps: source.steps.map((step) =>
        step.id === "package" && step.dependencyJoin.kind === "selected"
          ? {
              ...step,
              dependencyJoin: {
                ...step.dependencyJoin,
                routes: step.dependencyJoin.routes.map((route, index) =>
                  index === 1 ? { ...route, predecessorStepIds: ["missing"] } : route,
                ),
              },
            }
          : step,
      ),
    };
    const parsed = workflowAuthoredExecutableDocumentSchema.safeParse(invalid);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(
        parsed.error.issues.some((issue) =>
          issue.message.includes("selected_route_not_dependency"),
        ),
      ).toBe(true);
    }
    expect(
      workflowAuthoredExecutableDocumentSchema.safeParse({
        ...selectedDocument(),
        documentSchemaVersion: 5,
      }).success,
    ).toBe(false);
  });
});

describe("ANY join reference semantics", () => {
  test("chooses the earliest durable successful predecessor without waiting for authored priority", () => {
    expect(
      resolveWorkflowAnyJoin({
        predecessorStepIds: ["authored-first", "finished-second", "finished-third"],
        cancellationFenced: false,
        onExhausted: "fail",
        candidates: [
          { stepId: "authored-first", status: "pending", selectedBindingIds: [] },
          {
            stepId: "finished-second",
            status: "succeeded",
            durableOrder: 4,
            selectedBindingIds: ["binding-b"],
          },
          {
            stepId: "finished-third",
            status: "succeeded",
            durableOrder: 8,
            selectedBindingIds: ["binding-c"],
          },
        ],
      }),
    ).toEqual({
      state: "ready",
      winnerStepId: "finished-second",
      selectedBindingIds: ["binding-b"],
      durableOrder: 4,
    });
  });

  test("never treats unknown completion as eligible or fallback, and cancellation fences late wins", () => {
    expect(
      resolveWorkflowAnyJoin({
        predecessorStepIds: ["unknown", "failed"],
        cancellationFenced: false,
        onExhausted: "skip",
        candidates: [
          { stepId: "unknown", status: "unknown_completion", selectedBindingIds: [] },
          { stepId: "failed", status: "failed", selectedBindingIds: [] },
        ],
      }),
    ).toEqual({ state: "needs_attention", reason: "unknown_completion" });
    expect(
      resolveWorkflowAnyJoin({
        predecessorStepIds: ["late"],
        cancellationFenced: true,
        onExhausted: "fail",
        candidates: [
          {
            stepId: "late",
            status: "succeeded",
            durableOrder: 1,
            selectedBindingIds: ["late-binding"],
          },
        ],
      }),
    ).toEqual({ state: "cancelled" });
  });

  test("uses the explicit exhaustion policy only after all candidates are known terminal", () => {
    expect(
      resolveWorkflowAnyJoin({
        predecessorStepIds: ["failed", "skipped", "cancelled"],
        cancellationFenced: false,
        onExhausted: "needs_attention",
        candidates: [
          { stepId: "failed", status: "failed", selectedBindingIds: [] },
          { stepId: "skipped", status: "skipped", selectedBindingIds: [] },
          { stepId: "cancelled", status: "cancelled", selectedBindingIds: [] },
        ],
      }),
    ).toEqual({ state: "exhausted", outcome: "needs_attention" });
  });

  test("rejects missing or duplicate durable success order", () => {
    expect(
      resolveWorkflowAnyJoin({
        predecessorStepIds: ["a", "b"],
        cancellationFenced: false,
        onExhausted: "fail",
        candidates: [
          { stepId: "a", status: "succeeded", selectedBindingIds: [] },
          { stepId: "b", status: "failed", selectedBindingIds: [] },
        ],
      }),
    ).toEqual({ state: "invalid", reason: "invalid_durable_order" });
    expect(
      resolveWorkflowAnyJoin({
        predecessorStepIds: ["a", "b"],
        cancellationFenced: false,
        onExhausted: "fail",
        candidates: [
          { stepId: "a", status: "succeeded", durableOrder: 3, selectedBindingIds: [] },
          { stepId: "b", status: "succeeded", durableOrder: 3, selectedBindingIds: [] },
        ],
      }),
    ).toEqual({ state: "invalid", reason: "invalid_durable_order" });
  });

  test("requires the complete declared predecessor universe before resolving or exhausting", () => {
    expect(
      resolveWorkflowAnyJoin({
        predecessorStepIds: ["a", "b"],
        cancellationFenced: false,
        onExhausted: "skip",
        candidates: [{ stepId: "a", status: "failed", selectedBindingIds: [] }],
      }),
    ).toEqual({ state: "invalid", reason: "candidate_membership_mismatch" });
    expect(
      resolveWorkflowAnyJoin({
        predecessorStepIds: ["a"],
        cancellationFenced: false,
        onExhausted: "skip",
        candidates: [],
      }),
    ).toEqual({ state: "invalid", reason: "candidate_membership_mismatch" });
  });
});

describe("SELECTED join reference semantics", () => {
  const routes = [
    { outcomeId: "docs", predecessorStepIds: ["docs"] },
    { outcomeId: "code", predecessorStepIds: ["unit", "security"] },
  ];

  test("uses only the selected predecessor set and its binding set", () => {
    expect(
      resolveWorkflowSelectedJoin({
        selectedOutcomeId: "code",
        routes,
        cancellationFenced: false,
        onSelectedNonSuccess: "fail",
        candidates: [
          { stepId: "docs", status: "failed", selectedBindingIds: ["docs-binding"] },
          { stepId: "unit", status: "succeeded", selectedBindingIds: ["unit-binding"] },
          { stepId: "security", status: "succeeded", selectedBindingIds: ["security-binding"] },
        ],
      }),
    ).toEqual({
      state: "ready",
      selectedPredecessorStepIds: ["unit", "security"],
      selectedBindingIds: ["unit-binding", "security-binding"],
    });
  });

  test("pauses unknown selected completion and applies explicit non-success policy", () => {
    expect(
      resolveWorkflowSelectedJoin({
        selectedOutcomeId: "docs",
        routes,
        cancellationFenced: false,
        onSelectedNonSuccess: "skip",
        candidates: [{ stepId: "docs", status: "unknown_completion", selectedBindingIds: [] }],
      }),
    ).toEqual({ state: "needs_attention", reason: "unknown_completion" });
    expect(
      resolveWorkflowSelectedJoin({
        selectedOutcomeId: "docs",
        routes,
        cancellationFenced: false,
        onSelectedNonSuccess: "skip",
        candidates: [{ stepId: "docs", status: "failed", selectedBindingIds: [] }],
      }),
    ).toEqual({ state: "exhausted", outcome: "skip" });
  });

  test("rejects unknown outcomes and fences late selected completion", () => {
    expect(
      resolveWorkflowSelectedJoin({
        selectedOutcomeId: "unknown",
        routes,
        cancellationFenced: false,
        onSelectedNonSuccess: "fail",
        candidates: [],
      }),
    ).toEqual({ state: "invalid", reason: "unknown_outcome" });
    expect(
      resolveWorkflowSelectedJoin({
        selectedOutcomeId: "docs",
        routes,
        cancellationFenced: true,
        onSelectedNonSuccess: "fail",
        candidates: [{ stepId: "docs", status: "succeeded", selectedBindingIds: ["late-binding"] }],
      }),
    ).toEqual({ state: "cancelled" });
  });

  test("rejects duplicate candidates, routes, and selected predecessors", () => {
    expect(
      resolveWorkflowSelectedJoin({
        selectedOutcomeId: "docs",
        routes,
        cancellationFenced: false,
        onSelectedNonSuccess: "fail",
        candidates: [
          { stepId: "docs", status: "failed", selectedBindingIds: [] },
          { stepId: "docs", status: "succeeded", selectedBindingIds: ["hidden"] },
        ],
      }),
    ).toEqual({ state: "invalid", reason: "duplicate_candidate" });
    expect(
      resolveWorkflowSelectedJoin({
        selectedOutcomeId: "docs",
        routes: [...routes, { outcomeId: "docs", predecessorStepIds: ["docs"] }],
        cancellationFenced: false,
        onSelectedNonSuccess: "fail",
        candidates: [],
      }),
    ).toEqual({ state: "invalid", reason: "duplicate_route" });
    expect(
      resolveWorkflowSelectedJoin({
        selectedOutcomeId: "docs",
        routes: [{ outcomeId: "docs", predecessorStepIds: ["docs", "docs"] }],
        cancellationFenced: false,
        onSelectedNonSuccess: "fail",
        candidates: [],
      }),
    ).toEqual({ state: "invalid", reason: "duplicate_route_predecessor" });
  });
});

describe("persisted join selection contract", () => {
  test("round-trips one auditable ANY winner or one selected outcome route across restart", () => {
    const anyRecord: WorkflowJoinSelectionRecord = {
      joinStepId: "package",
      joinKind: "any",
      winnerStepId: "unit",
      durableOrder: 7,
      selectedBindingIds: ["unit-package"],
      selectionFence: "fence-any",
      selectedAt: "2026-09-09T03:00:00.000Z",
    };
    const selectedRecord: WorkflowJoinSelectionRecord = {
      joinStepId: "package",
      joinKind: "selected",
      selectedOutcomeId: "code",
      selectedPredecessorStepIds: ["unit", "security"],
      selectedBindingIds: ["unit-package"],
      selectionFence: "fence-selected",
      selectedAt: "2026-09-09T03:00:00.000Z",
    };
    const restoredAny = JSON.parse(canonicalWorkflowJson(anyRecord)) as WorkflowJoinSelectionRecord;
    const restoredSelected = JSON.parse(
      canonicalWorkflowJson(selectedRecord),
    ) as WorkflowJoinSelectionRecord;
    expect(restoredAny).toEqual(expect.objectContaining({ winnerStepId: "unit", durableOrder: 7 }));
    expect(restoredSelected).toEqual(
      expect.objectContaining({
        selectedOutcomeId: "code",
        selectedPredecessorStepIds: ["unit", "security"],
      }),
    );
  });

  test("exposes only a narrow schema marker predicate for unknown values", () => {
    const value: unknown = { documentSchemaVersion: 4 };
    expect(isWorkflowSchemaV4Marker(value)).toBe(true);
    if (isWorkflowSchemaV4Marker(value)) {
      expect(value.documentSchemaVersion).toBe(4);
    }
    expect(isWorkflowSchemaV4Marker({ documentSchemaVersion: 3 })).toBe(false);
  });
});
