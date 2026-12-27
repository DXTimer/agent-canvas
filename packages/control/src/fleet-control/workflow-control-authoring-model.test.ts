import { describe, expect, test } from "bun:test";
import {
  applyWorkflowDraftMutations,
  DEFAULT_WORKFLOW_CONTROL_LIMITS,
  emptyWorkflowLayout,
  type WorkflowAuthoringStep,
  type WorkflowExecutableDocument,
  type WorkflowExternalEventCatalogContract,
  type WorkflowExternalEventCatalogOption,
  type WorkflowVersion,
} from "@agent-canvas/shared";
import { workflowDraftMutationSchema } from "@agent-canvas/shared/schemas/workflow-authoring";
import {
  createInvokeControlStep,
  createExternalWaitControlStep,
  createRepeatControlStep,
  createWorkflowTypedDataBinding,
  createWorkflowControlTargetReadFence,
  currentWorkflowControlSelectionMap,
  currentWorkflowControlSelectionValue,
  currentWorkflowControlTargetUniverse,
  repeatStopOutputs,
  savedExternalEventCatalogOption,
  savedExternalEventCatalogStatus,
  workflowControlAuthoringStatus,
  workflowBindingCompatibleInputs,
  workflowControlStepAuthoringMutations,
  workflowControlsUpgradeMutation,
} from "./workflow-control-authoring-model";
import { workflowControlStepCandidateIssues } from "./workflow-control-step-presentation";

const eventContract: WorkflowExternalEventCatalogContract = {
  eventContract: {
    capabilityId: "github.pull_request.lifecycle",
    version: 2,
    fields: [
      { id: "pullRequestId", schema: { type: "string" } },
      { id: "repositoryId", schema: { type: "string" } },
      { id: "observedHeadSha", schema: { type: "string" } },
    ],
    subjectKeyField: "pullRequestId",
    repositorySubject: { repositoryIdField: "repositoryId" },
  },
  correlationOptions: [{ kind: "fact" }, { kind: "subject", eventFieldId: "pullRequestId" }],
  availability: { state: "available" },
};

const externalOption: WorkflowExternalEventCatalogOption = {
  eventContract: { capabilityId: "github.pull_request.lifecycle", version: 2 },
  integration: {
    integrationId: "github-main",
    definitionId: "github",
    definitionVersion: 1,
    bindingDigest: "fnv1a64:binding",
    label: "GitHub main",
  },
  host: { hostId: "host-1", label: "Local", availability: { state: "available" } },
  correlationOptions: eventContract.correlationOptions,
  applicabilityOptions: [
    {
      kind: "context_revision",
      eventContextFieldId: "repositoryId",
      eventRevisionFieldId: "observedHeadSha",
      eventContextId: "repo-1",
      localContextId: "context-1",
      localContextLabel: "agent-canvas",
      revisionNamespace: "git_commit_sha",
      availability: { state: "available" },
    },
  ],
  availability: { state: "available" },
};

const target: WorkflowVersion = {
  workflowId: "child-workflow",
  version: 3,
  digest: "fnv1a64:child-v3",
  sourceDraftRevision: 5,
  executableSnapshot: "{}",
  activatedBy: { kind: "human", id: "owner" },
  activatedAt: "2026-09-09T00:00:00.000Z",
  executable: {
    documentSchemaVersion: 2,
    title: "Review a change",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [{ id: "change", schema: { type: "string" }, required: true }],
    outputs: [
      { id: "status", schema: { type: "string" }, required: true },
      { id: "report", schema: { type: "string" }, required: true },
    ],
    steps: [],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  },
};

const parentExecutable: WorkflowExecutableDocument = {
  documentSchemaVersion: 3,
  title: "Parent workflow",
  triggers: [{ id: "manual", kind: "manual" }],
  inputs: [
    { id: "change", schema: { type: "string" }, required: true },
    { id: "subject", schema: { type: "string" }, required: true },
    { id: "contextId", schema: { type: "string" }, required: true },
    { id: "eventContextId", schema: { type: "string" }, required: true },
    { id: "expectedRevision", schema: { type: "string" }, required: true },
  ],
  outputs: [],
  steps: [],
  dataBindings: [],
  policies: { failureMode: "fail_fast" },
};

function expectImmediatelyEditable(
  step: Extract<WorkflowAuthoringStep, { kind: "invoke" | "repeat" | "external_wait" }>,
  bindingIds: readonly string[],
) {
  const mutations = workflowControlStepAuthoringMutations({
    executable: parentExecutable,
    step,
    bindingIds,
  });
  const candidate = applyWorkflowDraftMutations(
    { executable: parentExecutable, layout: emptyWorkflowLayout() },
    [...mutations, { type: "move_step", stepId: step.id, x: 80, y: 80 }],
  );
  expect(workflowControlStepCandidateIssues(candidate, step)).toEqual([]);
  return mutations;
}

describe("workflow control authoring model", () => {
  test("creates an invoke step from an immutable child version with exact port mappings", () => {
    const step = createInvokeControlStep({ id: "invoke-child", target });

    expect(step.target).toEqual({
      workflowId: "child-workflow",
      version: 3,
      digest: "fnv1a64:child-v3",
    });
    expect(step.inputPorts.map((port) => port.id)).toEqual(["change"]);
    expect(step.outputPorts.map((port) => port.id)).toEqual(["status", "report"]);
    expect(step.inputBindings).toEqual([{ stepInputId: "change", workflowInputId: "change" }]);
    expect(step.outputBindings).toEqual([
      { workflowOutputId: "status", stepOutputId: "status" },
      { workflowOutputId: "report", stepOutputId: "report" },
    ]);
    expect(workflowDraftMutationSchema.safeParse({ type: "add_step", step }).success).toBe(true);
  });

  test("auto-binds every required invoke input from the exact parent input", () => {
    const step = createInvokeControlStep({ id: "invoke-child", target });
    const mutations = expectImmediatelyEditable(step, ["bind-change"]);

    expect(mutations).toEqual([
      { type: "add_step", step },
      {
        type: "connect_binding",
        binding: {
          id: "bind-change",
          source: { kind: "workflow_input", inputId: "change" },
          target: { kind: "step_input", stepId: "invoke-child", inputId: "change" },
        },
      },
    ]);
  });

  test("accepts an explicit schema-compatible parent input when its id differs", () => {
    const step = createInvokeControlStep({ id: "invoke-child", target });
    const executable = {
      ...parentExecutable,
      inputs: [{ id: "payload", schema: { type: "string" }, required: true }],
    };
    const mutations = workflowControlStepAuthoringMutations({
      executable,
      step,
      bindingIds: ["bind-payload"],
      inputSources: [{ stepInputId: "change", workflowInputId: "payload" }],
    });
    const candidate = applyWorkflowDraftMutations({ executable, layout: emptyWorkflowLayout() }, [
      ...mutations,
      { type: "move_step", stepId: step.id, x: 80, y: 80 },
    ]);

    expect(mutations[1]).toEqual({
      type: "connect_binding",
      binding: {
        id: "bind-payload",
        source: { kind: "workflow_input", inputId: "payload" },
        target: { kind: "step_input", stepId: "invoke-child", inputId: "change" },
      },
    });
    expect(workflowControlStepCandidateIssues(candidate, step)).toEqual([]);
  });

  test("requires an actual child output and bounded repeat configuration", () => {
    const step = createRepeatControlStep({
      id: "repeat-child",
      target,
      untilOutputId: "status",
      untilValue: "done",
      maxIterations: 4,
      timeoutMs: 120_000,
      onExhausted: "needs_attention",
      onTimeout: "fail",
    });

    expect(step.until).toEqual({ kind: "child_output_equals", outputId: "status", value: "done" });
    expect(step.inputBindings).toEqual([
      {
        workflowInputId: "change",
        initial: { kind: "step_input", inputId: "change" },
        subsequent: { kind: "step_input", inputId: "change" },
      },
    ]);
    expect(workflowDraftMutationSchema.safeParse({ type: "add_step", step }).success).toBe(true);
    expect(() =>
      createRepeatControlStep({
        id: "bad-output",
        target,
        untilOutputId: "missing",
        untilValue: "done",
        maxIterations: 1,
        timeoutMs: 1,
        onExhausted: "fail",
        onTimeout: "fail",
      }),
    ).toThrow("Choose a result");
    expect(() =>
      createRepeatControlStep({
        id: "bad-bound",
        target,
        untilOutputId: "status",
        untilValue: "done",
        maxIterations: DEFAULT_WORKFLOW_CONTROL_LIMITS.maxRepeatIterations + 1,
        timeoutMs: 1,
        onExhausted: "fail",
        onTimeout: "fail",
      }),
    ).toThrow("cannot exceed");
    expect(() =>
      createRepeatControlStep({
        id: "bad-value",
        target,
        untilOutputId: "status",
        untilValue: 7,
        maxIterations: 1,
        timeoutMs: 1,
        onExhausted: "fail",
        onTimeout: "fail",
      }),
    ).toThrow("does not match status");
    expect(() =>
      createRepeatControlStep({
        id: "nonfinite-value",
        target,
        untilOutputId: "status",
        untilValue: Number.POSITIVE_INFINITY,
        maxIterations: 1,
        timeoutMs: 1,
        onExhausted: "fail",
        onTimeout: "fail",
      }),
    ).toThrow("finite JSON scalar");
  });

  test("auto-binds every required repeat input and leaves the new step immediately editable", () => {
    const step = createRepeatControlStep({
      id: "repeat-child",
      target,
      untilOutputId: "status",
      untilValue: "done",
      maxIterations: 2,
      timeoutMs: 60_000,
      onExhausted: "needs_attention",
      onTimeout: "fail",
    });

    expectImmediatelyEditable(step, ["bind-repeat-change"]);
  });

  test("filters repeat stops to required explicitly scalar child outputs", () => {
    const candidate: WorkflowVersion = {
      ...target,
      executable: {
        ...target.executable,
        outputs: [
          ...target.executable.outputs,
          { id: "optional", schema: { type: "string" }, required: false },
          { id: "object", schema: { type: "object" }, required: true },
        ],
      },
    };
    expect(repeatStopOutputs(candidate).map((port) => port.id)).toEqual(["status", "report"]);
  });

  test("invalidates a stale target response when parent or candidate identity changes", () => {
    const fence = createWorkflowControlTargetReadFence();
    const initial = fence.begin("parent-a:candidates-1");
    const current = fence.begin("parent-b:candidates-2");
    expect(fence.isCurrent(initial)).toBe(false);
    expect(fence.isCurrent(current)).toBe(true);
  });

  test("hides an old selected universe in the first render of a new parent", () => {
    const loadedForA = { key: "parent-a:candidates-a-b", versions: [target] };
    expect(
      currentWorkflowControlTargetUniverse("parent-a:candidates-a-b", loadedForA)?.versions,
    ).toEqual([target]);
    // The panel calls this derivation during render, before useEffect begins
    // the B request, so B cannot act on the retained A universe.
    expect(
      currentWorkflowControlTargetUniverse("parent-b:candidates-a-b", loadedForA),
    ).toBeUndefined();
  });

  test("hides globally valid picker values on a workflow or selected-step transition", () => {
    const selectedForA = JSON.stringify(["workflow-a", "wait-a"]);
    const selectedForB = JSON.stringify(["workflow-b", "wait-b"]);
    expect(currentWorkflowControlSelectionValue(selectedForA, selectedForA, "github-main")).toBe(
      "github-main",
    );
    expect(currentWorkflowControlSelectionValue(selectedForB, selectedForA, "github-main")).toBe(
      "",
    );
  });

  test("gates every actionable connector and input-source field on the transition render", () => {
    const selectedForA = JSON.stringify(["workflow-a", "step-a"]);
    const selectedForB = JSON.stringify(["workflow-a", "step-b"]);
    const staleConnectorFields = ["summary", "step-b", "message", "topic", "topic"];

    expect(
      staleConnectorFields.map((value) =>
        currentWorkflowControlSelectionValue(selectedForB, selectedForA, value),
      ),
    ).toEqual(["", "", "", "", ""]);
    expect(
      currentWorkflowControlSelectionMap(selectedForB, selectedForA, {
        topic: "parentTopic",
        audience: "parentAudience",
      }),
    ).toEqual({});
  });

  test("uses operator-facing availability language and exact audited upgrade payload", () => {
    expect(workflowControlAuthoringStatus(2)).toContain("Enable workflow controls");
    expect(workflowControlAuthoringStatus(3)).toContain("immutable workflow version");
    expect(workflowControlsUpgradeMutation).toEqual({
      type: "upgrade_document_schema",
      targetVersion: 3,
    });
  });

  test("creates a schema-valid external wait only from catalog-advertised choices", () => {
    const applicability = externalOption.applicabilityOptions[0]!;
    const step = createExternalWaitControlStep({
      id: "wait-pr",
      option: externalOption,
      contracts: [eventContract],
      correlation: { kind: "subject", eventFieldId: "pullRequestId" },
      applicability,
      timeoutMs: 60_000,
      onTimeout: "needs_attention",
    });

    expect(step.eventContract).toEqual(externalOption.eventContract);
    expect(step.integrationId).toBe("github-main");
    expect(step.correlation).toEqual({ kind: "subject", subjectInputId: "subject" });
    expect(step.applicability).toEqual({
      kind: "context_revision",
      contextIdInputId: "contextId",
      eventContextInputId: "eventContextId",
      eventContextFieldId: "repositoryId",
      expectedRevisionInputId: "expectedRevision",
      eventRevisionFieldId: "observedHeadSha",
      revisionNamespace: "git_commit_sha",
    });
    expect(step.inputPorts.map((port) => port.id)).toEqual([
      "subject",
      "contextId",
      "eventContextId",
      "expectedRevision",
    ]);
    expect(step.outputBindings).toEqual([
      { fieldId: "pullRequestId", stepOutputId: "pullRequestId" },
      { fieldId: "repositoryId", stepOutputId: "repositoryId" },
      { fieldId: "observedHeadSha", stepOutputId: "observedHeadSha" },
    ]);
    expect(workflowDraftMutationSchema.safeParse({ type: "add_step", step }).success).toBe(true);
  });

  test("auto-binds every required external-wait input and leaves it immediately editable", () => {
    const step = createExternalWaitControlStep({
      id: "wait-pr",
      option: externalOption,
      contracts: [eventContract],
      correlation: { kind: "subject", eventFieldId: "pullRequestId" },
      applicability: externalOption.applicabilityOptions[0]!,
      timeoutMs: 60_000,
      onTimeout: "fail",
    });

    const mutations = expectImmediatelyEditable(step, [
      "bind-subject",
      "bind-context",
      "bind-event-context",
      "bind-revision",
    ]);
    expect(mutations.slice(1).map((mutation) => mutation.type)).toEqual([
      "connect_binding",
      "connect_binding",
      "connect_binding",
      "connect_binding",
    ]);
  });

  test("refuses id or schema mismatches before returning any partial mutation", () => {
    const step = createInvokeControlStep({ id: "invoke-child", target });
    const before = structuredClone(parentExecutable);

    expect(() =>
      workflowControlStepAuthoringMutations({
        executable: { ...parentExecutable, inputs: [] },
        step,
        bindingIds: ["bind-change"],
      }),
    ).toThrow("schema-compatible");
    expect(() =>
      workflowControlStepAuthoringMutations({
        executable: {
          ...parentExecutable,
          inputs: [{ id: "change", schema: { type: "number" }, required: true }],
        },
        step,
        bindingIds: ["bind-change"],
      }),
    ).toThrow("exactly match");
    expect(parentExecutable).toEqual(before);
  });

  test("builds only schema-compatible workflow-input connections", () => {
    const step: WorkflowAuthoringStep = {
      id: "consume",
      kind: "decision",
      title: "Consume input",
      question: "Continue?",
      dependsOn: [],
      dependencyJoin: "all",
      inputSchema: { type: "object" },
      inputPorts: [
        { id: "message", schema: { type: "string" }, required: true },
        { id: "count", schema: { type: "number" }, required: true },
      ],
      outputPorts: [],
      outcomes: [
        { id: "approve", label: "Approve", response: "approve", runOutcome: "continue" },
        { id: "deny", label: "Deny", response: "deny", runOutcome: "fail" },
        { id: "cancel", label: "Cancel", response: "cancel", runOutcome: "cancel" },
      ],
    };
    const executable = {
      ...parentExecutable,
      inputs: [{ id: "message", schema: { type: "string" }, required: true }],
      steps: [step],
    };
    const source = { kind: "workflow_input" as const, inputId: "message" };

    expect(
      workflowBindingCompatibleInputs(executable, source, step.id).map((port) => port.id),
    ).toEqual(["message"]);
    expect(
      createWorkflowTypedDataBinding({
        executable,
        id: "bind-message",
        source,
        targetStepId: step.id,
        targetInputId: "message",
      }),
    ).toEqual({
      id: "bind-message",
      source,
      target: { kind: "step_input", stepId: "consume", inputId: "message" },
    });
    expect(() =>
      createWorkflowTypedDataBinding({
        executable,
        id: "bind-count",
        source,
        targetStepId: step.id,
        targetInputId: "count",
      }),
    ).toThrow("exact same data schema");
  });

  test("rejects unavailable or invented external-wait choices", () => {
    const applicability = externalOption.applicabilityOptions[0]!;
    expect(() =>
      createExternalWaitControlStep({
        id: "wait-unavailable",
        option: {
          ...externalOption,
          availability: { state: "unavailable", reason: "host_unavailable", detail: "Offline" },
        },
        contracts: [eventContract],
        correlation: { kind: "fact" },
        applicability,
        timeoutMs: 1,
        onTimeout: "fail",
      }),
    ).toThrow("available external event connection");
    expect(() =>
      createExternalWaitControlStep({
        id: "wait-invented",
        option: externalOption,
        contracts: [eventContract],
        correlation: { kind: "subject", eventFieldId: "not-advertised" },
        applicability,
        timeoutMs: 1,
        onTimeout: "fail",
      }),
    ).toThrow("advertised by the selected connection");
  });

  test("keeps a saved unavailable external identity visible without rebinding it", () => {
    const unavailable = {
      ...externalOption,
      availability: {
        state: "unavailable" as const,
        reason: "host_unavailable" as const,
        detail: "Local is offline.",
      },
    };
    expect(
      savedExternalEventCatalogOption(
        { contracts: [eventContract], options: [], unavailableOptions: [unavailable] },
        {
          eventContract: externalOption.eventContract,
          integrationId: externalOption.integration.integrationId,
        },
      ),
    ).toEqual(unavailable);
    expect(
      savedExternalEventCatalogOption(
        { contracts: [eventContract], options: [], unavailableOptions: [unavailable] },
        {
          eventContract: externalOption.eventContract,
          integrationId: "different-integration",
        },
      ),
    ).toBeUndefined();
    expect(savedExternalEventCatalogStatus(unavailable)).toBe("unavailable");
    expect(savedExternalEventCatalogStatus(undefined)).toBe("not_advertised");
  });
});
