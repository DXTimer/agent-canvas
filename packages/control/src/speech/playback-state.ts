/**
 * The playback state machine for one session's speech controller.
 *
 * Extracted as a pure reducer for two reasons. It makes the stale-callback
 * cases testable without a renderer — an engine fires `onEnd` for a playback
 * the user already replaced, and that must not disturb the one now speaking.
 * And it collapses what were two `useState` values into one transition, which
 * is what fixes the bug this was written for: the previous version called
 * `setIsPreparing` from inside a `setSpeakingKey` updater. React updaters must
 * be pure — they may be invoked more than once or deferred — so the nested
 * update was dropped and the spinner never cleared, even while audio played.
 *
 * `positionSeconds` is the COMMITTED position — where the transport was last
 * told to be — not the live playhead. The live value comes from the engine's
 * own clock via `progress()`, because a number that changes four times a second
 * has no business in React state.
 */

export type PlaybackState = {
  key: string;
  /** "preparing" until the engine reports real sound; the UI shows a spinner. */
  phase: "preparing" | "playing" | "paused";
  /** Resume point, so Play continues instead of restarting. */
  positionSeconds: number;
} | null;

export type PlaybackEvent =
  | { type: "request"; key: string; positionSeconds?: number }
  | { type: "started"; key: string }
  | { type: "finished"; key: string }
  | { type: "stopped" }
  | { type: "paused"; key: string; positionSeconds: number }
  | { type: "resumed"; key: string }
  | { type: "seeked"; key: string; positionSeconds: number }
  | { type: "restarted"; key: string };

export function reducePlayback(current: PlaybackState, event: PlaybackEvent): PlaybackState {
  switch (event.type) {
    case "request":
      return {
        key: event.key,
        phase: "preparing",
        positionSeconds: event.positionSeconds ?? 0,
      };
    case "started":
      // Ignore a start belonging to a playback that has since been replaced.
      // A start arriving while paused is also ignored: the engine announcing
      // its first sound does not overrule the listener having stopped it.
      if (current?.key !== event.key) return current;
      return current.phase === "paused" ? current : { ...current, phase: "playing" };
    case "finished":
      return current?.key === event.key ? null : current;
    case "stopped":
      return null;
    case "paused":
      // Only a playback that is actually making sound can be paused. Pausing a
      // Kokoro download would leave a spinner nothing ever clears.
      if (current?.key !== event.key || current.phase !== "playing") return current;
      return { ...current, phase: "paused", positionSeconds: event.positionSeconds };
    case "resumed":
      if (current?.key !== event.key || current.phase !== "paused") return current;
      return { ...current, phase: "playing" };
    case "seeked":
      if (current?.key !== event.key) return current;
      return { ...current, positionSeconds: event.positionSeconds };
    case "restarted":
      // Restart is meaningful from any phase, including a finished playback the
      // controller is still holding — that is the whole point of keeping it.
      return { key: event.key, phase: "playing", positionSeconds: 0 };
    default:
      return current;
  }
}

export function speakingKeyOf(state: PlaybackState): string | null {
  return state?.key ?? null;
}

export function isPreparingIn(state: PlaybackState): boolean {
  return state?.phase === "preparing";
}

export function isPausedIn(state: PlaybackState): boolean {
  return state?.phase === "paused";
}

export function positionOf(state: PlaybackState): number {
  return state?.positionSeconds ?? 0;
}
