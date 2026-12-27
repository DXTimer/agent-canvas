import { expect, test } from "bun:test";
import { withSessionLifecycle } from "./session-timeline-lifecycle";
import type { SessionTimelineModel } from "./session-timeline-model";

const retained: SessionTimelineModel = {
  entries: [{ kind: "message", role: "assistant", text: "Retained reply" }],
  pendingApprovals: [],
  pendingUserInputs: [],
  activeTurn: true,
  activeTurnId: "interrupted-turn",
};

test("settled sessions cannot regain a working turn from retained history", () => {
  for (const status of ["stopped", "finished", "failed", "archived"] as const) {
    const model = withSessionLifecycle(retained, status);
    expect(model.activeTurn).toBe(false);
    expect(model.activeTurnId).toBeUndefined();
    expect(model.entries).toBe(retained.entries);
  }
  expect(retained.activeTurn).toBe(true);
});

test("running, recovering and unknown sessions keep their event-derived turn state", () => {
  for (const status of ["starting", "running", "needs_attention", undefined] as const)
    expect(withSessionLifecycle(retained, status)).toBe(retained);
  const idle = { ...retained, activeTurn: false, activeTurnId: undefined };
  expect(withSessionLifecycle(idle, "stopped")).toBe(idle);
});
