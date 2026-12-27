import { expect, test } from "bun:test";
import type { WorkflowExecutableDocument } from "@agent-canvas/shared";
import {
  workflowControlRuntimeAdmission,
  workflowExecutionAdmissionIssue,
  workflowInvocationRuntimeAdmission,
} from "./runtime-admission";

function executable(kind: "invoke" | "repeat" | "external_wait"): WorkflowExecutableDocument {
  return {
    documentSchemaVersion: 3,
    title: "Control runtime admission",
    triggers: [{ id: "manual", kind: "manual" }],
    inputs: [],
    outputs: [],
    steps: [
      {
        id: "control",
        title: "Control",
        kind,
        dependsOn: [],
        dependencyJoin: "all",
        inputPorts: [],
        outputPorts: [],
      },
    ],
    dataBindings: [],
    policies: { failureMode: "fail_fast" },
  } as unknown as WorkflowExecutableDocument;
}

test("invocation admission is opaque, narrow, and default-denied", () => {
  expect(workflowExecutionAdmissionIssue(executable("invoke"))).toMatch(/schema version 3/u);
  expect(
    workflowExecutionAdmissionIssue(executable("invoke"), workflowInvocationRuntimeAdmission()),
  ).toBeUndefined();
  expect(
    workflowExecutionAdmissionIssue(executable("repeat"), workflowInvocationRuntimeAdmission()),
  ).toMatch(/kind repeat/u);
  expect(
    workflowExecutionAdmissionIssue(
      executable("external_wait"),
      workflowInvocationRuntimeAdmission(),
    ),
  ).toMatch(/kind external_wait/u);
});

test("control admission is opaque, complete for schema v3, and still default-denied", () => {
  for (const kind of ["invoke", "repeat", "external_wait"] as const) {
    expect(workflowExecutionAdmissionIssue(executable(kind))).toMatch(/schema version 3/u);
    expect(
      workflowExecutionAdmissionIssue(executable(kind), workflowControlRuntimeAdmission()),
    ).toBeUndefined();
  }
});
