import type {
  AttentionItemRecord,
  FilesystemContextRecord,
  NormalizedEventRecord,
  SessionRecord,
  SessionReviewResponse,
} from "@agent-canvas/shared";

function uniqueDefined(values: Array<string | undefined>) {
  return Array.from(
    new Set(
      values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)),
    ),
  );
}

export function sessionReviewResponse(
  session: SessionRecord,
  events: NormalizedEventRecord[],
  context?: FilesystemContextRecord,
  reviewItem?: AttentionItemRecord,
  eventsTruncated = false,
): SessionReviewResponse {
  const lastMessage = events
    .filter((event) => event.type === "message")
    .map((event) => event.body ?? event.summary)
    .at(-1);
  const finalEvent = [...events]
    .reverse()
    .find((event) =>
      ["turn_finished", "session_finished", "session_failed", "session_stopped"].includes(
        event.type,
      ),
    );

  return {
    sessionId: session.id,
    reviewAttentionId: reviewItem?.id,
    summary: finalEvent?.summary ?? lastMessage ?? session.title,
    lastMessage,
    changedPaths: uniqueDefined(
      events
        .filter((event) => event.type === "file_changed")
        .map((event) => event.body ?? event.summary.replace(/^File changed:\s*/i, "")),
    ),
    artifacts: uniqueDefined(
      events
        .filter((event) => event.type === "artifact_produced")
        .map((event) => event.body ?? event.summary),
    ),
    branch: context?.repo?.branch ?? session.contextSnapshot?.branch,
    worktree: context?.path ?? session.contextSnapshot?.path,
    errors: events.filter((event) => event.level === "error"),
    warnings: events.filter((event) => event.level === "warning"),
    suggestedActions: reviewItem?.suggestedActions ?? ["Review changes", "Start follow-up"],
    reviewed: reviewItem?.state === "resolved",
    eventsTruncated: eventsTruncated || undefined,
  };
}
