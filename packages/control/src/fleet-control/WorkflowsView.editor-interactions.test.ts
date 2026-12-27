import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  WorkflowAuthoringStep,
  WorkflowDataBinding,
  WorkflowDraft,
  WorkflowExecutionProfile,
} from "@agent-canvas/shared";
import { workflowDependencyEdgeId } from "@agent-canvas/shared";
import {
  graphFromDraft,
  typedBindingReconnectMutations,
  updateWorkflowBindingConnectorSelection,
  workflowBindingConnectorActionState,
  workflowBindingConnectorSelectionForKey,
  type WorkflowBindingConnectorSelection,
} from "./WorkflowsView";
import { WorkflowStepInspector } from "./WorkflowStepInspector";

const binding: WorkflowDataBinding = {
  id: "summary-to-review",
  source: { kind: "step_output", stepId: "summarize", outputId: "summary" },
  target: { kind: "step_input", stepId: "review", inputId: "draft" },
};

const draft = {
  layout: {
    steps: [
      { stepId: "summarize", x: 10, y: 20 },
      { stepId: "review", x: 30, y: 40 },
    ],
    groups: [],
  },
  executable: {
    steps: [
      { id: "summarize", title: "Summarize", kind: "agent", dependsOn: [] },
      { id: "review", title: "Review", kind: "decision", dependsOn: ["summarize"] },
    ],
    dataBindings: [binding],
  },
} as unknown as WorkflowDraft;

const executionProfile: WorkflowExecutionProfile = {
  id: "journey-astra-readonly",
  version: 1,
  title: "Journey Astra readonly",
  providerInstanceId: "codex-app-server",
  providerTransport: "codex-app-server",
  providerConfigDigest: "provider-digest",
  runtimeAdapter: "codex-cli",
  runtimeMode: "approval-required",
  model: "gpt-6-astra",
  digest: "profile-digest",
  createdBy: { kind: "human", id: "operator" },
  createdAt: "2026-09-09T00:00:00.000Z",
};

const agentStep: Extract<WorkflowAuthoringStep, { kind: "agent" }> = {
  id: "draft-message",
  kind: "agent",
  title: "Draft message",
  objective: "Draft a concise message.",
  dependsOn: [],
  dependencyJoin: "all",
  inputPorts: [],
  outputPorts: [],
  execution: {
    profileId: executionProfile.id,
    profile: { id: executionProfile.id, version: executionProfile.version },
    context: { kind: "run_default" },
    capabilityReferences: [],
    skillReferences: [],
    mcpReferences: [],
    authority: { mode: "read_only" },
    limits: {},
    resultContract: { acceptance: "accept_valid_report" },
  },
};

describe("workflow editor interaction model", () => {
  test("projects typed bindings separately from their dependency", () => {
    const graph = graphFromDraft(draft);

    expect(graph.nodes.map((node) => node.id)).toEqual(["summarize", "review"]);
    expect(graph.edges).toEqual([
      {
        id: "binding:summary-to-review",
        sourceId: "summarize",
        targetId: "review",
        label: "summary → draft",
        kind: "binding",
      },
    ]);
  });

  test("projects colon-bearing dependency pairs to distinct stable graph IDs", () => {
    const colonDraft = {
      ...draft,
      executable: {
        ...draft.executable,
        dataBindings: [],
        steps: [
          { id: "a:b", title: "Source with colon", kind: "decision", dependsOn: [] },
          { id: "a", title: "Plain source", kind: "decision", dependsOn: [] },
          { id: "c", title: "Plain target", kind: "decision", dependsOn: ["a:b"] },
          { id: "b:c", title: "Target with colon", kind: "decision", dependsOn: ["a"] },
        ],
      },
    } as unknown as WorkflowDraft;

    expect(graphFromDraft(colonDraft).edges.map((edge) => edge.id)).toEqual([
      workflowDependencyEdgeId("a:b", "c"),
      workflowDependencyEdgeId("a", "b:c"),
    ]);
  });

  test("reconnects typed data atomically without changing its stable binding id", () => {
    const mutations = typedBindingReconnectMutations(binding, {
      id: "discarded-client-id",
      source: { kind: "step_output", stepId: "summarize", outputId: "structuredSummary" },
      target: { kind: "step_input", stepId: "publish", inputId: "body" },
    });

    expect(mutations).toEqual([
      { type: "disconnect_binding", bindingId: "summary-to-review" },
      {
        type: "connect_binding",
        binding: {
          id: "summary-to-review",
          source: { kind: "step_output", stepId: "summarize", outputId: "structuredSummary" },
          target: { kind: "step_input", stepId: "publish", inputId: "body" },
        },
      },
    ]);
  });

  test("reconnects a workflow-input source without changing its kind or stable binding id", () => {
    const workflowInputBinding: WorkflowDataBinding = {
      id: "parent-topic-to-review",
      source: { kind: "workflow_input", inputId: "topic" },
      target: { kind: "step_input", stepId: "review", inputId: "draft" },
    };
    const mutations = typedBindingReconnectMutations(workflowInputBinding, {
      id: "discarded-client-id",
      source: { kind: "workflow_input", inputId: "revisedTopic" },
      target: { kind: "step_input", stepId: "publish", inputId: "body" },
    });

    expect(mutations).toEqual([
      { type: "disconnect_binding", bindingId: "parent-topic-to-review" },
      {
        type: "connect_binding",
        binding: {
          id: "parent-topic-to-review",
          source: { kind: "workflow_input", inputId: "revisedTopic" },
          target: { kind: "step_input", stepId: "publish", inputId: "body" },
        },
      },
    ]);
  });

  test("does not unmask node A connector siblings when the first node B edit is a workflow input", () => {
    const nodeASelection: WorkflowBindingConnectorSelection = {
      selectionKey: "node:node-a",
      workflowInputId: "shared-parent-input",
      workflowInputPortId: "shared-step-input",
      outputId: "shared-output",
      targetId: "shared-target",
      inputId: "shared-step-input",
    };

    expect(workflowBindingConnectorSelectionForKey(nodeASelection, "node:node-b")).toEqual({
      selectionKey: "node:node-b",
      workflowInputId: "",
      workflowInputPortId: "",
      outputId: "",
      targetId: "",
      inputId: "",
    });

    const afterFirstNodeBEdit = updateWorkflowBindingConnectorSelection(
      nodeASelection,
      "node:node-b",
      {
        workflowInputId: "node-b-parent-input",
        workflowInputPortId: "",
      },
    );

    expect(afterFirstNodeBEdit).toEqual({
      selectionKey: "node:node-b",
      workflowInputId: "node-b-parent-input",
      workflowInputPortId: "",
      outputId: "",
      targetId: "",
      inputId: "",
    });
    expect(workflowBindingConnectorActionState(afterFirstNodeBEdit)).toEqual({
      canConnectTypedData: false,
      canConnectWorkflowInput: false,
    });
  });

  test("does not unmask node A connector siblings when the first node B edit is an output", () => {
    const nodeASelection: WorkflowBindingConnectorSelection = {
      selectionKey: "node:node-a",
      workflowInputId: "shared-parent-input",
      workflowInputPortId: "shared-step-input",
      outputId: "shared-output",
      targetId: "shared-target",
      inputId: "shared-step-input",
    };

    const afterFirstNodeBEdit = updateWorkflowBindingConnectorSelection(
      nodeASelection,
      "node:node-b",
      {
        outputId: "node-b-output",
        inputId: "",
      },
    );

    expect(afterFirstNodeBEdit).toEqual({
      selectionKey: "node:node-b",
      workflowInputId: "",
      workflowInputPortId: "",
      outputId: "node-b-output",
      targetId: "",
      inputId: "",
    });
    expect(workflowBindingConnectorActionState(afterFirstNodeBEdit)).toEqual({
      canConnectTypedData: false,
      canConnectWorkflowInput: false,
    });
  });

  test("displays immutable execution profiles instead of provider instances", () => {
    const markup = renderToStaticMarkup(
      createElement(WorkflowStepInspector, {
        step: agentStep,
        executionProfiles: [executionProfile],
        onReplaceStep: () => undefined,
      }),
    );

    expect(markup).toContain("Journey Astra readonly");
    expect(markup).toContain("journey-astra-readonly@1");
  });
});
