/**
 * Which reply a "read the latest" control should read.
 *
 * The terminal has no message structure. It is a character grid that the agent
 * repaints, so there is nothing there to hang a per-message button on and no
 * way to point at "the third reply" from inside it. What a listener at a
 * terminal actually wants is the reply that just finished, so that is the one
 * unit this exposes.
 *
 * It reads the same timeline the rich view renders, and returns the same key
 * that view would use, so a playback started from either surface is the same
 * playback. Pure, so the choice is testable without a renderer.
 */
import type { TimelineEntry } from "../data/session-timeline-model";
import { speakableText } from "./speech-text";
import { messageSpeechKey } from "./use-speech";

export type LatestReply = { key: string; text: string };

/**
 * The last assistant message with something worth saying in it.
 *
 * Walks backwards, and keeps walking past a reply that reduces to nothing
 * spoken. A bare file path or a lone code fence is a real reply the agent sent
 * and a silence to a listener, and stopping there would give the control
 * nothing to play while a perfectly good answer sat one row above it.
 *
 * `thought` entries are excluded along with everything that is not a message:
 * they are the agent's reasoning, not what it said.
 */
export function latestSpokenReply(
  sessionId: string,
  entries: readonly TimelineEntry[],
): LatestReply | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind !== "message" || entry.role !== "assistant") continue;
    if (!speakableText(entry.text)) continue;
    return { key: messageSpeechKey(sessionId, entry.id ?? index), text: entry.text };
  }
  return null;
}
