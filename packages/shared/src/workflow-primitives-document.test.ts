import { expect, test } from "bun:test";
import {
  applyWorkflowDraftMutations,
  emptyWorkflowLayout,
  validateWorkflowDraft,
} from "./workflow-authoring";
import { workflowAuthoredExecutableDocumentSchema } from "./schemas/workflow-authoring";
import {
  workflowPrimitiveWebhookPorts,
  type WorkflowExecutableDocumentV5,
} from "./workflow-primitives-document";
const document: WorkflowExecutableDocumentV5 = {
  documentSchemaVersion: 5,
  title: "Stateful workflow",
  triggers: [{ id: "manual", kind: "manual" }],
  inputs: [],
  outputs: [],
  dataBindings: [],
  policies: { failureMode: "fail_fast" },
  primitives: {
    state: [],
    events: [],
    schedules: [],
    admission: { kind: "start_or_signal", maxPendingEvents: 100 },
  },
  steps: [
    {
      id: "script",
      title: "Run script",
      kind: "script",
      dependsOn: [],
      dependencyJoin: { kind: "all" },
      inputPorts: [],
      outputPorts: [],
      script: { kind: "asset", reference: { id: "source", digest: `sha256:${"a".repeat(64)}` } },
      environment: { id: "bun", version: 1 },
      authority: { mode: "read_only" },
    },
  ],
};
test("webhook payload contracts are independent of root workflow inputs", () => {
  const hooked = {
    ...document,
    primitives: {
      ...document.primitives,
      events: [
        {
          type: "merged",
          schema: { type: "object", properties: { sha: { type: "string" } }, required: ["sha"] },
        },
      ],
      webhooks: [{ triggerId: "merges", eventType: "merged" }],
    },
  };
  expect(hooked.inputs).toEqual([]);
  expect(workflowPrimitiveWebhookPorts(hooked, "merges")).toEqual([
    { id: "sha", required: true, schema: { type: "string" } },
  ]);
  expect(() => workflowPrimitiveWebhookPorts(hooked, "unknown")).toThrow("object payload");
});
test("v5 authoring round-trips exact script references and preserves them through graph mutations", () => {
  expect(workflowAuthoredExecutableDocumentSchema.parse(document)).toEqual(document);
  const updated = applyWorkflowDraftMutations(
    { executable: document, layout: emptyWorkflowLayout() },
    [
      { type: "move_step", stepId: "script", x: 1, y: 2 },
      {
        type: "replace_primitives",
        primitives: {
          ...document.primitives,
          state: [{ namespace: "cursor", scope: "workflow", schema: { type: "string" } }],
        },
      },
    ],
  );
  expect(updated.executable.steps[0]).toEqual(document.steps[0]);
  expect(updated.layout.steps[0]).toMatchObject({ stepId: "script", x: 1, y: 2 });
  expect(
    validateWorkflowDraft(updated).some(
      (issue) => issue.code === "workflow_schema_v5_runtime_unavailable",
    ),
  ).toBe(false);
});
test("v5 primitive mutations require explicit opt-in and cannot silently upgrade old documents", () => {
  const { primitives: _primitives, ...base } = document;
  const legacy = { ...base, documentSchemaVersion: 4 as const, steps: [] };
  expect(() =>
    applyWorkflowDraftMutations({ executable: legacy, layout: emptyWorkflowLayout() }, [
      { type: "add_step_v5", step: document.steps[0]! },
    ]),
  ).toThrow("explicitly opted-in");
  const upgraded = applyWorkflowDraftMutations(
    { executable: legacy, layout: emptyWorkflowLayout() },
    [{ type: "upgrade_document_schema", targetVersion: 5 }],
  );
  expect(upgraded.executable.documentSchemaVersion).toBe(5);
});
