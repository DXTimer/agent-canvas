import { describe, expect, test } from "bun:test";
import {
  sameWorkflowGraphSelection,
  shouldClearRemovedWorkflowGraphSelection,
  type WorkflowGraphSelection,
} from "./WorkflowGraphEditor";

describe("workflow graph selection observation", () => {
  test("does not report document-only store changes as selection changes", () => {
    const selected: WorkflowGraphSelection = { kind: "node", id: "new-invoke" };

    expect(sameWorkflowGraphSelection(selected, { ...selected })).toBe(true);
    expect(sameWorkflowGraphSelection(undefined, undefined)).toBe(true);
  });

  test("reports actual user selection and deselection changes", () => {
    expect(
      sameWorkflowGraphSelection(
        { kind: "node", id: "new-invoke" },
        { kind: "node", id: "review" },
      ),
    ).toBe(false);
    expect(sameWorkflowGraphSelection({ kind: "node", id: "new-invoke" }, undefined)).toBe(false);
    expect(
      sameWorkflowGraphSelection(
        { kind: "node", id: "shared-id" },
        { kind: "edge", id: "shared-id" },
      ),
    ).toBe(false);
  });

  test("clears a selected projected entity exactly when reconciliation removes it", () => {
    const selected: WorkflowGraphSelection = { kind: "node", id: "removed-by-undo" };

    expect(shouldClearRemovedWorkflowGraphSelection(selected, true, false)).toBe(true);
    expect(shouldClearRemovedWorkflowGraphSelection(selected, true, true)).toBe(false);
    expect(shouldClearRemovedWorkflowGraphSelection(selected, false, false)).toBe(false);
    expect(shouldClearRemovedWorkflowGraphSelection(undefined, true, false)).toBe(false);
  });
});
