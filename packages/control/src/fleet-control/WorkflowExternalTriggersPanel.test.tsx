import { expect, test } from "bun:test";
import { workflowExternalTriggerStatusVariant } from "./WorkflowExternalTriggersPanel";

test("external trigger status presentation keeps unknown and stale states honest", () => {
  expect(workflowExternalTriggerStatusVariant("unknown")).toBe("neutral");
  expect(workflowExternalTriggerStatusVariant("stale")).toBe("neutral");
  expect(workflowExternalTriggerStatusVariant("ready")).toBe("blue");
  expect(workflowExternalTriggerStatusVariant("backing_off")).toBe("warning");
});
