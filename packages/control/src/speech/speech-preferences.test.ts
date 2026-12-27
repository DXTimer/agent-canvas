import { expect, test } from "bun:test";

import {
  DEFAULT_SPEECH_PREFERENCES,
  MAX_SPEECH_RATE,
  MIN_SPEECH_RATE,
  normalizeSpeechPreferences,
  readSpeechPreferences,
  writeSpeechPreferences,
} from "./speech-preferences";

function memoryStorage(initial?: string) {
  const map = new Map<string, string>();
  if (initial !== undefined) map.set("agent-canvas:speech:v1", initial);
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => map.set(key, value),
  };
}

test("listening preferences default to silence and persist a patch at a time", () => {
  const storage = memoryStorage();

  expect(readSpeechPreferences(storage)).toEqual(DEFAULT_SPEECH_PREFERENCES);
  writeSpeechPreferences({ autoSpeak: true }, storage);
  writeSpeechPreferences({ rate: 1.4 }, storage);

  expect(readSpeechPreferences(storage)).toEqual({
    ...DEFAULT_SPEECH_PREFERENCES,
    autoSpeak: true,
    rate: 1.4,
  });
});

test("a rate outside the supported range is clamped rather than passed to the synthesiser", () => {
  expect(normalizeSpeechPreferences({ rate: 12 }).rate).toBe(MAX_SPEECH_RATE);
  expect(normalizeSpeechPreferences({ rate: 0 }).rate).toBe(MIN_SPEECH_RATE);
  expect(normalizeSpeechPreferences({ volume: 4 }).volume).toBe(1);
  expect(normalizeSpeechPreferences({ volume: -1 }).volume).toBe(0);
});

test("corrupt or hostile persisted state falls back to the defaults", () => {
  expect(readSpeechPreferences(memoryStorage("not json"))).toEqual(DEFAULT_SPEECH_PREFERENCES);
  expect(readSpeechPreferences(memoryStorage("null"))).toEqual(DEFAULT_SPEECH_PREFERENCES);
  expect(normalizeSpeechPreferences({ autoSpeak: "yes", voiceUri: 7, rate: "fast" })).toEqual(
    DEFAULT_SPEECH_PREFERENCES,
  );
});
