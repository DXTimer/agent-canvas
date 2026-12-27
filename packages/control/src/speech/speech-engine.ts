/**
 * The seam between "speak this" and whatever actually produces sound.
 *
 * Two engines live behind it. `webSpeechEngine` drives the browser's own
 * `speechSynthesis` — instant, free, offline, and whatever voices the operating
 * system happens to ship. `kokoroEngine` runs Kokoro-82M locally through
 * Transformers.js — far better prosody, at the cost of a one-time model
 * download and real compute per sentence.
 *
 * The interface is shaped by that second case: an engine can be unsupported, or
 * supported but not yet ready, and the UI has to be able to say which. A hosted
 * engine (OpenAI, ElevenLabs) would fit the same shape.
 *
 * It is also shaped by a difference the two engines cannot be made to hide.
 * `speechSynthesis` has native pause and resume, which are exact and free, but
 * it CANNOT SEEK AT ALL — there is no way to begin an utterance part-way
 * through. Kokoro synthesises `AudioBuffer`s we own, so its position is exact
 * and `start(when, offset)` seeks precisely. Rather than fake a uniform seek by
 * inventing one for the system engine, `seeksExactly` says which kind of engine
 * this is and the UI can tell the listener the truth.
 */

import { chunkIndexAt, cumulativeStarts, estimateChunkDurations } from "./chunk-timing";

export type SpeechEngineId = "system" | "kokoro";

export type SpeechEngineStatus =
  /** Usable right now. */
  | { state: "ready" }
  /** Usable, but a first use will pay for a download. */
  | { state: "idle"; message: string }
  /** `progress` is 0..1 across every file still being fetched. */
  | { state: "loading"; progress: number; message: string }
  | { state: "unsupported"; message: string }
  | { state: "error"; message: string };

export type SpeechVoiceOption = {
  /** The stable id persisted in preferences. */
  uri: string;
  /** Ready-to-render display string; engines differ too much to share a format. */
  label: string;
  isDefault: boolean;
};

export type SpeechUtteranceOptions = {
  /** "" selects the engine's own default voice. */
  voiceUri: string;
  rate: number;
  volume: number;
  /** Voice mode must never fall back to a remote browser speech service. */
  localOnly?: boolean;
  /**
   * Begin part-way in, for a message the listener already heard some of and is
   * coming back to after speaking something else.
   *
   * A COLD start, so it is approximate on both engines: nothing has been
   * measured or synthesised yet, so the engine can only estimate which chunk
   * second 42 falls in. Once playback is live, `seek` is exact on Kokoro.
   */
  startAtSeconds?: number;
};

export type SpeechPlaybackHooks = {
  /**
   * Fired when sound actually begins, which is not when `speak` is called.
   * Kokoro has to synthesise the first sentence first — a second or two warm,
   * far longer on a cold model download — and even the system synthesiser has
   * a beat of latency. Without this the UI can only show "playing" from the
   * moment of the click, which reads as a hang.
   */
  onStart?: () => void;
  onEnd?: () => void;
  onError?: (message: string) => void;
};

export type SpeechPlayback = {
  /** Idempotent; safe to call after the playback has already ended. */
  cancel: () => void;
  /** Idempotent. A paused playback holds its position indefinitely. */
  pause: () => void;
  /** Idempotent, and a no-op on a playback that was never paused. */
  resume: () => void;
  /** Absolute seconds from the start of the message. Clamped. */
  seek: (seconds: number) => void;
  /** `total` is null until the engine knows the whole message's length. */
  progress: () => { elapsed: number; total: number | null };
};

export type SpeechEngine = {
  readonly id: SpeechEngineId;
  /** False means `seek()` snaps to the nearest chunk boundary. */
  readonly seeksExactly: boolean;
  isSupported: () => boolean;
  status: () => SpeechEngineStatus;
  /** Fires on status and voice-list changes alike; both are async in practice. */
  subscribe: (listener: () => void) => () => void;
  listVoices: () => SpeechVoiceOption[];
  speak: (
    chunks: string[],
    options: SpeechUtteranceOptions,
    hooks?: SpeechPlaybackHooks,
  ) => SpeechPlayback;
};

/** For an engine that produced no sound at all: a handle that does nothing. */
export const SILENT_PLAYBACK: SpeechPlayback = {
  cancel: () => undefined,
  pause: () => undefined,
  resume: () => undefined,
  seek: () => undefined,
  progress: () => ({ elapsed: 0, total: 0 }),
};

/** Minimal listener set shared by both engines. */
export function createEmitter() {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit() {
      for (const listener of [...listeners]) listener();
    },
  };
}

function synthesis(): SpeechSynthesis | null {
  if (typeof window === "undefined") return null;
  try {
    return window.speechSynthesis ?? null;
  } catch {
    return null;
  }
}

// Chrome pauses synthesis roughly fifteen seconds into a run and never resumes
// on its own. Nudging it while it is genuinely speaking is inaudible and is the
// long-standing workaround; the interval only exists while something is queued.
const KEEP_ALIVE_MS = 10_000;

const READY: SpeechEngineStatus = { state: "ready" };
const NO_SYNTHESIS: SpeechEngineStatus = {
  state: "unsupported",
  message: "This browser has no speech synthesiser.",
};

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export const webSpeechEngine: SpeechEngine = {
  id: "system",

  // `speechSynthesis` cannot begin an utterance part-way through, so a seek is
  // a cancel-and-requeue from the chunk containing the target. That is a real
  // limitation of the platform, not a shortcut, and it is stated rather than
  // papered over.
  seeksExactly: false,

  isSupported: () => synthesis() !== null,

  status: () => (synthesis() ? READY : NO_SYNTHESIS),

  subscribe: (listener) => {
    const synth = synthesis();
    if (!synth) return () => undefined;
    // The voice list is the only thing that changes; Chrome populates it async.
    synth.addEventListener("voiceschanged", listener);
    return () => synth.removeEventListener("voiceschanged", listener);
  },

  listVoices: () => {
    const synth = synthesis();
    if (!synth) return [];
    return synth.getVoices().map((voice) => ({
      uri: voice.voiceURI,
      label: `${voice.name} (${voice.lang})`,
      isDefault: voice.default,
    }));
  },

  speak: (chunks, options, hooks) => {
    const synth = synthesis();
    if (!synth || chunks.length === 0) {
      hooks?.onEnd?.();
      return SILENT_PLAYBACK;
    }

    /** Cancelled or failed: the handle is dead and nothing revives it. */
    let settled = false;
    /**
     * Reached the end on its own. Distinct from `settled` because a finished
     * playback is still a usable handle — restart is the transport's leftmost
     * button, and it must not have to re-derive the chunks to work.
     */
    let ended = false;
    let keepAlive: ReturnType<typeof setInterval> | undefined;
    /**
     * Bumped on every cancel-and-requeue. Every utterance carries the
     * generation it belongs to, so callbacks from the queue we just discarded
     * cannot advance the position of the queue we just built — `cancel()`
     * delivers `error` and sometimes `end` to utterances we have already
     * abandoned, and browsers disagree about which.
     */
    let generation = 0;

    // Estimates first, replaced by measurement as each chunk completes. Every
    // chunk before the current one has therefore been measured, which is what
    // makes the reported position exact behind the playhead and an estimate
    // only ahead of it.
    const durations = estimateChunkDurations(chunks, options.rate);
    let starts = cumulativeStarts(durations);

    let index = chunkIndexAt(starts, options.startAtSeconds ?? 0);
    let chunkStartedAt: number | null = null;
    let paused = false;
    /** When the pause began, so the clock can be frozen and later shifted. */
    let pausedAt: number | null = null;

    const elapsedInChunk = (): number => {
      if (chunkStartedAt === null) return 0;
      const reference = paused && pausedAt !== null ? pausedAt : nowMs();
      // Clamped to the chunk's own length: an estimate that runs short must not
      // let the clock walk past the sentence that is still being spoken.
      return Math.min((reference - chunkStartedAt) / 1000, durations[index] ?? 0);
    };

    const progress = () => {
      // Never null: every chunk's text is known up front, so an estimated total
      // exists from the first frame. It sharpens as chunks are measured.
      const total = starts[starts.length - 1] ?? 0;
      if (ended) return { elapsed: total, total };
      return { elapsed: (starts[index] ?? 0) + elapsedInChunk(), total };
    };

    const stopKeepAlive = () => {
      if (keepAlive === undefined) return;
      clearInterval(keepAlive);
      keepAlive = undefined;
    };

    const finish = (error?: string) => {
      stopKeepAlive();
      if (settled || ended) return;
      chunkStartedAt = null;
      if (error) {
        settled = true;
        hooks?.onError?.(error);
      } else {
        ended = true;
        hooks?.onEnd?.();
      }
    };

    const voiceFor = () =>
      options.voiceUri
        ? (synth
            .getVoices()
            .find(
              (candidate) =>
                candidate.voiceURI === options.voiceUri &&
                (!options.localOnly || candidate.localService),
            ) ?? null)
        : null;

    const measureChunkEnd = (completed: number) => {
      if (chunkStartedAt === null) return;
      const measured = (nowMs() - chunkStartedAt) / 1000;
      // Guard the degenerate readings: a browser that fires `end` immediately
      // (a muted tab, a voice that failed to load) would otherwise collapse the
      // whole message's duration to nothing.
      if (measured > 0.05) {
        durations[completed] = measured;
        starts = cumulativeStarts(durations);
      }
    };

    /** Cancel whatever is queued and speak from `from` onwards. */
    const queueFrom = (from: number) => {
      if (settled) return;
      generation += 1;
      const mine = generation;
      ended = false;
      index = from;
      chunkStartedAt = null;
      synth.cancel();

      // Chrome drops an utterance queued in the same task as the cancel that
      // cleared the previous one, so hand the queue back a turn of the event
      // loop.
      setTimeout(() => {
        if (settled || generation !== mine) return;
        const voice = voiceFor();
        if (options.localOnly && !voice) {
          finish("The selected local system voice is unavailable.");
          return;
        }
        for (let position = from; position < chunks.length; position += 1) {
          const chunkIndex = position;
          const utterance = new SpeechSynthesisUtterance(chunks[chunkIndex]!);
          if (voice) {
            utterance.voice = voice;
            // Safari picks a default-language voice unless the utterance agrees
            // with the voice it was handed.
            utterance.lang = voice.lang;
          }
          utterance.rate = options.rate;
          utterance.volume = options.volume;
          utterance.onstart = () => {
            if (generation !== mine) return;
            index = chunkIndex;
            chunkStartedAt = nowMs();
            // A queue built while paused can still deliver `start` before the
            // pause lands. Freezing the clock at the same instant keeps the
            // reported position still, which is what "paused" has to mean.
            if (paused) pausedAt = chunkStartedAt;
            if (chunkIndex === from) hooks?.onStart?.();
          };
          utterance.onerror = (event) => {
            // `cancel()` surfaces as an error on every queued utterance; that is
            // us stopping playback, not a failure to report.
            if (event.error === "canceled" || event.error === "interrupted") return;
            if (generation !== mine) return;
            finish(event.error || "Speech synthesis failed.");
          };
          utterance.onend = () => {
            if (generation !== mine) return;
            measureChunkEnd(chunkIndex);
            if (chunkIndex === chunks.length - 1) finish();
          };
          synth.speak(utterance);
        }
        // `paused` is a property of the GLOBAL synthesiser, it is sticky, and
        // `cancel()` does not clear it. Anything that paused and went away —
        // an earlier playback, a previous mount, another surface — leaves every
        // later `speak()` queued into a paused engine: no sound, no `start`
        // event, and a caller left waiting on a first utterance that will never
        // begin. Clearing it here is what makes a fresh queue actually play,
        // and it heals a synthesiser some earlier bug already stranded.
        if (!paused) synth.resume();
        if (keepAlive === undefined) {
          keepAlive = setInterval(() => {
            if (synth.speaking && !synth.paused) synth.resume();
          }, KEEP_ALIVE_MS);
        }
      }, 0);
    };

    queueFrom(index);

    return {
      cancel: () => {
        generation += 1;
        stopKeepAlive();
        settled = true;
        chunkStartedAt = null;
        paused = false;
        synth.cancel();
        // Hand the synthesiser back unpaused. Cancelling a PAUSED playback —
        // Stop, switching to another reply, leaving the session — otherwise
        // leaves the global pause flag set behind us, and the next thing to
        // speak is mute for reasons that have nothing to do with it.
        synth.resume();
      },

      // Native, and therefore exact: the synthesiser stops mid-word and picks
      // up mid-word. This is the one thing the system engine does better than
      // the buffer-based one.
      pause: () => {
        if (settled || ended || paused) return;
        paused = true;
        pausedAt = nowMs();
        synth.pause();
      },

      resume: () => {
        if (settled || ended || !paused) return;
        // Shift the chunk's start forward by however long we were paused, so
        // the position picks up where it stopped instead of counting the pause
        // as time spoken.
        if (chunkStartedAt !== null && pausedAt !== null) chunkStartedAt += nowMs() - pausedAt;
        paused = false;
        pausedAt = null;
        synth.resume();
      },

      seek: (seconds) => {
        if (settled) return;
        const total = starts[starts.length - 1] ?? 0;
        const target = Math.min(Math.max(seconds, 0), total);
        let destination = chunkIndexAt(starts, target);
        // Chunks are about as long as one skip, so "forward fifteen seconds"
        // from the start of a sentence usually resolves to the sentence already
        // playing — and the control does nothing at all. A forward seek has to
        // move forward, so it advances at least one chunk.
        if (target > progress().elapsed && destination <= index) {
          destination = Math.min(index + 1, chunks.length - 1);
        }
        queueFrom(destination);
        // Seeking while paused must not start playing. A requeue always speaks,
        // so put the fresh queue straight back down — after the task that built
        // it, or there would be nothing there to pause.
        if (paused) {
          pausedAt = nowMs();
          setTimeout(() => synth.pause(), 0);
        }
      },

      progress,
    };
  },
};
