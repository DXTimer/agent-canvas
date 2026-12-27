import type { TimelineEntry } from "../data/session-timeline-model";

/**
 * Which assistant replies are ready to be read aloud.
 *
 * The timeline is a fold over a live event stream: the last message entry keeps
 * growing while chunks arrive. Speaking one mid-stream reads half a sentence and
 * then has to be interrupted, so a message only becomes speakable once it is
 * *settled* — either something else has been appended after it, or the turn has
 * finished. Pure, so the rule is testable without a timeline or a voice.
 */

export type AutoSpeakSelection = {
  /** Settled assistant messages not yet handled, oldest first. */
  speak: { index: number; text: string }[];
  /** Exclusive cursor to persist; entries below it are done with. */
  nextIndex: number;
};

export function pendingAutoSpeak(
  entries: readonly TimelineEntry[],
  activeTurn: boolean,
  spokenThroughIndex: number,
): AutoSpeakSelection {
  const speak: AutoSpeakSelection["speak"] = [];
  // A cursor past the end means the timeline was replaced by a shorter one
  // (a different session, or history trimmed); start from what is actually here.
  let cursor = Math.max(0, Math.min(spokenThroughIndex, entries.length));

  for (let index = cursor; index < entries.length; index += 1) {
    const isLast = index === entries.length - 1;
    if (isLast && activeTurn) break;
    const entry = entries[index];
    if (entry.kind === "message" && entry.role === "assistant" && entry.text.trim()) {
      speak.push({ index, text: entry.text });
    }
    cursor = index + 1;
  }

  return { speak, nextIndex: cursor };
}
