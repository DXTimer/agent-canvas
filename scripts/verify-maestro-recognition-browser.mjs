import { chromium } from "playwright-core";
import { readdirSync, mkdirSync, writeFileSync, mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve, extname } from "node:path";
import { tmpdir } from "node:os";

const dist = resolve("packages/control/dist");
const worker = readdirSync(join(dist, "assets")).find((name) => name.startsWith("whisper.worker-"));
if (!worker) throw new Error("Build the control app before testing its shipped recognizer.");
const root = mkdtempSync(join(tmpdir(), "maestro-recognition-"));
const fixture = join(root, "sample.aiff"),
  wave = join(root, "sample.wav");
const phrase = "The purple orchid is ready. Please start two workers.";
if (
  spawnSync("say", ["-v", "Samantha", "-o", fixture, phrase]).status !== 0 ||
  spawnSync(
    "ffmpeg",
    ["-y", "-i", fixture, "-ar", "16000", "-ac", "1", "-c:a", "pcm_f32le", wave],
    { stdio: "ignore" },
  ).status !== 0
)
  throw new Error("Local speech fixture generation failed.");
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/sample.wav") return new Response(Bun.file(wave));
    if (path === "/")
      return new Response(
        "<!doctype html><html><body>Maestro real WASM recognition acceptance</body></html>",
        { headers: { "content-type": "text/html" } },
      );
    const safe = resolve(dist, `.${path}`);
    if (!safe.startsWith(`${dist}/`)) return new Response("Not found", { status: 404 });
    if (!(await Bun.file(safe).exists())) return new Response("Not found", { status: 404 });
    const type = {
      ".js": "application/javascript",
      ".mjs": "application/javascript",
      ".wasm": "application/wasm",
      ".onnx": "application/octet-stream",
    }[extname(safe)];
    return new Response(Bun.file(safe), {
      headers: { "content-type": type ?? "application/octet-stream" },
    });
  },
});
const browser = await chromium.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
});
const evidence = {
  startedAt: new Date().toISOString(),
  model: "Xenova/whisper-base",
  revision: "64da57285918e20ea79ea5c88eed7197933abaa8",
  browser: browser.version(),
  os: spawnSync("sw_vers", [], { encoding: "utf8" }).stdout,
  fixtureSource:
    "Installed macOS Samantha voice; fixture inference is not physical voice acceptance",
  phrase,
};
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("console", (message) => {
    if (message.type() === "error") console.error(message.text());
  });
  await page.goto(`http://127.0.0.1:${server.port}`);
  evidence.result = await page.evaluate(async (workerPath) => {
    const worker = new Worker(workerPath, { type: "module" });
    const preparedAt = performance.now();
    const readiness = await new Promise((resolve, reject) => {
      worker.onerror = (event) => reject(new Error(event.message));
      worker.onmessage = (event) => {
        if (event.data.type === "ready") resolve(performance.now() - preparedAt);
        if (event.data.type === "error") reject(new Error(event.data.message));
      };
      worker.postMessage({ type: "prepare", desktop: false, origin: location.origin });
    });
    const ctx = new AudioContext({ sampleRate: 16000 });
    const buffer = await ctx.decodeAudioData(await (await fetch("/sample.wav")).arrayBuffer());
    const audio = buffer.getChannelData(0).slice();
    await ctx.close();
    const started = performance.now();
    const transcript = await new Promise((resolve, reject) => {
      worker.onmessage = (event) => {
        if (event.data.type === "transcript") resolve(event.data.text);
        if (event.data.type === "error") reject(new Error(event.data.message));
      };
      worker.postMessage({ type: "transcribe", id: "real-fixture", generation: 1, audio }, [
        audio.buffer,
      ]);
    });
    const recognitionMs = performance.now() - started;
    worker.terminate();
    const warmWorker = new Worker(workerPath, { type: "module" });
    const warmAt = performance.now();
    const warmReadinessMs = await new Promise((resolve, reject) => {
      warmWorker.onerror = (event) => reject(new Error(event.message));
      warmWorker.onmessage = (event) => {
        if (event.data.type === "ready") resolve(performance.now() - warmAt);
        if (event.data.type === "error") reject(new Error(event.data.message));
      };
      warmWorker.postMessage({ type: "prepare", desktop: false, origin: location.origin });
    });
    warmWorker.terminate();
    return { coldReadinessMs: readiness, warmReadinessMs, recognitionMs, transcript };
  }, `/assets/${worker}`);
  if (!String(evidence.result.transcript).toLowerCase().includes("orchid"))
    throw new Error(
      `Recognition did not preserve the acceptance phrase: ${evidence.result.transcript}`,
    );
  evidence.state = "passed";
  console.log(evidence.result);
} catch (error) {
  evidence.state = "failed";
  evidence.error = String(error);
  process.exitCode = 1;
  console.error(error);
} finally {
  await browser.close();
  server.stop();
  evidence.finishedAt = new Date().toISOString();
  mkdirSync("docs/acceptance", { recursive: true });
  const path = "docs/acceptance/maestro-recognition-browser-2026-10-04.json";
  writeFileSync(path, JSON.stringify(evidence, null, 2));
  console.log(`Evidence: ${path}`);
}
