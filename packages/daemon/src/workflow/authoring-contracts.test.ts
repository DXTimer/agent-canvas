import { expect, test } from "bun:test";
import {
  readWorkflowAuthoringContract,
  workflowAuthoringContractNames,
} from "./authoring-contracts";
import {
  WORKFLOW_PRIMITIVES_CAPABILITIES,
  workflowStateCommitSchema,
  workflowStateAddressSchema,
} from "@agent-canvas/shared";

test("all authoring contracts and their sections fit a directly readable harness response", () => {
  for (const name of workflowAuthoringContractNames) {
    const pending: Array<{ name: string; path?: string }> = [{ name }];
    const paths = new Set<string>();
    while (pending.length) {
      const request = pending.shift()!;
      expect(paths.has(request.path ?? "")).toBe(false);
      paths.add(request.path ?? "");
      const result = readWorkflowAuthoringContract(request);
      expect(JSON.stringify(result).length).toBeLessThan(12_000);
      pending.push(...(result.sections ?? []).map((section) => section.read));
    }
  }
  const script = readWorkflowAuthoringContract({ name: "step.script" }).schema as any;
  expect(script.properties.kind.const).toBe("script");
  expect(script.required).toContain("environment");
  expect(() => readWorkflowAuthoringContract({ name: "source", path: "/__proto__" })).toThrow(
    "does not exist",
  );
});

test("published runtime examples use real operation names and request schemas", () => {
  const examples = (
    readWorkflowAuthoringContract({ name: "runtimeCalls" }).schema as {
      examples: Array<{ operation: string; request: Record<string, unknown> }>;
    }
  ).examples;
  for (const example of examples) {
    expect(WORKFLOW_PRIMITIVES_CAPABILITIES.scriptOperations as readonly string[]).toContain(
      example.operation,
    );
    if (example.operation === "state.commit")
      expect(workflowStateCommitSchema.safeParse(example.request).success).toBe(true);
    if (example.operation === "state.read")
      expect(workflowStateAddressSchema.safeParse(example.request.address).success).toBe(true);
  }
});
