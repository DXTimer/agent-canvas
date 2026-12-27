import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import type { Plugin } from "vite";

/** Ship the matching ONNX runtime with the UI; offline desktop use must not need a CDN. */
export function speechRuntimeAssets(): Plugin {
  const require = createRequire(import.meta.url);
  const directory = dirname(require.resolve("@huggingface/transformers"));
  const vadDirectory = dirname(require.resolve("@ricky0123/vad-web/package.json"));
  const vadRuntimeDirectory = dirname(
    createRequire(join(vadDirectory, "package.json")).resolve("onnxruntime-web/wasm"),
  );
  const vadAssets = new Map([
    ["vad.worklet.bundle.min.js", join(vadDirectory, "dist/vad.worklet.bundle.min.js")],
    ["silero_vad_v5.onnx", join(vadDirectory, "dist/silero_vad_v5.onnx")],
    ["ort-wasm-simd-threaded.mjs", join(vadRuntimeDirectory, "ort-wasm-simd-threaded.mjs")],
    ["ort-wasm-simd-threaded.wasm", join(vadRuntimeDirectory, "ort-wasm-simd-threaded.wasm")],
  ]);
  const names = ["ort-wasm-simd-threaded.jsep.mjs", "ort-wasm-simd-threaded.jsep.wasm"];
  return {
    name: "agent-canvas-speech-runtime",
    generateBundle() {
      for (const [name, path] of vadAssets)
        this.emitFile({
          type: "asset",
          fileName: `voice-runtime/${name}`,
          source: readFileSync(path),
        });
      for (const name of names)
        this.emitFile({
          type: "asset",
          fileName: `speech-runtime/${name}`,
          source: readFileSync(join(directory, name)),
        });
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.startsWith("/voice-runtime/")) {
          const name = request.url.split("?")[0]!.replace(/^\/voice-runtime\//, "");
          const file = vadAssets.get(name);
          if (!file) return next();
          response.setHeader(
            "Content-Type",
            name.endsWith(".wasm")
              ? "application/wasm"
              : name.endsWith(".js") || name.endsWith(".mjs")
                ? "text/javascript"
                : "application/octet-stream",
          );
          response.end(readFileSync(file));
          return;
        }
        const name = request.url?.split("?")[0]?.replace(/^\/speech-runtime\//, "");
        if (!request.url?.startsWith("/speech-runtime/") || !names.includes(name ?? ""))
          return next();
        response.setHeader(
          "Content-Type",
          name!.endsWith(".wasm") ? "application/wasm" : "text/javascript",
        );
        response.end(readFileSync(join(directory, name!)));
      });
    },
  };
}
