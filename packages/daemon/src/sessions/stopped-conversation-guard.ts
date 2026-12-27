import type { ConversationSubmission, SessionRecord } from "@agent-canvas/shared";

/** New input queued after a completed stop is not unfinished pre-stop work. */
export function hasUnsettledConversationStop(
  session: SessionRecord | undefined,
  activeTurn: string | undefined,
  pending: readonly ConversationSubmission[],
) {
  if (session?.status !== "stopped") return false;
  if (activeTurn) return true;
  // Maestro intentionally retains accepted human input through explicit recovery.
  if (session.role === "maestro") return false;
  const stoppedAt = Date.parse(session.stoppedAt ?? session.updatedAt);
  return pending.some((submission) => {
    if (submission.state !== "queued") return false;
    const createdAt = Date.parse(submission.createdAt);
    // Unknown or equal ordering remains fenced; only provably later input can
    // be restored or sent after the user explicitly resumes the session.
    return !Number.isFinite(stoppedAt) || !Number.isFinite(createdAt) || createdAt <= stoppedAt;
  });
}
