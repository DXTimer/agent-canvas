import { describe, expect, test } from "bun:test";
import {
  applyWorkflowDraftMutations,
  canonicalWorkflowJson,
  validateWorkflowDraft,
} from "@agent-canvas/shared";
import type { WorkflowExecutableDocument } from "@agent-canvas/shared";
import { BROWSER_CAPTURE_CAPABILITY } from "../../../daemon/src/workflow/browser-action-contracts";
import {
  browserCaptureAuthoringMutations,
  browserCaptureInputPorts,
  browserCaptureOutputPorts,
  browserCaptureWorkflowInputs,
} from "./workflow-browser-capture-authoring-model";

function portsSchema(ports: typeof browserCaptureInputPorts | typeof browserCaptureOutputPorts) {
  return {
    type: "object",
    properties: Object.fromEntries(ports.map((port) => [port.id, port.schema])),
    required: ports.filter((port) => port.required).map((port) => port.id),
    additionalProperties: false,
  };
}

function executable(): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 2,
    title: "Browser evidence",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [
      { id: "targetId", title: "Browser target", schema: { type: "string" }, required: true },
      { id: "payload", schema: { type: "object" }, required: false },
    ],
    outputs: [],
    steps: [],
    dataBindings: [],
    policies: { failureMode: "fail_fast", defaultRetry: { maxAttempts: 2, backoffMs: 1_000 } },
  };
}

const availableTarget = {
  version: 1 as const,
  targetId: "review-page",
  contextId: "context-1",
  trackedHtmlPath: "evidence/review.html",
  availability: "context_available" as const,
};

describe("browser.capture authoring model", () => {
  test("pins UI-created ports to the installed browser.capture@1 capability", () => {
    expect(canonicalWorkflowJson(portsSchema(browserCaptureInputPorts))).toBe(
      canonicalWorkflowJson(BROWSER_CAPTURE_CAPABILITY.inputSchema),
    );
    expect(canonicalWorkflowJson(portsSchema(browserCaptureOutputPorts))).toBe(
      canonicalWorkflowJson(BROWSER_CAPTURE_CAPABILITY.outputSchema),
    );
  });

  test("adds a valid action whose targetId comes only from an explicit workflow input", () => {
    const mutations = browserCaptureAuthoringMutations({
      executable: executable(),
      target: availableTarget,
      workflowInputId: "targetId",
      stepId: "capture-browser",
      bindingId: "target-to-browser",
    });

    expect(mutations[0]).toMatchObject({
      type: "add_step",
      step: {
        id: "capture-browser",
        kind: "action",
        capability: { capabilityId: "browser.capture", version: 1 },
      },
    });
    expect(mutations[1]).toEqual({
      type: "connect_binding",
      binding: {
        id: "target-to-browser",
        source: { kind: "workflow_input", inputId: "targetId" },
        target: { kind: "step_input", stepId: "capture-browser", inputId: "targetId" },
      },
    });
    expect(mutations[2]).toEqual({
      type: "replace_policies",
      policies: {
        failureMode: "fail_fast",
        defaultRetry: { maxAttempts: 1, backoffMs: 1_000 },
      },
    });
    const mutated = applyWorkflowDraftMutations(
      { executable: executable(), layout: { steps: [], groups: [] } },
      mutations,
    );
    expect(validateWorkflowDraft(mutated).filter((issue) => issue.severity === "error")).toEqual(
      [],
    );
    expect(JSON.stringify(mutations)).not.toContain("context-1");
    expect(JSON.stringify(mutations)).not.toContain("evidence/review.html");
  });

  test("edits through replace_step and atomically rebinds the existing target binding", () => {
    const base = executable();
    const existing = {
      id: "capture-browser",
      kind: "action" as const,
      title: "Custom title",
      capability: { capabilityId: "browser.capture", version: 1 },
      dependsOn: ["prepare"],
      dependencyJoin: "all" as const,
      inputPorts: browserCaptureInputPorts,
      outputPorts: browserCaptureOutputPorts,
    };
    const withExisting: WorkflowExecutableDocument = {
      ...base,
      inputs: [
        ...base.inputs,
        { id: "alternateTarget", schema: { type: "string" }, required: true },
      ],
      steps: [existing],
      dataBindings: [
        {
          id: "stable-target-binding",
          source: { kind: "workflow_input", inputId: "targetId" },
          target: { kind: "step_input", stepId: existing.id, inputId: "targetId" },
        },
      ],
    };

    const mutations = browserCaptureAuthoringMutations({
      executable: withExisting,
      target: availableTarget,
      workflowInputId: "alternateTarget",
      stepId: "ignored-new-id",
      bindingId: "ignored-new-binding",
      existing,
    });

    expect(mutations).toHaveLength(4);
    expect(mutations[0]).toMatchObject({
      type: "replace_step",
      stepId: "capture-browser",
      step: { id: "capture-browser", title: "Custom title", dependsOn: ["prepare"] },
    });
    expect(mutations[1]).toEqual({
      type: "disconnect_binding",
      bindingId: "stable-target-binding",
    });
    expect(mutations[2]).toMatchObject({
      type: "connect_binding",
      binding: {
        id: "stable-target-binding",
        source: { kind: "workflow_input", inputId: "alternateTarget" },
      },
    });
    expect(mutations[3]).toMatchObject({
      type: "replace_policies",
      policies: { defaultRetry: { maxAttempts: 1 } },
    });
  });

  test("offers exact string workflow inputs and rejects unavailable catalog entries", () => {
    const withOptionalString: WorkflowExecutableDocument = {
      ...executable(),
      inputs: [
        ...executable().inputs,
        { id: "optionalTarget", schema: { type: "string" }, required: false },
      ],
    };
    expect(browserCaptureWorkflowInputs(withOptionalString).map((input) => input.id)).toEqual([
      "targetId",
    ]);
    expect(() =>
      browserCaptureAuthoringMutations({
        executable: executable(),
        target: { ...availableTarget, availability: "context_unavailable" },
        workflowInputId: "targetId",
        stepId: "capture-browser",
        bindingId: "target-to-browser",
      }),
    ).toThrow("Choose an available browser target.");
  });
});
