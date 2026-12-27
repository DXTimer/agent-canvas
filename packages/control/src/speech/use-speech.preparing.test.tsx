import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";

import {
  SILENT_PLAYBACK,
  type SpeechEngine,
  type SpeechPlaybackHooks,
  type SpeechUtteranceOptions,
} from "./speech-engine";
import { useSessionSpeech, voiceForEngine } from "./use-speech";
import { DEFAULT_SPEECH_PREFERENCES } from "./speech-preferences";

test("system fallback receives the system voice identifier, never a Kokoro vector name", () => {
  const preferences = {
    ...DEFAULT_SPEECH_PREFERENCES,
    engine: "kokoro" as const,
    kokoroVoice: "af_heart",
    voiceUri: "com.apple.voice.compact.en-US.Samantha",
  };
  expect(voiceForEngine(preferences)).toBe("af_heart");
  expect(voiceForEngine(preferences, "system")).toBe(preferences.voiceUri);
});

/**
 * A neural engine is silent between the click and the first sound. These tests
 * pin the state that tells those apart, because a UI that cannot distinguish
 * "warming up" from "playing" reports a working feature as a hang — which is
 * exactly how this surfaced.
 */
function fakeEngine(): SpeechEngine & { hooks: SpeechPlaybackHooks | undefined } {
  const engine = {
    hooks: undefined as SpeechPlaybackHooks | undefined,
    id: "kokoro" as const,
    seeksExactly: true,
    isSupported: () => true,
    status: () => ({ state: "ready" }) as const,
    subscribe: () => () => undefined,
    listVoices: () => [],
    speak: (_chunks: string[], _options: SpeechUtteranceOptions, hooks?: SpeechPlaybackHooks) => {
      engine.hooks = hooks;
      return SILENT_PLAYBACK;
    },
  };
  return engine;
}

/** Drive the hook outside React's renderer: render once, then act on the
 * controller the render captured. Enough to exercise the state machine. */
function harness(engine: SpeechEngine) {
  const captured: { current: ReturnType<typeof useSessionSpeech> | null } = { current: null };
  function Probe() {
    captured.current = useSessionSpeech("session-1", [], false, engine);
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return captured;
}

test("a controller starts silent and not preparing", () => {
  const captured = harness(fakeEngine());

  expect(captured.current?.speakingKey).toBeNull();
  expect(captured.current?.isPreparing).toBe(false);
});

test("the engine is handed an onStart hook, so the UI can wait for real sound", () => {
  const engine = fakeEngine();
  const captured = harness(engine);

  captured.current?.speak("session-1:0", "The tests pass.");

  expect(typeof engine.hooks?.onStart).toBe("function");
  expect(typeof engine.hooks?.onEnd).toBe("function");
  expect(typeof engine.hooks?.onError).toBe("function");
});

test("text with nothing speakable in it never reaches the engine", () => {
  const engine = fakeEngine();
  const captured = harness(engine);

  captured.current?.speak("session-1:0", "---");

  expect(engine.hooks).toBeUndefined();
});
