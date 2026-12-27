import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { WorkflowDraft, WorkflowExecutableDocument } from "@agent-canvas/shared";
import {
  currentWorkflowBrowserCaptureSelection,
  currentWorkflowBrowserTargetCatalog,
  scopeWorkflowBrowserCaptureSelection,
  WorkflowBrowserCaptureAuthoringPanel,
  workflowBrowserCaptureAuthoringScope,
  workflowBrowserCaptureBoundInputId,
  workflowBrowserTargetOptions,
} from "./WorkflowBrowserCaptureAuthoringPanel";

const targets = [
  {
    version: 1 as const,
    targetId: "available-page",
    contextId: "context-a",
    trackedHtmlPath: "evidence/available.html",
    availability: "context_available" as const,
  },
  {
    version: 1 as const,
    targetId: "offline-page",
    contextId: "context-b",
    trackedHtmlPath: "evidence/offline.html",
    availability: "context_unavailable" as const,
  },
];

describe("WorkflowBrowserCaptureAuthoringPanel", () => {
  test("shows only target identity and tracked path while disabling unavailable contexts", () => {
    expect(workflowBrowserTargetOptions(targets)).toEqual([
      {
        value: "available-page",
        label: "available-page",
        description: "evidence/available.html",
        isDisabled: false,
      },
      {
        value: "offline-page",
        label: "offline-page",
        description: "evidence/offline.html",
        isDisabled: true,
      },
    ]);
    expect(JSON.stringify(workflowBrowserTargetOptions(targets))).not.toMatch(
      /context-a|context-b|https?:\/\/|revision|digest|marker/u,
    );
  });

  test("renders selectors rather than free-text serving or provenance fields", () => {
    const draft = {
      executable: {
        inputs: [{ id: "targetId", schema: { type: "string" }, required: true }],
        dataBindings: [],
      },
    } as unknown as WorkflowDraft;
    const markup = renderToStaticMarkup(
      createElement(WorkflowBrowserCaptureAuthoringPanel, {
        draft,
        onMutate: () => undefined,
      }),
    );

    expect(markup).toContain("Tracked browser target");
    expect(markup).toContain("Target id workflow input");
    expect(markup).not.toMatch(/Serving URL|Revision|Digest|Marker/u);
    expect(markup).not.toContain("textarea");
  });

  test("switching capture steps/workflows rejects late state and adopts the new binding", () => {
    const stepA = {
      id: "capture-a",
      kind: "action" as const,
      title: "Capture A",
      capability: { capabilityId: "browser.capture", version: 1 },
      dependsOn: [],
      dependencyJoin: "all" as const,
      inputPorts: [
        {
          id: "targetId",
          title: "Target · available-page",
          schema: { type: "string" },
          required: true,
        },
      ],
      outputPorts: [],
    };
    const stepB = {
      ...stepA,
      id: "capture-b",
      title: "Capture B",
      inputPorts: [
        {
          id: "targetId",
          title: "Target · offline-page",
          schema: { type: "string" },
          required: true,
        },
      ],
    };
    const scopeA = workflowBrowserCaptureAuthoringScope("workflow-1", stepA);
    const scopeB = workflowBrowserCaptureAuthoringScope("workflow-1", stepB);
    const executable = {
      dataBindings: [
        {
          id: "binding-a",
          source: { kind: "workflow_input", inputId: "targetA" },
          target: { kind: "step_input", stepId: "capture-a", inputId: "targetId" },
        },
        {
          id: "binding-b",
          source: { kind: "workflow_input", inputId: "targetB" },
          target: { kind: "step_input", stepId: "capture-b", inputId: "targetId" },
        },
      ],
    } as unknown as WorkflowExecutableDocument;
    const selectionA = {
      scope: scopeA,
      targetId: "available-page",
      workflowInputId: "targetA",
    };

    expect(currentWorkflowBrowserCaptureSelection(scopeB, selectionA)).toBeUndefined();
    expect(
      currentWorkflowBrowserCaptureSelection(
        workflowBrowserCaptureAuthoringScope("workflow-2", stepA),
        selectionA,
      ),
    ).toBeUndefined();
    expect(
      currentWorkflowBrowserTargetCatalog(scopeB, {
        scope: scopeA,
        targets: [targets[0]!],
        loadIssue: "",
      }),
    ).toBeUndefined();
    expect(workflowBrowserCaptureBoundInputId(executable, stepA.id)).toBe("targetA");
    expect(workflowBrowserCaptureBoundInputId(executable, stepB.id)).toBe("targetB");
    expect(
      scopeWorkflowBrowserCaptureSelection({
        scope: scopeB,
        current: selectionA,
        targetHint: "offline-page",
        targets,
        boundWorkflowInputId: workflowBrowserCaptureBoundInputId(executable, stepB.id),
        workflowInputIds: ["targetA", "targetB"],
      }),
    ).toEqual({
      scope: scopeB,
      targetId: "offline-page",
      workflowInputId: "targetB",
    });
  });
});
