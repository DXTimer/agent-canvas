import type { SessionRecord } from "@agent-canvas/shared";
import type { SessionTimelineModel } from "./session-timeline-model";

/** Retained transcripts can end before turn_finished, especially after a stop. */
export function withSessionLifecycle(
  model: SessionTimelineModel,
  status: SessionRecord["status"] | undefined,
): SessionTimelineModel {
  if (
    !status ||
    !["finished", "failed", "stopped", "archived"].includes(status) ||
    (!model.activeTurn && !model.activeTurnId)
  )
    return model;
  return { ...model, activeTurn: false, activeTurnId: undefined };
}
