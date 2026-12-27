import type { SessionRecord, SessionStatus, SseDelta } from "@agent-canvas/shared";
import type { RuntimeEventCommit } from "./runtime-event-commit";

/** Publish committed checkpoints even when no client subscribes to this transcript. */
export function publishRuntimeEventDeltas(
  committed: RuntimeEventCommit,
  actions: {
    emit: (delta: SseDelta) => void;
    decorateSession: (session: SessionRecord) => SessionRecord;
    onStatusChanged: (sessionId: string, status: SessionStatus) => void;
  },
) {
  if (committed.session) {
    if (committed.stateChanged || committed.event.type === "runtime_observation") {
      actions.emit({ kind: "session_status", session: actions.decorateSession(committed.session) });
      if (committed.stateChanged)
        actions.onStatusChanged(committed.session.id, committed.session.status);
    }
    if (committed.session.runtimeSummary)
      actions.emit({
        kind: "session_activity",
        sessionId: committed.session.id,
        hostId: committed.session.hostId,
        placementEpoch: committed.session.placement?.epoch ?? 0,
        summary: committed.session.runtimeSummary,
      });
  }
  for (const item of committed.attention) actions.emit({ kind: "attention", item });
  if (committed.usage) actions.emit({ kind: "usage", usage: committed.usage });
  actions.emit({ kind: "runtime_event", event: committed.event, sequence: committed.sequence });
}
