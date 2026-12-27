import { env, pipeline } from "@huggingface/transformers";
import manifest from "./whisper-manifest.json";

type Recognizer = (
  audio: Float32Array,
  options: { sampling_rate: number; task: string; chunk_length_s: number; stride_length_s: number },
) => Promise<{ text: string }>;
let recognizer: Recognizer | undefined;
let chain = Promise.resolve();
const checked = new Map<string, Response>();
async function asset(path: string) {
  const file = manifest.files.find((file) => file.path === path);
  if (!file) throw new Error("Whisper requested an unpinned asset.");
  const previous = checked.get(path);
  if (previous) return previous.clone();
  const url = `https://huggingface.co/${manifest.model}/resolve/${manifest.revision}/${path}`;
  const cache = await caches.open(`agent-canvas-whisper-${manifest.revision}`);
  let response = await cache.match(url);
  const verify = async (response: Response) => {
    const bytes = await response.arrayBuffer();
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((value) => value.toString(16).padStart(2, "0"))
      .join("");
    if (bytes.byteLength !== file.size || digest !== file.sha256)
      throw new Error(`Whisper integrity check failed for ${path}.`);
    return new Response(bytes, {
      headers: {
        "content-type": path.endsWith(".json") ? "application/json" : "application/octet-stream",
      },
    });
  };
  if (response) {
    try {
      response = await verify(response);
    } catch {
      await cache.delete(url);
      response = undefined;
    }
  }
  if (!response) {
    const fetched = await fetch(url);
    if (!fetched.ok) throw new Error(`Whisper download failed: ${fetched.status}`);
    response = await verify(fetched);
    await cache.put(url, response.clone());
  }
  checked.set(path, response);
  return response.clone();
}
async function prepare(desktop: boolean, origin: string) {
  env.backends.onnx.wasm!.wasmPaths = new URL("/speech-runtime/", origin).href;
  env.backends.onnx.wasm!.numThreads = 1;
  if (desktop) {
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.localModelPath = "speech-model://localhost/model/";
    env.useBrowserCache = false;
  } else {
    env.useBrowserCache = false;
    env.useCustomCache = true;
    env.customCache = {
      match: async (request: string | Request) => {
        const url = typeof request === "string" ? request : request.url;
        const prefix = `https://huggingface.co/${manifest.model}/resolve/${manifest.revision}/`;
        if (!url.startsWith(prefix)) return undefined;
        return asset(url.slice(prefix.length));
      },
      put: async () => {},
    };
    for (const [index, file] of manifest.files.entries()) {
      await asset(file.path);
      postMessage({
        type: "progress",
        progress: (index + 1) / manifest.files.length,
        message: "Preparing verified local recognition assets",
      });
    }
  }
  const create = pipeline as unknown as (
    task: string,
    model: string,
    options: Record<string, unknown>,
  ) => Promise<Recognizer>;
  recognizer = await create("automatic-speech-recognition", manifest.model, {
    revision: manifest.revision,
    device: "wasm",
    dtype: "q8",
  });
  // ONNX owns loaded model buffers; do not retain duplicate downloaded weights.
  checked.clear();
  postMessage({ type: "ready" });
}
self.onmessage = (
  event: MessageEvent<{
    type: "prepare" | "transcribe";
    desktop?: boolean;
    origin?: string;
    id?: string;
    generation?: number;
    audio?: Float32Array;
  }>,
) => {
  const message = event.data;
  chain = chain
    .then(async () => {
      if (message.type === "prepare") await prepare(Boolean(message.desktop), message.origin!);
      else {
        if (!recognizer || !message.audio) throw new Error("Local recognition is not ready.");
        try {
          const started = performance.now();
          const result = await recognizer(message.audio, {
            sampling_rate: 16000,
            task: "transcribe",
            chunk_length_s: 30,
            stride_length_s: 5,
          });
          postMessage({
            type: "transcript",
            id: message.id,
            generation: message.generation,
            text: result.text.trim(),
            recognitionMs: performance.now() - started,
          });
        } finally {
          message.audio.fill(0);
        }
      }
    })
    .catch((error) =>
      postMessage({
        type: "error",
        id: message.id,
        generation: message.generation,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
};
