import { isDesktop, platform } from "../platform";
import { chunkIndexAt, cumulativeStarts, estimateChunkDurations } from "./chunk-timing";
import {
  createEmitter,
  SILENT_PLAYBACK,
  type SpeechEngine,
  type SpeechEngineStatus,
  type SpeechVoiceOption,
} from "./speech-engine";

const emitter = createEmitter();
let voices: SpeechVoiceOption[] = [];
let status: SpeechEngineStatus = { state: "ready" };
let refresh: Promise<void> | null = null;
function refreshVoices() {
  refresh ??= platform.speech
    .voices()
    .then((value) => {
      voices = value;
      status = { state: "ready" };
    })
    .catch((error: unknown) => {
      status = { state: "error", message: String(error) };
    })
    .finally(() => {
      refresh = null;
      emitter.emit();
    });
}
// Serialize native mutations, including cancellation from a previous reply.
let commandQueue = Promise.resolve();
function enqueue(action: () => Promise<void>) {
  const pending = commandQueue.then(action);
  commandQueue = pending.catch(() => undefined);
  return pending;
}

export const appleSpeechEngine: SpeechEngine = {
  id: "system",
  seeksExactly: false,
  isSupported: isDesktop,
  status: () => status,
  listVoices: () => voices,
  subscribe: (listener) => {
    const off = emitter.subscribe(listener);
    refreshVoices();
    window.addEventListener("focus", refreshVoices);
    return () => {
      off();
      window.removeEventListener("focus", refreshVoices);
    };
  },
  speak(chunks, options, hooks) {
    if (!chunks.length) {
      hooks?.onEnd?.();
      return SILENT_PLAYBACK;
    }
    const durations = estimateChunkDurations(chunks, options.rate);
    let starts = cumulativeStarts(durations);
    let index = chunkIndexAt(starts, options.startAtSeconds ?? 0);
    let id = "";
    let dead = false;
    let ended = false;
    let paused = false;
    let startedAt: number | null = null;
    let pausedAt: number | null = null;
    let off: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    const elapsed = () =>
      startedAt === null ? 0 : Math.max(0, ((pausedAt ?? performance.now()) - startedAt) / 1000);
    const progress = () => ({
      elapsed: ended ? starts.at(-1)! : starts[index]! + Math.min(elapsed(), durations[index]!),
      total: starts.at(-1)!,
    });
    const clearTimer = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    const cancelNative = (target: string) =>
      target ? enqueue(() => platform.speech.control(target, "cancel")) : Promise.resolve();
    const fail = (error: unknown) => {
      if (dead) return;
      dead = true;
      clearTimer();
      off?.();
      off = undefined;
      void cancelNative(id).catch(() => undefined);
      hooks?.onError?.(String(error));
    };
    const queueFrom = (destination: number) => {
      if (dead) return;
      const mine = ++generation;
      const previous = id;
      id = crypto.randomUUID();
      const requestId = id;
      index = destination;
      ended = false;
      startedAt = null;
      pausedAt = null;
      clearTimer();
      off?.();
      off = undefined;
      void cancelNative(previous).catch(fail);
      void platform.speech
        .listen((event) => {
          if (dead || mine !== generation || event.id !== requestId) return;
          if (event.kind === "start") {
            clearTimer();
            startedAt = performance.now();
            if (paused) {
              pausedAt = startedAt;
              void enqueue(() => platform.speech.control(requestId, "pause")).catch(fail);
            }
            hooks?.onStart?.();
          } else if (event.kind === "end") {
            const measured = elapsed();
            if (measured > 0.05) {
              durations[index] = measured;
              starts = cumulativeStarts(durations);
            }
            clearTimer();
            off?.();
            off = undefined;
            if (index + 1 < chunks.length) queueFrom(index + 1);
            else {
              ended = true;
              startedAt = null;
              hooks?.onEnd?.();
            }
          } else if (event.kind === "cancel") fail("Apple speech was interrupted.");
        })
        .then((unsubscribe) => {
          if (dead || mine !== generation) {
            unsubscribe();
            return;
          }
          off = unsubscribe;
          timer = setTimeout(
            () => fail("Apple speech did not start. Try another installed voice."),
            15_000,
          );
          return enqueue(async () => {
            if (dead || mine !== generation) return;
            await platform.speech.speak({
              id: requestId,
              text: chunks[destination]!,
              voice: options.voiceUri,
              rate: options.rate,
              volume: options.volume,
            });
          });
        })
        .catch(fail);
    };
    queueFrom(index);
    return {
      cancel() {
        if (dead) return;
        dead = true;
        generation++;
        clearTimer();
        off?.();
        off = undefined;
        void cancelNative(id).catch(() => undefined);
      },
      pause() {
        if (dead || ended || paused) return;
        paused = true;
        pausedAt = performance.now();
        const target = id;
        void enqueue(() => platform.speech.control(target, "pause")).catch(fail);
      },
      resume() {
        if (dead) return;
        if (ended) {
          paused = false;
          queueFrom(0);
          return;
        }
        if (!paused) return;
        if (startedAt !== null && pausedAt !== null) startedAt += performance.now() - pausedAt;
        paused = false;
        pausedAt = null;
        const target = id;
        void enqueue(() => platform.speech.control(target, "resume")).catch(fail);
      },
      seek(seconds) {
        if (dead) return;
        const target = Math.min(Math.max(seconds, 0), starts.at(-1)!);
        let destination = chunkIndexAt(starts, target);
        if (target > progress().elapsed && destination <= index)
          destination = Math.min(index + 1, chunks.length - 1);
        queueFrom(destination);
      },
      progress,
    };
  },
};
