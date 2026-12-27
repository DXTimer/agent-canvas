import { KokoroTTS, type GenerateOptions } from "kokoro-js";
import { env, RawAudio, Tensor } from "@huggingface/transformers";
import { platform } from "../platform";
import { DEFAULT_KOKORO_VOICE } from "./kokoro-voices";

const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
const MODEL_ROOT = `speech-model://localhost/model/${MODEL_ID}/`;

/** Keep kokoro-js phonemization/tokenization, with voice vectors from our pinned disk store. */
class DesktopKokoro extends KokoroTTS {
  readonly vectors = new Map<string, Promise<Float32Array>>();
  constructor(
    model: KokoroTTS["model"],
    tokenizer: KokoroTTS["tokenizer"],
    readonly device: "webgpu" | "wasm",
    readonly progress: (value: { loaded: number; total: number }) => void,
  ) {
    super(model, tokenizer);
  }
  async prepareVoice(voice: string) {
    if (!Object.hasOwn(this.voices, voice)) throw new Error("Unknown Kokoro voice.");
    if (!this.vectors.has(voice)) {
      const pending = (async () => {
        const off = await platform.speech.onDownload(this.progress);
        try {
          await platform.speech.prepareKokoro(this.device, voice);
          const response = await fetch(`${MODEL_ROOT}voices/${voice}.bin`);
          if (!response.ok) throw new Error("The downloaded Kokoro voice is unavailable.");
          return new Float32Array(await response.arrayBuffer());
        } finally {
          off();
        }
      })().catch((error: unknown) => {
        this.vectors.delete(voice);
        throw error;
      });
      this.vectors.set(voice, pending);
    }
    await this.vectors.get(voice);
  }
  override async generate_from_ids(
    input_ids: Tensor,
    {
      voice = DEFAULT_KOKORO_VOICE as NonNullable<GenerateOptions["voice"]>,
      speed = 1,
    }: GenerateOptions = {},
  ): Promise<RawAudio> {
    await this.prepareVoice(voice);
    const vectors = await this.vectors.get(voice)!;
    // Kokoro uses the style vector for this token count (the upstream model contract).
    const offset = 256 * Math.min(Math.max(input_ids.dims.at(-1)! - 2, 0), 509);
    const result = await this.model({
      input_ids,
      style: new Tensor("float32", vectors.slice(offset, offset + 256), [1, 256]),
      speed: new Tensor("float32", [speed], [1]),
    });
    return new RawAudio(result.waveform.data as Float32Array, 24_000);
  }
}

export async function loadDesktopKokoro(
  device: "webgpu" | "wasm",
  progress: (value: { loaded: number; total: number }) => void,
) {
  const off = await platform.speech.onDownload(progress);
  try {
    await platform.speech.prepareKokoro(device, DEFAULT_KOKORO_VOICE);
  } finally {
    off();
  }
  // The native store is authoritative. Missing files fail locally, with no hidden CDN fallback.
  env.allowLocalModels = true;
  env.allowRemoteModels = false;
  env.localModelPath = "speech-model://localhost/model/";
  env.useBrowserCache = false;
  env.useFSCache = false;
  const wasm = env.backends.onnx.wasm;
  if (!wasm) throw new Error("The bundled ONNX runtime is unavailable.");
  wasm.wasmPaths = new URL("/speech-runtime/", window.location.href).href;
  wasm.numThreads = 1;
  const tts = await KokoroTTS.from_pretrained(MODEL_ID, {
    device,
    dtype: device === "webgpu" ? "fp32" : "q8",
  });
  return new DesktopKokoro(tts.model, tts.tokenizer, device, progress);
}
