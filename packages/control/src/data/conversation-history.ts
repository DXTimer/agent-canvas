import type { ConversationPage, RuntimeEvent, SequencedRuntimeEvent } from "@agent-canvas/shared";

export type LiveConversationItem = SequencedRuntimeEvent & { firstSequence?: number };
export type ConversationHistory = { pages: ConversationPage[]; watermark: number };
/** Keep loaded history across refreshes while replacing newer snapshots of the same item. */
export function refreshConversationHistory(
  previous: ConversationHistory | undefined,
  latest: ConversationPage,
): ConversationHistory {
  if (!previous?.pages.length) return { pages: [latest], watermark: latest.lastSequence };
  const items = new Map<string, ConversationPage["events"][number]>();
  const submissions = new Map<string, NonNullable<ConversationPage["submissions"]>[number]>();
  for (const page of [...previous.pages].reverse().concat(latest)) {
    for (const item of page.events) {
      const key = conversationItemIdentity(item.event, item.sequence);
      if ((items.get(key)?.sequence ?? -1) <= item.sequence) items.set(key, item);
    }
    for (const submission of page.submissions ?? []) submissions.set(submission.id, submission);
  }
  const oldest = previous.pages.at(-1)!;
  return {
    pages: [{
      ...latest,
      events: [...items.values()].sort((a, b) => (a.firstSequence - b.firstSequence) || (a.sequence - b.sequence)),
      submissions: [...submissions.values()],
      beforeSequence: oldest.beforeSequence,
      hasMore: oldest.hasMore,
    }],
    watermark: latest.lastSequence,
  };
}
/** Same scoped identity as the daemon projection. Unknown events keep sequence identity. */
export function conversationItemIdentity(event: RuntimeEvent, sequence: number): string {
  const scope = JSON.stringify([event.threadId ?? "", event.turnId ?? ""]);
  if (event.type === "message_chunk" && event.itemId)
    return `${scope}:message:${JSON.stringify([event.itemId, event.role, event.streamId ?? ""])}`;
  if (event.type === "hook_activity")
    return `hook:${JSON.stringify([event.threadId ?? "", event.hookId])}`;
  if (event.type === "tool_call") return `${scope}:tool:${event.toolCallId}`;
  if (event.type === "file_changed" && event.itemId)
    return `${scope}:file:${event.itemId}:${event.path}`;
  if (event.type === "turn_diff") return `${scope}:diff`;
  if (event.type === "provider_catalog") return "catalog";
  if (event.type === "user_input_request") return `question:${event.requestId}`;
  if (event.type === "user_input_resolved") return `question-resolution:${event.requestId}`;
  if (event.type === "turn_started" || event.type === "turn_finished")
    return `${scope}:${event.type}`;
  return `event:${sequence}`;
}
/** Never replay deltas already represented by a compacted page snapshot. */
export function reconcileConversationHistory(
  history: ConversationHistory,
  live: readonly LiveConversationItem[],
): RuntimeEvent[] {
  const snapshots = new Map<string, ConversationPage["events"][number]>();
  for (const page of history.pages)
    for (const item of page.events) {
      const key = conversationItemIdentity(item.event, item.sequence);
      const previous = snapshots.get(key);
      if (!previous || item.sequence > previous.sequence) snapshots.set(key, item);
    }
  const baseline = [...snapshots.values()].sort(
    (a, b) => (a.firstSequence ?? a.sequence) - (b.firstSequence ?? b.sequence),
  );
  const seen = new Set<number>();
  const newer = live
    .filter((item) => {
      if (item.sequence <= history.watermark || seen.has(item.sequence)) return false;
      seen.add(item.sequence);
      return (
        item.sequence >
        (snapshots.get(conversationItemIdentity(item.event, item.sequence))?.sequence ?? 0)
      );
    })
    .sort((a, b) => (a.firstSequence ?? a.sequence) - (b.firstSequence ?? b.sequence));
  return [...baseline.map((item) => item.event), ...newer.map((item) => item.event)];
}

/** Keeps one accumulated live event per identified item instead of every token. */
export function compactLiveConversationEvent(
  previous: LiveConversationItem | undefined,
  next: SequencedRuntimeEvent,
): LiveConversationItem {
  if (!previous) return { ...next, firstSequence: next.sequence };
  const before = previous.event;
  const after = next.event;
  if (before.type === "message_chunk" && after.type === "message_chunk") {
    return {
      ...next,
      firstSequence: previous.firstSequence ?? previous.sequence,
      event: {
        ...after,
        ...((after.nativeItemId ?? before.nativeItemId)
          ? { nativeItemId: after.nativeItemId ?? before.nativeItemId }
          : {}),
        ...((after.submissionId ?? before.submissionId)
          ? { submissionId: after.submissionId ?? before.submissionId }
          : {}),
        text: after.contentMode === "snapshot" ? after.text : before.text + after.text,
        contentMode:
          before.contentMode === "snapshot" || after.contentMode === "snapshot"
            ? "snapshot"
            : "delta",
      },
    };
  }
  if (before.type === "tool_call" && after.type === "tool_call") {
    return {
      ...next,
      firstSequence: previous.firstSequence ?? previous.sequence,
      event: {
        ...before,
        ...after,
        output:
          after.output === undefined
            ? before.output
            : after.outputMode === "delta"
              ? (typeof before.output === "string"
                  ? before.output
                  : before.output === undefined
                    ? ""
                    : JSON.stringify(before.output)) +
                (typeof after.output === "string" ? after.output : JSON.stringify(after.output))
              : after.output,
        outputRef: after.output === undefined ? before.outputRef : after.outputRef,
        outputMode:
          after.output === undefined
            ? before.outputMode
            : before.outputMode === "snapshot" || after.outputMode !== "delta"
              ? "snapshot"
              : "delta",
      },
    };
  }
  return { ...next, firstSequence: previous.firstSequence ?? previous.sequence };
}
