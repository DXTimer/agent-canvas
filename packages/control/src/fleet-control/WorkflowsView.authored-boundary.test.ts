import { describe, expect, test } from "bun:test";
import type {
  StandaloneWorkflowResponse,
  WorkflowAuthoredDraft,
  WorkflowAuthoredExecutableDocument,
  WorkflowExecutableDocument,
} from "@agent-canvas/shared";
import { canonicalWorkflowJson, workflowExecutableDigest } from "@agent-canvas/shared";
import {
  graphFromDraft,
  workflowActivationState,
  workflowActivationTarget,
  workflowDetailLoadProjection,
} from "./WorkflowsView";

const AT = "2026-09-09T00:00:00.000Z";
const ACTOR = { kind: "human", id: "owner" } as const;

function executable(title: string): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 2,
    title,
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      {
        id: "run",
        kind: "action",
        title: "Run",
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
        capability: { capabilityId: "test.run", version: 1 },
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  };
}

function response(
  workflowId: string,
  draftExecutable: WorkflowAuthoredExecutableDocument,
  activeExecutable?: WorkflowExecutableDocument,
): StandaloneWorkflowResponse {
  const version = activeExecutable
    ? {
        workflowId,
        version: 1,
        digest: workflowExecutableDigest(activeExecutable),
        sourceDraftRevision: 0,
        executable: activeExecutable,
        executableSnapshot: canonicalWorkflowJson(activeExecutable),
        activatedBy: ACTOR,
        activatedAt: AT,
      }
    : undefined;
  return {
    workflow: {
      id: workflowId,
      title: draftExecutable.title,
      ...(version ? { activeVersion: version.version } : {}),
      createdBy: ACTOR,
      createdAt: AT,
      updatedAt: AT,
    },
    draft: {
      workflowId,
      revision: 0,
      layoutRevision: 0,
      executable: draftExecutable,
      layout: { steps: [], groups: [] },
      createdAt: AT,
      updatedAt: AT,
    },
    versions: version ? [version] : [],
    selections: version
      ? [
          {
            workflowId,
            sequence: 1,
            version: version.version,
            reason: "activation",
            actor: ACTOR,
            selectedAt: AT,
          },
        ]
      : [],
  };
}

describe("authored draft editor boundary", () => {
  test("replaces all detail state across v1-v3 to v4 to v1-v3 transitions", () => {
    const firstExecutable = executable("First executable");
    const first = workflowDetailLoadProjection(response("first", firstExecutable, firstExecutable));
    expect(first).toMatchObject({
      draft: { workflowId: "first" },
      activeVersion: 1,
      activeDigest: workflowExecutableDigest(firstExecutable),
      loadError: "",
    });
    expect(first.versions).toHaveLength(1);
    expect(first.versionSelections).toHaveLength(1);

    const authoredV4: WorkflowAuthoredExecutableDocument = {
      documentSchemaVersion: 4,
      title: "Authored v4",
      triggers: [{ id: "manual", kind: "manual" }],
      inputs: [],
      outputs: [],
      steps: [],
      dataBindings: [],
      policies: { failureMode: "fail_fast" },
    };
    const unsupported = workflowDetailLoadProjection(response("v4", authoredV4));
    expect(unsupported).toEqual({
      draft: expect.objectContaining({
        workflowId: "v4",
        executable: authoredV4,
      }),
      draftMutations: [],
      versions: [],
      versionSelections: [],
      activeVersion: undefined,
      activeDigest: undefined,
      activeSourceDigest: undefined,
      activeExecutable: undefined,
      mutationError: "",
      conflictedMutations: undefined,
      loadError: "",
    });
    expect(workflowActivationState(unsupported.draft, false, true)).toEqual({
      disabled: false,
      reason: undefined,
    });
    expect(workflowActivationTarget(unsupported.draft)).toBe(unsupported.draft);

    const finalExecutable = executable("Final executable");
    const final = workflowDetailLoadProjection(response("final", finalExecutable, finalExecutable));
    expect(final.draft?.workflowId).toBe("final");
    expect(final.activeExecutable).toEqual(finalExecutable);
    expect(final.loadError).toBe("");
    expect(workflowActivationState(final.draft, false, true)).toEqual({
      disabled: false,
      reason: undefined,
    });
    expect(workflowActivationTarget(final.draft)?.workflowId).toBe("final");
  });

  test("projects schema-v4 branch dependencies into the mounted editor graph", () => {
    const draft: WorkflowAuthoredDraft = {
      workflowId: "v4-graph",
      revision: 4,
      layoutRevision: 2,
      executable: {
        documentSchemaVersion: 4,
        title: "Branch graph",
        triggers: [{ id: "manual", kind: "manual" }],
        inputs: [{ id: "route", required: true, schema: { type: "string" } }],
        outputs: [],
        steps: [
          {
            id: "route-branch",
            kind: "branch",
            title: "Route",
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
          {
            id: "package",
            kind: "action",
            title: "Package",
            dependsOn: [
              {
                stepId: "route-branch",
                availability: {
                  kind: "branch_outcome_selected",
                  stepId: "route-branch",
                  outcomeId: "docs",
                },
              },
            ],
            dependencyJoin: { kind: "all" },
            inputPorts: [],
            outputPorts: [],
            capability: { capabilityId: "test.package", version: 1 },
          },
        ],
        dataBindings: [],
        policies: { failureMode: "fail_fast" },
      },
      layout: {
        steps: [{ stepId: "route-branch", x: 80, y: 120 }],
        groups: [],
      },
      createdAt: AT,
      updatedAt: AT,
    };

    const graph = graphFromDraft(draft);
    expect(graph.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "route-branch",
          kind: "branch",
          summary: "2 explicit branch outcomes",
        }),
        expect.objectContaining({ id: "package", kind: "action" }),
      ]),
    );
    expect(graph.edges).toContainEqual({
      id: 'dependency:["route-branch","package"]',
      sourceId: "route-branch",
      targetId: "package",
      label: "depends on",
      kind: "dependency",
    });
  });
});
