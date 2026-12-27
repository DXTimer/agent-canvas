import type { ConversationSubmission, StructuredTurnInput } from "@agent-canvas/shared";
import type { SessionTimelineModel } from "./session-timeline-model";
const normalizedInputs = new WeakMap<ConversationSubmission, StructuredTurnInput>();
function messageInput(submission: ConversationSubmission): StructuredTurnInput {
  const cached = normalizedInputs.get(submission);
  if (cached) return cached;
  const input = {
    ...submission.input,
    attachments: submission.input.attachments?.map((attachment) => ({
      ...attachment,
      url: attachment.id
        ? `/api/sessions/${encodeURIComponent(submission.sessionId)}/conversation/attachments/${encodeURIComponent(attachment.id)}`
        : attachment.url,
    })),
  };
  normalizedInputs.set(submission, input);
  return input;
}
/** Only an exact submission or the initial acknowledged prompt receives its input. */
export function withConversationMessageInputs(
  model: SessionTimelineModel,
  submissions: readonly ConversationSubmission[],
): SessionTimelineModel {
  const ids = new Map(submissions.map((submission) => [submission.id, submission]));
  const turns = new Map<string, ConversationSubmission | undefined>();
  for (const submission of submissions) {
    const turnId = submission.providerTurnId;
    if (turnId) turns.set(turnId, turns.has(turnId) ? undefined : submission);
  }
  return {
    ...model,
    entries: model.entries.map((entry) => {
      if (entry.kind !== "message" || entry.role !== "user" || entry.parentThreadId) return entry;
      // A turn can contain later steers and async question answers. Turn identity
      // alone cannot prove that a user message is its original submitted prompt.
      const submission = entry.submissionId
        ? ids.get(entry.submissionId)
        : entry.turnId && entry.itemId === `user:${entry.turnId}`
          ? turns.get(entry.turnId)
          : undefined;
      return submission
        ? { ...entry, text: submission.input.text, input: messageInput(submission) }
        : entry;
    }),
  };
}
