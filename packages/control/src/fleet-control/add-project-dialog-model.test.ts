import { expect, test } from "bun:test";
import { buildAddProjectDialogModel } from "./add-project-dialog-model";
import type { State } from "./types";

test("the add-project dialog exposes visible feedback and locks dismissal while submitting", () => {
  const state = {
    addProjectOpen: true,
    apBusy: true,
    apError: "",
    apName: "sample-project",
    apSrc: "git",
    apRepo: "git@example.com:sample-project.git",
    apSel: {},
    apPaths: {},
  } as State;
  const updates: unknown[] = [];
  let submitCalls = 0;
  const model = buildAddProjectDialogModel({
    state,
    colors: { blue: "#4493f8", red: "#f85149" },
    addMachines: [],
    selectedCount: 1,
    setState: (update) => updates.push(update),
    submitAddProject: () => {
      submitCalls += 1;
    },
  });

  expect(model.apBusy).toBe(true);
  expect(model.apSubmitLabel).toBe("Adding…");
  expect(model.apFooterHint).toBe("Adding project and refreshing fleet…");
  expect(model.apFooterColor).toBe("#4493f8");

  model.closeAddProject();
  model.submitAddProject();
  model.onApRepo({ target: { value: "changed" } });
  expect(updates).toEqual([]);
  expect(submitCalls).toBe(0);
});
