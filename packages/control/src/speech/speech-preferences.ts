import React from "react";

import { DEFAULT_KOKORO_VOICE } from "./kokoro-voices";
import type { SpeechEngineId } from "./speech-engine";

/**
 * Listening preferences, persisted per browser the same way appearance and
 * terminal zoom are: localStorage plus a window event so every mounted surface
 * re-reads at once. Nothing here reaches the daemon — a voice choice is a
 * property of the machine doing the speaking, not of the fleet.
 */

const STORAGE_KEY = "agent-canvas:speech:v1";
const CHANGE_EVENT = "agent-canvas:speech-change";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

export type SpeechPreferences = {
  /** Speak each assistant reply as it settles, without asking. */
  autoSpeak: boolean;
  /**
   * Have the daemon rewrite a reply into spoken language before reading it.
   *
   * Off by default, and it has to be: it spends subscription budget and starts
   * an agent turn, neither of which anyone should discover by pressing play.
   */
  rewriteForListening: boolean;
  engine: SpeechEngineId;
  /** `SpeechSynthesisVoice.voiceURI`, or "" for the platform default. */
  voiceUri: string;
  /** Kokoro voice id. Kept separate: the two catalogues share no ids, so one
   * field would silently blank the other engine's choice on every switch. */
  kokoroVoice: string;
  rate: number;
  volume: number;
};

export const DEFAULT_SPEECH_PREFERENCES: SpeechPreferences = {
  autoSpeak: false,
  rewriteForListening: false,
  // The built-in synthesiser is the default because it speaks instantly and
  // downloads nothing. Kokoro is the upgrade you opt into.
  engine: "system",
  voiceUri: "",
  kokoroVoice: DEFAULT_KOKORO_VOICE,
  rate: 1,
  volume: 1,
};

export const MIN_SPEECH_RATE = 0.5;
export const MAX_SPEECH_RATE = 2;
export const SPEECH_RATE_STEP = 0.1;

function resolveStorage(explicit?: StorageLike | null): StorageLike | null {
  if (explicit !== undefined) return explicit;
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function normalizeSpeechPreferences(value: unknown): SpeechPreferences {
  if (!value || typeof value !== "object") return { ...DEFAULT_SPEECH_PREFERENCES };
  const parsed = value as Partial<SpeechPreferences>;
  return {
    autoSpeak: parsed.autoSpeak === true,
    rewriteForListening: parsed.rewriteForListening === true,
    engine: parsed.engine === "kokoro" ? "kokoro" : "system",
    voiceUri: typeof parsed.voiceUri === "string" ? parsed.voiceUri : "",
    kokoroVoice:
      typeof parsed.kokoroVoice === "string" && parsed.kokoroVoice
        ? parsed.kokoroVoice
        : DEFAULT_KOKORO_VOICE,
    rate: clamp(parsed.rate, MIN_SPEECH_RATE, MAX_SPEECH_RATE, DEFAULT_SPEECH_PREFERENCES.rate),
    volume: clamp(parsed.volume, 0, 1, DEFAULT_SPEECH_PREFERENCES.volume),
  };
}

export function readSpeechPreferences(storage?: StorageLike | null): SpeechPreferences {
  const resolved = resolveStorage(storage);
  if (!resolved) return { ...DEFAULT_SPEECH_PREFERENCES };
  try {
    const raw = resolved.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SPEECH_PREFERENCES };
    return normalizeSpeechPreferences(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_SPEECH_PREFERENCES };
  }
}

export function writeSpeechPreferences(
  patch: Partial<SpeechPreferences>,
  storage?: StorageLike | null,
): SpeechPreferences {
  const resolved = resolveStorage(storage);
  const next = normalizeSpeechPreferences({ ...readSpeechPreferences(resolved), ...patch });
  try {
    resolved?.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Listening preferences are best-effort, exactly like appearance.
  }
  if (storage === undefined && typeof window !== "undefined") {
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }
  return next;
}

function subscribe(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener(CHANGE_EVENT, onStoreChange);
  window.addEventListener("storage", onStoreChange);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onStoreChange);
    window.removeEventListener("storage", onStoreChange);
  };
}

export function useSpeechPreferences(): [
  SpeechPreferences,
  (patch: Partial<SpeechPreferences>) => void,
] {
  // useSyncExternalStore caches by reference, so the snapshot has to be a stable
  // object: re-reading localStorage on every render would hand React a fresh
  // object each time and loop. Re-read only when a change event fires.
  const cache = React.useRef<{ raw: string; value: SpeechPreferences } | null>(null);
  const snapshot = React.useCallback(() => {
    const value = readSpeechPreferences();
    const raw = JSON.stringify(value);
    if (!cache.current || cache.current.raw !== raw) cache.current = { raw, value };
    return cache.current.value;
  }, []);
  const preferences = React.useSyncExternalStore(
    subscribe,
    snapshot,
    () => DEFAULT_SPEECH_PREFERENCES,
  );
  const update = React.useCallback((patch: Partial<SpeechPreferences>) => {
    writeSpeechPreferences(patch);
  }, []);
  return [preferences, update];
}
