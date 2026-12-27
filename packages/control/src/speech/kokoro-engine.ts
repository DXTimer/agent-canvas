import { IdleResource } from "./idle-resource";
import {
  createEmitter,
  SILENT_PLAYBACK,
  type SpeechEngine,
  type SpeechEngineStatus,
  type SpeechPlayback,
} from "./speech-engine";
import { chunkIndexAt, cumulativeStarts, estimateChunkDurations } from "./chunk-timing";
import { DEFAULT_KOKORO_VOICE, KOKORO_VOICES, kokoroVoiceLabel } from "./kokoro-voices";
import { isDesktop } from "../platform";
import { ensureStreamIteration } from "./stream-iteration";

/**
 * Kokoro-82M, running in this browser through Transformers.js.
 *
 * Inference is local — no reply text is sent anywhere — but "local" is worth
 * stating precisely: on a cold cache the browser fetches the ONNX weights and
 * voice vectors from Hugging Face. Desktop stores pinned, verified assets in
 * Application Support; browsers use Cache Storage. The ONNX runtime ships
 * with the frontend. Desktop does not rely on browser cache for offline use.
 *
 * The cost is that download plus real compute per sentence, which is why this
 * engine reports a lifecycle the built-in synthesiser does not have.
 *
 * Because we own the samples, this engine is also the one that can seek
 * exactly. The synthesised buffers for the message being played are RETAINED —
 * roughly 3.8 MB for forty seconds of 24 kHz mono — which is what makes pause,
 * scrub and restart cost nothing rather than re-synthesising. They are released
 * when the playback is cancelled, which is what happens the moment a different
 * message is spoken.
 */

const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";

// The pairings the Kokoro authors recommend. WebGPU runs full precision
// comfortably and is several times faster; WASM would be painful at fp32, so it
// takes the 8-bit weights — a quarter of the download and audibly close.
const DEVICE_PLAN = {
  webgpu: { dtype: "fp32", download: "about 330 MB" },
  wasm: { dtype: "q8", download: "about 90 MB" },
} as const;

const UNKNOWN_DEVICE_MESSAGE = "Downloads the model the first time it speaks.";

/**
 * How long the engine may go WITHOUT VISIBLE PROGRESS before a playback gives
 * up on it.
 *
 * Bounded by progress rather than by wall clock on purpose: a cold model
 * download legitimately takes minutes, and any fixed deadline long enough to
 * survive one is far too long to sit through when nothing is happening at all.
 * Every status change — each download tick, each state transition — resets it.
 */
const STALL_TIMEOUT_MS = 40_000;

const STALL_MESSAGE =
  "Kokoro stopped responding before playback. Try again or select a system voice in Settings.";

function idleMessage(device: keyof typeof DEVICE_PLAN | null): string {
  if (!device) return UNKNOWN_DEVICE_MESSAGE;
  const plan = DEVICE_PLAN[device];
  const label = device === "webgpu" ? "WebGPU" : "WebAssembly";
  return isDesktop()
    ? `Runs on ${label}. Downloads ${plan.download} into Application Support, then loads from disk.`
    : `Runs on ${label}. Downloads ${plan.download} the first time it speaks, then uses the browser cache.`;
}

type KokoroModule = typeof import("kokoro-js");
type KokoroTts = Awaited<ReturnType<KokoroModule["KokoroTTS"]["from_pretrained"]>> & {
  prepareVoice?: (voice: string) => Promise<void>;
};
type KokoroVoiceId = NonNullable<NonNullable<Parameters<KokoroTts["generate"]>[1]>["voice"]>;

const emitter = createEmitter();
let status: SpeechEngineStatus = { state: "idle", message: idleMessage(null) };
const models = new IdleResource<KokoroTts>(
  loadTts,
  async (tts) => {
    await tts.model.dispose();
    setStatus({
      state: "idle",
      message: "Kokoro released while idle. Cached files are kept for next time.",
    });
  },
  60_000,
  (error) => setStatus({ state: "error", message: errorMessage(error) }),
);
let devicePromise: Promise<keyof typeof DEVICE_PLAN> | null = null;
let audioContext: AudioContext | null = null;

function setStatus(next: SpeechEngineStatus): void {
  status = next;
  emitter.emit();
}

function errorMessage(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

/**
 * One AudioContext for the whole app. Browsers cap how many a page may hold,
 * and a context created outside a user gesture starts suspended — hence the
 * resume on every playback rather than only at construction.
 */
async function resumedAudioContext(): Promise<AudioContext> {
  audioContext ??= new AudioContext();
  if (audioContext.state === "suspended") await audioContext.resume();
  return audioContext;
}

async function detectDevice(): Promise<keyof typeof DEVICE_PLAN> {
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter: () => Promise<unknown> } }).gpu;
  if (!gpu) return "wasm";
  try {
    return (await gpu.requestAdapter()) ? "webgpu" : "wasm";
  } catch {
    return "wasm";
  }
}

/**
 * Resolve which backend this browser will use, and sharpen the idle message to
 * the download size that actually applies. Called explicitly by the settings
 * panel rather than from `status()`, so reading state never writes it.
 */
export function probeKokoroDevice(): Promise<keyof typeof DEVICE_PLAN> {
  devicePromise ??= detectDevice();
  void devicePromise.then((device) => {
    if (status.state === "idle") setStatus({ state: "idle", message: idleMessage(device) });
  });
  return devicePromise;
}

/**
 * Aggregate Transformers.js per-file progress into one 0..1 figure. It reports
 * several files concurrently — the weights dominate, but the tokenizer and
 * config arrive alongside — so weighting by bytes is the only honest number.
 */
function createProgressReporter() {
  const files = new Map<string, { loaded: number; total: number }>();
  return (event: { file?: string; loaded?: number; total?: number; status?: string }) => {
    if (!event.file || typeof event.total !== "number" || event.total <= 0) return;
    files.set(event.file, {
      loaded: event.status === "done" ? event.total : (event.loaded ?? 0),
      total: event.total,
    });
    let loaded = 0;
    let total = 0;
    for (const entry of files.values()) {
      loaded += entry.loaded;
      total += entry.total;
    }
    if (total <= 0) return;
    // "Loading", not "Downloading": Transformers.js reports the same progress
    // when it reads the model back out of the browser cache, which is most
    // runs. Calling that a download makes a cached start look like it is
    // paying for the model all over again.
    setStatus({
      state: "loading",
      progress: Math.min(1, loaded / total),
      message: `Loading Kokoro — ${Math.round((loaded / total) * 100)}%`,
    });
  };
}

function loadTts(): Promise<KokoroTts> {
  return (async () => {
    setStatus({ state: "loading", progress: 0, message: "Loading Kokoro…" });
    ensureStreamIteration();
    // Transformers.js parks ~330 MB in the Cache Storage API, which is
    // best-effort by default and can be evicted when the disk gets tight —
    // paying for the download twice. Asking for durable storage makes the
    // browser keep it. Declining is fine; it only costs a re-download.
    const device = await probeKokoroDevice();
    if (isDesktop()) {
      const { loadDesktopKokoro } = await import("./desktop-kokoro");
      const tts = await loadDesktopKokoro(device, ({ loaded, total }) => {
        setStatus({
          state: "loading",
          progress: loaded / total,
          message: `Preparing local Kokoro files — ${Math.round((loaded / total) * 100)}%`,
        });
      });
      setStatus({ state: "ready" });
      return tts;
    }
    void navigator.storage?.persist?.().catch(() => undefined);
    const { KokoroTTS, env } = await import("kokoro-js");
    env.wasmPaths = new URL("/speech-runtime/", window.location.href).href;
    const tts = await KokoroTTS.from_pretrained(MODEL_ID, {
      device,
      dtype: DEVICE_PLAN[device].dtype,
      progress_callback: createProgressReporter(),
    });
    setStatus({ state: "ready" });
    return tts;
  })().catch((caught) => {
    setStatus({ state: "error", message: errorMessage(caught) });
    throw caught;
  });
}

export const kokoroEngine: SpeechEngine = {
  id: "kokoro",

  // We hold the samples, so `start(when, offset)` lands on the exact sample.
  seeksExactly: true,

  // The model runs on WebAssembly when WebGPU is missing, so support really
  // only asks whether this is a browser with Web Audio to play the result.
  isSupported: () => typeof window !== "undefined" && typeof AudioContext !== "undefined",

  status: () => status,

  subscribe: (listener) => emitter.subscribe(listener),

  listVoices: () =>
    KOKORO_VOICES.map((voice) => ({
      uri: voice.id,
      label: kokoroVoiceLabel(voice),
      isDefault: voice.id === DEFAULT_KOKORO_VOICE,
    })),

  speak: (chunks, options, hooks): SpeechPlayback => {
    if (chunks.length === 0) {
      hooks?.onEnd?.();
      return SILENT_PLAYBACK;
    }

    /** Cancelled or failed: the handle is dead and its audio is released. */
    let settled = false;
    /**
     * Reached the end on its own. Distinct from `settled`, and the reason
     * restart is free: the buffers are still here, so replaying costs a
     * reschedule rather than another pass through the model.
     */
    let ended = false;
    let context: AudioContext | null = null;

    /**
     * A cold resume cannot know where second 42 actually falls — nothing has
     * been synthesised yet — so it estimates which chunk to begin at and treats
     * that chunk's estimated start as the origin. Everything after it is
     * measured from the real buffers, so the position is exact relative to a
     * beginning that is approximate. This is the only approximation left in
     * this engine, and it exists solely for the resume-after-switching case.
     */
    const estimates = estimateChunkDurations(chunks, options.rate);
    const firstIndex = chunkIndexAt(cumulativeStarts(estimates), options.startAtSeconds ?? 0);
    const originOffset = cumulativeStarts(estimates)[firstIndex] ?? 0;

    /** Synthesised audio for the chunks we are playing, indexed from `firstIndex`. */
    const buffers: AudioBuffer[] = [];
    /** `starts[n]` is where buffer n begins, in message seconds. */
    let starts: number[] = [originOffset];
    let synthesisComplete = false;

    /** Live sources, so pause and seek can tear the schedule down. */
    let scheduled: AudioBufferSourceNode[] = [];
    /** `context.currentTime` that maps to message position `originOffset`. */
    let originTime = 0;
    let position = originOffset;
    let running = false;
    let startAnnounced = false;

    /**
     * Kokoro is third-party WebAssembly, and it can fail in ways no `await`
     * here can see. On a browser whose ONNX backend will not initialise, the
     * failure surfaces as an unhandled rejection inside the library's own
     * module-level promise chain and the load we are waiting on simply never
     * settles. The caller is then waiting on a first sound that is never
     * coming, with nothing to distinguish it from a slow model.
     *
     * So the wait is bounded. Not by a deadline — a cold download takes
     * minutes — but by silence: every status change resets the clock, and only
     * a genuinely wedged engine runs it out.
     */
    let lastProgressAt = Date.now();
    const noteProgress = () => {
      lastProgressAt = Date.now();
    };
    const unsubscribeProgress = emitter.subscribe(noteProgress);
    let stallTimer: ReturnType<typeof setInterval> | undefined = setInterval(() => {
      if (startAnnounced || settled || ended) return;
      if (Date.now() - lastProgressAt < STALL_TIMEOUT_MS) return;
      // Report it on the engine too, so the settings panel explains itself
      // rather than sitting on a progress bar that stopped moving.
      setStatus({ state: "error", message: STALL_MESSAGE });
      finish(STALL_MESSAGE);
    }, 1_000);

    const stopWatchdog = () => {
      unsubscribeProgress();
      if (stallTimer === undefined) return;
      clearInterval(stallTimer);
      stallTimer = undefined;
    };

    const synthesisedEnd = () => starts[starts.length - 1] ?? originOffset;

    const currentPosition = (): number => {
      if (ended) return synthesisedEnd();
      if (!running || !context) return position;
      return Math.min(
        Math.max(context.currentTime - originTime + originOffset, originOffset),
        synthesisedEnd(),
      );
    };

    const finish = (error?: string) => {
      if (settled || ended) return;
      stopWatchdog();
      running = false;
      if (error) {
        settled = true;
        hooks?.onError?.(error);
      } else {
        ended = true;
        position = synthesisedEnd();
        hooks?.onEnd?.();
      }
    };

    /**
     * Drop the live schedule without letting it look like the message ended.
     * `stop()` fires `onended`, so the handler has to go first — otherwise
     * every pause would be reported to the UI as a finished playback.
     */
    const teardown = () => {
      for (const source of scheduled) {
        source.onended = null;
        try {
          source.stop();
        } catch {
          // A source that already finished throws on stop; nothing to undo.
        }
      }
      scheduled = [];
    };

    const scheduleOne = (bufferIndex: number, at: number, offsetInBuffer: number) => {
      const buffer = buffers[bufferIndex];
      if (!context || !buffer) return;
      const source = context.createBufferSource();
      source.buffer = buffer;
      const gain = context.createGain();
      gain.gain.value = options.volume;
      source.connect(gain).connect(context.destination);
      source.start(at, offsetInBuffer);
      scheduled.push(source);
    };

    /**
     * Hook the end of the message up to `onEnd`, once there is an end to hook.
     *
     * Deliberately NOT done inside `scheduleOne`: while synthesis is still
     * running the last scheduled chunk is not the last chunk, and treating it
     * as one cuts a long reply short at whatever sentence had been produced.
     */
    const attachTail = () => {
      if (!running || !synthesisComplete) return;
      const last = scheduled[scheduled.length - 1];
      // Nothing left scheduled while running means playback already drained
      // past the final buffer — the message is over and no source will say so.
      if (!last) {
        finish();
        return;
      }
      last.onended = () => {
        if (running) finish();
      };
    };

    /** Rebuild the whole schedule so playback runs from `target` onwards. */
    const scheduleFrom = (target: number) => {
      if (!context) return;
      teardown();
      const clamped = Math.min(Math.max(target, originOffset), synthesisedEnd());
      position = clamped;
      originTime = context.currentTime - (clamped - originOffset);
      running = true;
      ended = false;
      for (let bufferIndex = 0; bufferIndex < buffers.length; bufferIndex += 1) {
        const bufferStart = starts[bufferIndex]!;
        const bufferEnd = starts[bufferIndex + 1]!;
        if (bufferEnd <= clamped) continue;
        const at = originTime + Math.max(bufferStart, clamped) - originOffset;
        scheduleOne(
          bufferIndex,
          Math.max(at, context.currentTime),
          Math.max(clamped - bufferStart, 0),
        );
      }
      attachTail();
      if (!startAnnounced) {
        startAnnounced = true;
        // Sound is out; nothing is left for the watchdog to catch.
        stopWatchdog();
        hooks?.onStart?.();
      }
    };

    /** Append a freshly synthesised chunk to a schedule already in flight. */
    const scheduleAppended = (bufferIndex: number) => {
      if (!context || !running) return;
      const plannedStart = originTime + (starts[bufferIndex]! - originOffset);
      const at = Math.max(context.currentTime, plannedStart);
      // Synthesis fell behind playback: the queue drained and there was real
      // silence. Absorb the stall into the origin so the reported position
      // keeps matching what is audible instead of drifting ahead of it.
      if (at > plannedStart) originTime += at - plannedStart;
      scheduleOne(bufferIndex, at, 0);
    };

    // Create/resume audio during the user gesture, while the model loads.
    const contextReady = resumedAudioContext();
    void Promise.all([
      models.use(async (tts) => {
        const resolvedContext = await contextReady;
        if (settled) return;
        context = resolvedContext;
        originTime = context.currentTime;
        running = true;

        // kokoro-js types `voice` as a literal union built from its own table.
        // Ours is validated against that table by `kokoro-voices.test.ts`, and
        // an unknown id would throw inside `generate` anyway — which the catch
        // below turns into a visible error rather than silence.
        const voice = (options.voiceUri || DEFAULT_KOKORO_VOICE) as KokoroVoiceId;
        if (tts.prepareVoice) {
          await tts.prepareVoice(voice);
          setStatus({ state: "ready" });
        }

        for (let chunkIndex = firstIndex; chunkIndex < chunks.length; chunkIndex += 1) {
          if (settled) return;
          const raw = await tts.generate(chunks[chunkIndex]!, { voice, speed: options.rate });
          if (settled) return;

          const buffer = resolvedContext.createBuffer(1, raw.audio.length, raw.sampling_rate);
          buffer.getChannelData(0).set(raw.audio);
          noteProgress();
          const bufferIndex = buffers.length;
          buffers.push(buffer);
          starts.push(synthesisedEnd() + buffer.duration);
          if (chunkIndex === chunks.length - 1) synthesisComplete = true;

          // Scheduling ahead on the audio clock is what makes this bearable to
          // listen to: sentence N plays while sentence N+1 is still being
          // synthesised, so only the very first one costs the listener a wait.
          // Only schedule while actually running: a listener who paused during
          // the first sentence must not have the second one start on them.
          if (running) {
            if (bufferIndex === 0) scheduleFrom(originOffset);
            else scheduleAppended(bufferIndex);
            attachTail();
          }
        }

        if (buffers.length === 0) finish();
      }),
      contextReady,
    ]).catch((caught: unknown) => {
      if (!settled) finish(errorMessage(caught));
    });

    return {
      cancel: () => {
        settled = true;
        running = false;
        stopWatchdog();
        teardown();
        // Release the retained audio. Roughly 100 kB a second, and the whole
        // point of keeping it was the message being played — which this is the
        // end of.
        buffers.length = 0;
        starts = [originOffset];
      },

      pause: () => {
        if (settled || !running) return;
        position = currentPosition();
        running = false;
        teardown();
      },

      resume: () => {
        if (settled || running || !context) return;
        // Resuming from the very end is a replay request, not a no-op: it is
        // what the transport's play button means on a finished message.
        scheduleFrom(ended && position >= synthesisedEnd() ? originOffset : position);
      },

      seek: (seconds) => {
        if (settled) return;
        const clamped = Math.min(Math.max(seconds, originOffset), synthesisedEnd());
        if (running) scheduleFrom(clamped);
        else {
          position = clamped;
          // A seek away from the end un-finishes the playback, so the play
          // button resumes into it rather than replaying from the top.
          if (clamped < synthesisedEnd()) ended = false;
        }
      },

      progress: () => ({
        elapsed: currentPosition(),
        // Honest about what is not yet known: until the last sentence has been
        // synthesised there is no way to say how long the message runs, and a
        // guess in that slot would make the scrubber jump as it sharpened.
        total: synthesisComplete ? synthesisedEnd() : null,
      }),
    };
  },
};

/** Start the download without speaking — used by the settings preview. */
export function prepareKokoro(voice = DEFAULT_KOKORO_VOICE): Promise<unknown> {
  return models
    .use(async (tts) => {
      await tts.prepareVoice?.(voice);
      setStatus({ state: "ready" });
    })
    .catch((caught: unknown) => setStatus({ state: "error", message: errorMessage(caught) }));
}
