import { strict as assert } from "node:assert";
import test from "node:test";

import { deriveChangedFilesSurface, derivePlanSurface } from "./right-panel-surface-model";
import type { SessionTimelineModel } from "./session-timeline-model";

function timeline(partial: Partial<SessionTimelineModel>): SessionTimelineModel {
  return {
    entries: [],
    pendingApprovals: [],
    pendingUserInputs: [],
    activeTurn: false,
    ...partial,
  };
}

test("derivePlanSurface maps plan entries and counts completed steps", () => {
  const model = derivePlanSurface(
    timeline({
      plan: {
        schema: "codex.turn-plan",
        title: "Codex turn plan",
        entries: [
          { text: "read the code", status: "completed" },
          { text: "write the fix", status: "in_progress" },
          { text: "add a test", status: "pending" },
          { text: "ship it", status: "done" },
        ],
      },
    }),
  );

  assert.equal(model.total, 4);
  assert.equal(model.completed, 2); // "completed" + "done"
  assert.deepEqual(
    model.steps.map((step) => step.text),
    ["read the code", "write the fix", "add a test", "ship it"],
  );
  assert.deepEqual(
    model.steps.map((step) => step.done),
    [true, false, false, true],
  );
});

test("derivePlanSurface yields an empty model when the timeline has no plan", () => {
  const model = derivePlanSurface(timeline({}));
  assert.deepEqual(model, {
    title: "Plan",
    schema: "",
    explanation: undefined,
    steps: [],
    total: 0,
    completed: 0,
  });
});

test("deriveChangedFilesSurface dedups by path with the latest change winning", () => {
  const files = deriveChangedFilesSurface(
    timeline({
      entries: [
        { kind: "file_changed", path: "src/a.ts", changeKind: "created" },
        { kind: "message", role: "assistant", text: "editing" },
        { kind: "file_changed", path: "src/b.ts", changeKind: "modified" },
        // src/a.ts touched again: latest change (deleted) wins, position unchanged.
        { kind: "file_changed", path: "src/a.ts", changeKind: "deleted" },
        { kind: "file_changed", path: "src/b.ts", changeKind: "modified" },
      ],
    }),
  );

  // Deduped to one entry per path, keeping first-seen order.
  assert.deepEqual(files, [
    { path: "src/a.ts", changeKind: "deleted" },
    { path: "src/b.ts", changeKind: "modified" },
  ]);
});

test("deriveChangedFilesSurface is empty when there are no file_changed entries", () => {
  const files = deriveChangedFilesSurface(
    timeline({
      entries: [
        { kind: "message", role: "user", text: "hi" },
        { kind: "tool_call", toolCallId: "t1", name: "bash", status: "completed" },
        { kind: "error", message: "boom" },
      ],
    }),
  );
  assert.deepEqual(files, []);
});
