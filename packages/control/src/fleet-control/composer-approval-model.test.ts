import { strict as assert } from "node:assert";
import test from "node:test";
import {
  buildComposerApprovalModel,
  describeApprovalDetail,
  formatApprovalDetail,
} from "./composer-approval-model";

test("is not visible when nothing is pending (panel renders only when pending)", () => {
  const model = buildComposerApprovalModel({ pendingApprovals: [], pendingUserInputs: [] });
  assert.equal(model.visible, false);
  assert.equal(model.approval, null);
  assert.equal(model.userInput, null);
});

test("surfaces the active approval with a derived summary and 1/N counter", () => {
  const model = buildComposerApprovalModel({
    pendingApprovals: [
      { requestId: "ar-1", tool: "apply_patch", detail: { summary: "Edit config.ts" } },
      { requestId: "ar-2", tool: "bash" },
    ],
    pendingUserInputs: [],
  });
  assert.equal(model.visible, true);
  assert.equal(model.approval?.requestId, "ar-1");
  assert.equal(model.approval?.tool, "apply_patch");
  assert.equal(model.approval?.summary, "Edit config.ts");
  assert.equal(model.approval?.detail, '{\n  "summary": "Edit config.ts"\n}');
  assert.equal(model.approval?.index, 1);
  assert.equal(model.approval?.count, 2);
});

test("formatApprovalDetail preserves complete multiline provider evidence", () => {
  assert.equal(formatApprovalDetail("git status\nbun test"), "git status\nbun test");
  assert.equal(
    formatApprovalDetail({ command: "bun test", paths: ["packages/a", "packages/b"] }),
    '{\n  "command": "bun test",\n  "paths": [\n    "packages/a",\n    "packages/b"\n  ]\n}',
  );
});

test("surfaces the active user input with its prompt", () => {
  const model = buildComposerApprovalModel({
    pendingApprovals: [],
    pendingUserInputs: [{ requestId: "ui-1", prompt: "Which branch?" }],
  });
  assert.equal(model.visible, true);
  assert.equal(model.userInput?.requestId, "ui-1");
  assert.equal(model.userInput?.prompt, "Which branch?");
  assert.equal(model.userInput?.count, 1);
});

test("describeApprovalDetail prefers known fields then falls back to JSON", () => {
  assert.equal(describeApprovalDetail(undefined), "");
  assert.equal(describeApprovalDetail("run tests"), "run tests");
  assert.equal(describeApprovalDetail({ command: "rm -rf build" }), "rm -rf build");
  assert.equal(describeApprovalDetail({ path: "/tmp/x", other: 1 }), "/tmp/x");
  assert.equal(describeApprovalDetail({ n: 1 }), '{"n":1}');
});
