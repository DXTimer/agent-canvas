import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { platform, type NativeSpeechEvent } from "../platform";
import { appleSpeechEngine } from "./apple-speech-engine";

const options = { voiceUri: "", rate: 1, volume: 1 };
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
afterEach(() => mock.restore());

// Contract coverage only. Real AVSpeechSynthesizer acceptance is recorded separately.
function bridge() {
  const listeners = new Set<(event: NativeSpeechEvent) => void>();
  const speak = spyOn(platform.speech, "speak").mockResolvedValue();
  const control = spyOn(platform.speech, "control").mockResolvedValue();
  spyOn(platform.speech, "listen").mockImplementation(async (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  return {
    speak,
    control,
    listeners,
    emit: (event: NativeSpeechEvent) => {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

test("native chunks advance only on their own completion; replay and cancellation retain ownership", async () => {
  const native = bridge();
  const ended = mock();
  const playback = appleSpeechEngine.speak(["First sentence.", "Second sentence."], options, {
    onEnd: ended,
  });
  await tick();
  const first = native.speak.mock.calls[0]![0].id;
  native.emit({ id: first, kind: "start" });
  native.emit({ id: first, kind: "end" });
  await tick();
  const second = native.speak.mock.calls[1]![0].id;
  expect(second).not.toBe(first);
  native.emit({ id: first, kind: "end" });
  expect(ended).not.toHaveBeenCalled();
  native.emit({ id: second, kind: "start" });
  playback.pause();
  playback.resume();
  await tick();
  expect(native.control.mock.calls).toContainEqual([second, "pause"]);
  expect(native.control.mock.calls).toContainEqual([second, "resume"]);
  native.emit({ id: second, kind: "end" });
  expect(ended).toHaveBeenCalledTimes(1);
  expect(native.listeners.size).toBe(0);
  playback.resume();
  await tick();
  expect(native.speak.mock.calls.at(-1)![0].text).toBe("First sentence.");
  playback.cancel();
  await tick();
  expect(native.listeners.size).toBe(0);
  expect(native.control.mock.calls.at(-1)).toEqual([
    native.speak.mock.calls.at(-1)![0].id,
    "cancel",
  ]);
});

test("cancelling while the native event listener is registering never starts stale speech", async () => {
  const native = bridge();
  let registered!: (off: () => void) => void;
  spyOn(platform.speech, "listen").mockImplementation(
    () =>
      new Promise((resolve) => {
        registered = resolve;
      }),
  );
  const off = mock();
  const playback = appleSpeechEngine.speak(["Cancelled before playback."], options);
  playback.cancel();
  registered(off);
  await tick();
  expect(native.speak).not.toHaveBeenCalled();
  expect(off).toHaveBeenCalledTimes(1);
});

test("seeking while paused pauses the replacement native utterance and ignores stale callbacks", async () => {
  const native = bridge();
  const playback = appleSpeechEngine.speak(["One.", "Two.", "Three."], options);
  await tick();
  const first = native.speak.mock.calls[0]![0].id;
  native.emit({ id: first, kind: "start" });
  playback.pause();
  playback.seek(100);
  await tick();
  const next = native.speak.mock.calls.at(-1)![0].id;
  native.emit({ id: first, kind: "cancel" });
  native.emit({ id: next, kind: "start" });
  await tick();
  expect(native.control.mock.calls).toContainEqual([next, "pause"]);
  playback.cancel();
  await tick();
});
