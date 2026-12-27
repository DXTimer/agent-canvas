import React from "react";
import { useVoiceFocus } from "./voice-focus";
import { holdDesktopActivity } from "../desktop-activity";

import { requestRendition, speechApi, type UsedRendition } from "../data/client-speech";
import type { SpeechRenditionRating } from "@agent-canvas/shared";
import type { TimelineEntry } from "../data/session-timeline-model";
import { pendingAutoSpeak } from "./auto-speak";
import { isPausedIn, isPreparingIn, reducePlayback, speakingKeyOf } from "./playback-state";
import { kokoroEngine } from "./kokoro-engine";
import { appleSpeechEngine } from "./apple-speech-engine";
import { isDesktop } from "../platform";
import {
  webSpeechEngine,
  type SpeechEngine,
  type SpeechEngineId,
  type SpeechEngineStatus,
  type SpeechPlayback,
  type SpeechVoiceOption,
} from "./speech-engine";
import { useSpeechPreferences, type SpeechPreferences } from "./speech-preferences";
import { utterancesForMessage } from "./speech-text";

/** How far ±  the skip buttons move. Long enough to clear a sentence. */
export const SKIP_SECONDS = 15;

export function speechEngineFor(id: SpeechEngineId): SpeechEngine {
  return id === "kokoro" ? kokoroEngine : isDesktop() ? appleSpeechEngine : webSpeechEngine;
}

/** The voice id that belongs to the chosen engine. The two catalogues are
 * disjoint, so handing one engine the other's id produces silence. */
export function voiceForEngine(
  preferences: SpeechPreferences,
  engine = preferences.engine,
): string {
  return engine === "kokoro" ? preferences.kokoroVoice : preferences.voiceUri;
}

export type PreparingReason = "voice" | "rewriting";

export type SpeechController = {
  /** False only once the browser has told us it has no synthesiser. */
  isSupported: boolean;
  /** Key of the message being read aloud, or null when silent. */
  speakingKey: string | null;
  /**
   * True while `speakingKey` is set but no sound has started yet — Kokoro is
   * still fetching its model or synthesising the first sentence, or the daemon
   * is rewriting the reply. The UI must distinguish this from playing, or a
   * slow start is indistinguishable from a broken one.
   */
  isPreparing: boolean;
  /**
   * WHY it is preparing. The two waits are nothing alike — a voice warming up
   * is a second or two, a daemon rewriting the reply is a model turn and can
   * be most of a minute — and a spinner that will not say which is
   * indistinguishable from a hang.
   */
  preparingReason: PreparingReason;
  isPaused: boolean;
  /** False means a seek lands on the nearest sentence rather than the second. */
  seeksExactly: boolean;
  /** Engine readiness, so a cold Kokoro download can explain itself in place. */
  engineStatus: SpeechEngineStatus;
  error: string | null;
  speak: (key: string, text: string) => void;
  stop: () => void;
  toggle: (key: string, text: string) => void;
  pause: () => void;
  resume: () => void;
  /** Relative move in seconds; the engine clamps. */
  skip: (seconds: number) => void;
  restart: () => void;
  /**
   * The live playhead, read straight from the engine's own clock. A function
   * rather than state: at four samples a second it would re-render the whole
   * timeline, so the transport polls it and only the transport repaints.
   */
  progress: () => { elapsed: number; total: number | null };
  /** Set when the message being spoken is an AI rendition, so it can be rated. */
  renditionId: string | null;
  rating: SpeechRenditionRating | null;
  rate: (rating: SpeechRenditionRating | null) => void;
};

export const SILENT_CONTROLLER: SpeechController = {
  isSupported: false,
  speakingKey: null,
  isPreparing: false,
  preparingReason: "voice",
  isPaused: false,
  seeksExactly: false,
  engineStatus: { state: "ready" },
  error: null,
  speak: () => undefined,
  stop: () => undefined,
  toggle: () => undefined,
  pause: () => undefined,
  resume: () => undefined,
  skip: () => undefined,
  restart: () => undefined,
  progress: () => ({ elapsed: 0, total: null }),
  renditionId: null,
  rating: null,
  rate: () => undefined,
};

/** Rendering surfaces reach the one player through context: a session reads a
 * single reply at a time, so the state belongs above the message rows. */
export const SpeechContext = React.createContext<SpeechController>(SILENT_CONTROLLER);

export function useSpeech(): SpeechController {
  return React.useContext(SpeechContext);
}

export function messageSpeechKey(sessionId: string, index: number | string): string {
  return `${sessionId}:${index}`;
}

/**
 * The whole speech surface for one session: a manual player plus the auto-speak
 * loop that feeds it. Engine is injectable so tests drive it without a browser.
 */
export function useSessionSpeech(
  sessionId: string,
  entries: readonly TimelineEntry[],
  activeTurn: boolean,
  engineOverride?: SpeechEngine,
): SpeechController {
  const [preferences] = useSpeechPreferences();
  const voiceFocused = useVoiceFocus();
  const engine = engineOverride ?? speechEngineFor(preferences.engine);
  // Optimistic: assume a synthesiser until the browser says otherwise, so the
  // control renders on first paint instead of popping in after mount. Every
  // browser this app targets has one.
  const [isSupported, setIsSupported] = React.useState(true);
  // One reducer rather than several useState values: the phase, the key and the
  // resume point change together, and splitting them is what produced a spinner
  // that never cleared.
  const [playback, dispatch] = React.useReducer(reducePlayback, null);
  const speakingKey = speakingKeyOf(playback);
  const isPreparing = isPreparingIn(playback);
  const isPaused = isPausedIn(playback);
  const [error, setError] = React.useState<string | null>(null);
  const [preparingReason, setPreparingReason] = React.useState<PreparingReason>("voice");
  const [rendition, setRendition] = React.useState<{
    key: string;
    id: string;
    rating: SpeechRenditionRating | null;
  } | null>(null);
  const engineStatus = useSpeechEngineStatus(engine);
  const playbackRef = React.useRef<SpeechPlayback | null>(null);
  /**
   * Where each message got to. THE point of the whole transport: coming back to
   * a reply you half heard has to continue it, not read it again from the top.
   * Keyed by message, so switching between two replies remembers both.
   */
  const positionsRef = React.useRef(new Map<string, number>());
  /** Bumped on every new request, so a slow rendition cannot speak over a newer one. */
  const requestRef = React.useRef(0);
  /**
   * What the live handle is playing, and from where.
   *
   * `startAt` is what makes restart honest. A playback that began at zero can
   * restart by seeking to zero, which costs nothing. One that COLD-RESUMED from
   * the middle has no audio before its own starting point, so restarting it
   * means speaking the message again from the top.
   */
  const activeRef = React.useRef<{ key: string; text: string; startAt: number } | null>(null);

  React.useEffect(() => {
    setIsSupported(engine.isSupported());
  }, [engine]);

  /** Snapshot where the current playback got to, before we disturb it. */
  const commitPosition = React.useCallback(() => {
    const key = speakingKey;
    const handle = playbackRef.current;
    if (!key || !handle) return;
    positionsRef.current.set(key, handle.progress().elapsed);
  }, [speakingKey]);

  const stop = React.useCallback(() => {
    commitPosition();
    requestRef.current += 1;
    playbackRef.current?.cancel();
    playbackRef.current = null;
    dispatch({ type: "stopped" });
  }, [commitPosition]);

  const speak = React.useCallback(
    (key: string, text: string) => {
      if (voiceFocused) return;
      // Already holding a live handle for this message: resuming it is exact on
      // both engines and, on Kokoro, free — the audio is still in memory.
      if (speakingKey === key && playbackRef.current && isPaused) {
        playbackRef.current.resume();
        dispatch({ type: "resumed", key });
        return;
      }

      commitPosition();
      const startAtSeconds = positionsRef.current.get(key) ?? 0;
      playbackRef.current?.cancel();
      playbackRef.current = null;
      setError(null);
      requestRef.current += 1;
      const request = requestRef.current;
      dispatch({ type: "request", key, positionSeconds: startAtSeconds });
      if (key !== rendition?.key) setRendition(null);
      activeRef.current = { key, text, startAt: startAtSeconds };

      const begin = (spoken: string, used: UsedRendition | null, viaEngine = engine) => {
        // A newer request landed while the rewriter was working. Dropping this
        // one is the whole reason `requestRef` exists.
        if (requestRef.current !== request) return;
        setPreparingReason("voice");
        const chunks = utterancesForMessage(spoken);
        if (chunks.length === 0) {
          dispatch({ type: "stopped" });
          return;
        }
        // Set unconditionally, including to null. A fallback playback — the
        // daemon was unreachable, or the rewriter failed — must not leave the
        // thumbs from a previous rendition on screen, offering to rate
        // something that is not what is being spoken.
        setRendition(used ? { key, id: used.renditionId, rating: used.rating } : null);
        playbackRef.current = viaEngine.speak(
          chunks,
          {
            voiceUri: voiceForEngine(preferences, viaEngine.id),
            rate: preferences.rate,
            volume: preferences.volume,
            ...(startAtSeconds > 0 ? { startAtSeconds } : {}),
          },
          {
            // The reducer drops any of these that belong to a playback the user
            // has already replaced, so a stale callback cannot disturb the
            // current one.
            onStart: () => dispatch({ type: "started", key }),
            onEnd: () => {
              // The handle is deliberately NOT cleared: a finished playback is
              // still restartable, and on Kokoro restarting it costs nothing
              // because the audio is already synthesised.
              positionsRef.current.delete(key);
              dispatch({ type: "finished", key });
            },
            onError: (message) => {
              playbackRef.current = null;
              // The neural engine is an upgrade, not a dependency. It runs
              // third-party WebAssembly that some browsers cannot initialise at
              // all, and when it fails the listener wanted the reply read —
              // not an explanation of why it was not. So fall back to the
              // platform's system synthesiser and keep the error visible.
              const systemEngine = speechEngineFor("system");
              if (viaEngine.id !== systemEngine.id && systemEngine.isSupported()) {
                setError(message);
                begin(spoken, used, systemEngine);
                return;
              }
              setError(message);
              dispatch({ type: "finished", key });
            },
          },
        );
      };

      if (!preferences.rewriteForListening || !sessionId) {
        begin(text, null);
        return;
      }
      setPreparingReason("rewriting");
      // The rendition never blocks speech: any failure, and any wait past the
      // client's own ceiling, resolves to null and the local transform speaks.
      void requestRendition(sessionId, text).then((result) => {
        if (requestRef.current !== request) return;
        begin(result?.spokenText ?? text, result);
      });
    },
    [
      commitPosition,
      engine,
      isPaused,
      preferences,
      rendition?.key,
      sessionId,
      speakingKey,
      voiceFocused,
    ],
  );

  const pause = React.useCallback(() => {
    const handle = playbackRef.current;
    // Only pause what is actually making sound. The reducer refuses to mark a
    // still-preparing playback paused, and pausing the engine anyway would let
    // the two disagree: the engine stops, the UI keeps saying "preparing", and
    // nothing ever clears it.
    if (!handle || !speakingKey || isPaused || isPreparing) return;
    handle.pause();
    positionsRef.current.set(speakingKey, handle.progress().elapsed);
    dispatch({ type: "paused", key: speakingKey, positionSeconds: handle.progress().elapsed });
  }, [isPaused, isPreparing, speakingKey]);

  const resume = React.useCallback(() => {
    const handle = playbackRef.current;
    if (!handle || !speakingKey) return;
    handle.resume();
    dispatch({ type: "resumed", key: speakingKey });
  }, [speakingKey]);

  const skip = React.useCallback(
    (seconds: number) => {
      const handle = playbackRef.current;
      if (!handle || !speakingKey) return;
      const target = Math.max(0, handle.progress().elapsed + seconds);
      handle.seek(target);
      const landed = handle.progress().elapsed;
      positionsRef.current.set(speakingKey, landed);
      dispatch({ type: "seeked", key: speakingKey, positionSeconds: landed });
    },
    [speakingKey],
  );

  const restart = React.useCallback(() => {
    const handle = playbackRef.current;
    const active = activeRef.current;
    if (!handle || !speakingKey || !active) return;
    positionsRef.current.delete(speakingKey);
    if (active.startAt > 0) {
      // Nothing before `startAt` was ever synthesised, so there is nothing to
      // rewind into. Speak it again from the beginning.
      speak(speakingKey, active.text);
      return;
    }
    handle.seek(0);
    handle.resume();
    dispatch({ type: "restarted", key: speakingKey });
  }, [speak, speakingKey]);

  const progress = React.useCallback(
    () => playbackRef.current?.progress() ?? { elapsed: 0, total: null },
    [],
  );

  const rate = React.useCallback(
    (next: SpeechRenditionRating | null) => {
      const current = rendition;
      if (!current) return;
      // Optimistic, and never rolled back on failure: a thumb is a hint for a
      // later review pass, and popping it back would be a worse lie than a
      // rating the daemon did not store.
      const resolved = current.rating === next ? null : next;
      setRendition({ ...current, rating: resolved });
      void speechApi.rateRendition(current.id, resolved).catch(() => undefined);
    },
    [rendition],
  );

  const toggle = React.useCallback(
    (key: string, text: string) => {
      if (speakingKey === key && !isPaused) stop();
      else speak(key, text);
    },
    [isPaused, speak, speakingKey, stop],
  );

  // Auto-speak. The cursor records how far down the timeline we have looked, so
  // opening a session (or switching auto-speak on) never reads the backlog back.
  const cursorRef = React.useRef({ sessionId: "", index: 0 });
  const queueRef = React.useRef<{ key: string; text: string }[]>([]);
  const wasAutoSpeakingRef = React.useRef(false);
  React.useEffect(() => {
    if (voiceFocused) stop();
  }, [voiceFocused, stop]);
  const autoSpeak = preferences.autoSpeak && isSupported && !voiceFocused;
  React.useEffect(() => {
    if (autoSpeak || speakingKey !== null) return holdDesktopActivity();
  }, [autoSpeak, speakingKey]);
  const previousTimeline = React.useRef({ sessionId, firstId: entries[0]?.id });
  React.useLayoutEffect(() => {
    const previous = previousTimeline.current;
    if (
      previous.sessionId === sessionId &&
      previous.firstId &&
      previous.firstId !== entries[0]?.id
    ) {
      const prepended = entries.findIndex((entry) => entry.id === previous.firstId);
      if (prepended > 0) cursorRef.current.index += prepended;
    }
    previousTimeline.current = { sessionId, firstId: entries[0]?.id };
  }, [entries, sessionId]);

  React.useEffect(() => {
    const sessionChanged = cursorRef.current.sessionId !== sessionId;
    // Switching auto-speak on has to snap the cursor too. The cursor stops
    // advancing while the setting is off, so without this the toggle would read
    // back every reply that arrived in the meantime.
    const justEnabled = autoSpeak && !wasAutoSpeakingRef.current;
    wasAutoSpeakingRef.current = autoSpeak;
    if (!sessionChanged && !justEnabled) return;
    cursorRef.current = { sessionId, index: entries.length };
    queueRef.current = [];
  }, [autoSpeak, entries, sessionId]);

  React.useEffect(() => {
    if (!autoSpeak || cursorRef.current.sessionId !== sessionId) return;
    const { speak: settled, nextIndex } = pendingAutoSpeak(
      entries,
      activeTurn,
      cursorRef.current.index,
    );
    cursorRef.current = { sessionId, index: nextIndex };
    if (settled.length > 0) {
      // Buffer rather than interrupt: the cursor always advances, so a reply is
      // never read twice, and Stop drains the buffer instead of being undone by
      // the next render.
      queueRef.current.push({
        key: messageSpeechKey(
          sessionId,
          entries[settled[settled.length - 1].index]?.id ?? settled[settled.length - 1].index,
        ),
        text: settled.map((item) => item.text).join("\n\n"),
      });
    }
    if (speakingKey === null && queueRef.current.length > 0) {
      const pending = queueRef.current;
      queueRef.current = [];
      speak(pending[pending.length - 1].key, pending.map((item) => item.text).join("\n\n"));
    }
  }, [activeTurn, autoSpeak, entries, sessionId, speak, speakingKey]);

  // Leaving the session, or the view, must not leave a voice talking.
  React.useEffect(() => {
    return () => {
      playbackRef.current?.cancel();
      playbackRef.current = null;
      queueRef.current = [];
      positionsRef.current.clear();
    };
  }, [sessionId]);

  return {
    isSupported,
    speakingKey,
    isPreparing,
    preparingReason,
    isPaused,
    seeksExactly: engine.seeksExactly,
    engineStatus,
    error,
    speak,
    stop,
    toggle,
    pause,
    resume,
    skip,
    restart,
    progress,
    renditionId: rendition?.key === speakingKey ? (rendition?.id ?? null) : null,
    rating: rendition?.key === speakingKey ? (rendition?.rating ?? null) : null,
    rate,
  };
}

/** Voices for the settings selector. Chrome populates its list asynchronously,
 * so a first read that comes back empty is normal and the subscription fills it
 * in; Kokoro's list is static and arrives on the first read. */
export function useSpeechVoices(engine: SpeechEngine): SpeechVoiceOption[] {
  const [voices, setVoices] = React.useState<SpeechVoiceOption[]>([]);

  React.useEffect(() => {
    const refresh = () => setVoices(engine.listVoices());
    refresh();
    return engine.subscribe(refresh);
  }, [engine]);

  return voices;
}

/** Live engine readiness — for Kokoro this is the model download. */
export function useSpeechEngineStatus(engine: SpeechEngine): SpeechEngineStatus {
  const [status, setStatus] = React.useState<SpeechEngineStatus>(() => engine.status());

  React.useEffect(() => {
    const refresh = () => setStatus(engine.status());
    refresh();
    return engine.subscribe(refresh);
  }, [engine]);

  return status;
}

/**
 * Poll the engine's clock for a transport that is on screen.
 *
 * Deliberately confined to the transport component. Hoisting it into the
 * controller would put a value that changes four times a second into the
 * context every message row reads, and repaint the whole timeline for it.
 */
export function usePlaybackProgress(
  speech: SpeechController,
  isActive: boolean,
): { elapsed: number; total: number | null } {
  const [value, setValue] = React.useState<{ elapsed: number; total: number | null }>({
    elapsed: 0,
    total: null,
  });

  // Depends on `progress` (a stable callback), never on the controller object:
  // that changes identity every render, and the interval would be torn down and
  // rebuilt on each one.
  const { progress } = speech;
  React.useEffect(() => {
    if (!isActive) return;
    const sample = () => setValue(progress());
    sample();
    const timer = setInterval(sample, 250);
    return () => clearInterval(timer);
  }, [isActive, progress]);

  return value;
}
