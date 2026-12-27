import type { ApprovalLifecycleRecord, RuntimeEvent, SessionRecord } from "@agent-canvas/shared";
import { deriveSessionTimeline, type SessionTimelineModel } from "./session-timeline-model";
import { withSessionLifecycle } from "./session-timeline-lifecycle";

const EMPTY_EVENTS: RuntimeEvent[] = [];
const EMPTY_RESOLVED: string[] = [];
const EMPTY_APPROVALS: ApprovalLifecycleRecord[] = [];

type CachedTimeline = {
  resolved: string[];
  approvals: ApprovalLifecycleRecord[];
  status: SessionRecord["status"] | undefined;
  model: SessionTimelineModel;
};

// Snapshot slices are immutable. A fleet heartbeat or another session's token
// must not rebuild this transcript or invalidate the conversation projection.
// Weak keys release old transcripts with their superseded event buffers; only
// the latest approval/overlay/lifecycle combination is retained for each buffer.
const timelines = new WeakMap<RuntimeEvent[], CachedTimeline>();

export function selectSessionTimeline(
  events = EMPTY_EVENTS,
  resolved = EMPTY_RESOLVED,
  approvals = EMPTY_APPROVALS,
  status?: SessionRecord["status"],
): SessionTimelineModel {
  const cached = timelines.get(events);
  if (
    cached &&
    cached.resolved === resolved &&
    cached.approvals === approvals &&
    cached.status === status
  )
    return cached.model;
  const model = withSessionLifecycle(
    deriveSessionTimeline(events, resolved.length ? new Set(resolved) : undefined, approvals),
    status,
  );
  timelines.set(events, { resolved, approvals, status, model });
  return model;
}
