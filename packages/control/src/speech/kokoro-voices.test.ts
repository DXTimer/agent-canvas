import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { DEFAULT_KOKORO_VOICE, KOKORO_VOICES, kokoroVoiceLabel } from "./kokoro-voices";

/**
 * Our catalogue is hand-held so that rendering a dropdown does not drag in
 * Transformers.js and the ONNX runtime. That trade is only safe while the two
 * lists agree, so read the ids straight out of the installed package's type
 * declarations — the one artefact that names every voice without importing the
 * bundle.
 */
function packageVoiceIds(): string[] {
  const require = createRequire(import.meta.url);
  const packageRoot = dirname(require.resolve("kokoro-js/package.json"));
  const declarations = readFileSync(join(packageRoot, "types/voices.d.ts"), "utf8");
  return [...declarations.matchAll(/^ {4}([a-z]{2}_[a-z]+):/gm)].map((match) => match[1]);
}

test("the catalogue matches the voices the installed kokoro-js actually ships", () => {
  const ours = KOKORO_VOICES.map((voice) => voice.id).sort();
  const theirs = packageVoiceIds().sort();

  expect(theirs.length).toBeGreaterThan(0);
  expect(ours).toEqual(theirs);
});

test("voice ids are unique and the default is one of them", () => {
  const ids = KOKORO_VOICES.map((voice) => voice.id);

  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toContain(DEFAULT_KOKORO_VOICE);
});

test("the catalogue is ordered best-graded first, so the top of the list is the one to pick", () => {
  expect(KOKORO_VOICES[0].id).toBe(DEFAULT_KOKORO_VOICE);
  expect(KOKORO_VOICES[0].grade).toBe("A");
});

test("a voice label carries the accent, gender, and grade a listener chooses on", () => {
  expect(kokoroVoiceLabel(KOKORO_VOICES[0])).toBe("Heart — American female · A");
});
