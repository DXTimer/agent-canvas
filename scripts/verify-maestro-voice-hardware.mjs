import { chromium } from "playwright-core";
import { mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

// No fake microphone flags, injected MediaStreams, or speech engine doubles.
// This probe proves capture and native playback callbacks, not human speech
// quality, audible output, echo cancellation, or full Maestro voice acceptance.
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () =>
    new Response("<!doctype html><html><body>Local microphone and voice probe</body></html>", {
      headers: { "content-type": "text/html" },
    }),
});
const browser = await chromium.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
});
const evidence = {
  startedAt: new Date().toISOString(),
  browser: browser.version(),
  os: spawnSync("sw_vers", [], { encoding: "utf8" }).stdout,
  checks: [],
  limitations: [
    "Playback callbacks do not prove audible speaker output",
    "No physical human utterance or self-echo quality assessment",
    "Safari and installed desktop app require a separate operator run",
  ],
};
try {
  const context = await browser.newContext({ permissions: ["microphone"] });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.port}`);
  evidence.capture = await page.evaluate(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
    });
    const track = stream.getAudioTracks()[0];
    const audio = new AudioContext();
    const source = audio.createMediaStreamSource(stream);
    const analyser = audio.createAnalyser();
    source.connect(analyser);
    await audio.resume();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const samples = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(samples);
    const result = {
      live: track.readyState === "live",
      settings: track.getSettings(),
      rms: Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length),
    };
    delete result.settings.deviceId;
    delete result.settings.groupId;
    samples.fill(0);
    source.disconnect();
    stream.getTracks().forEach((track) => track.stop());
    await audio.close();
    return result;
  });
  if (!evidence.capture.live) throw new Error("Physical microphone track was not live.");
  evidence.checks.push(
    "Physical microphone capture with browser echo cancellation and noise suppression settings",
  );
  evidence.playback = await page.evaluate(async () => {
    const deadline = Date.now() + 5000;
    while (!speechSynthesis.getVoices().length && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 100));
    const voice = speechSynthesis
      .getVoices()
      .find((voice) => voice.localService && voice.lang.startsWith("en"));
    if (!voice)
      throw new Error("No installed local English system voice is exposed to this browser.");
    return new Promise((resolve, reject) => {
      const utterance = new SpeechSynthesisUtterance("Maestro local playback check.");
      utterance.voice = voice;
      const requestedAt = performance.now();
      let startedAt;
      const timer = setTimeout(() => {
        speechSynthesis.cancel();
        reject(new Error("Native playback did not complete."));
      }, 15000);
      utterance.onstart = () => {
        startedAt = performance.now();
      };
      utterance.onend = () => {
        clearTimeout(timer);
        resolve({
          engine: "browser-system",
          voice: voice.name,
          localService: voice.localService,
          startDelayMs: startedAt - requestedAt,
          playbackMs: performance.now() - startedAt,
        });
      };
      utterance.onerror = (event) => {
        clearTimeout(timer);
        reject(new Error(event.error));
      };
      speechSynthesis.speak(utterance);
    });
  });
  evidence.checks.push(
    "Installed local system voice emitted actual native start and completion callbacks",
  );
  evidence.state = "passed";
} catch (error) {
  evidence.state = "failed";
  evidence.error = String(error);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.stop();
  evidence.finishedAt = new Date().toISOString();
  mkdirSync("docs/acceptance", { recursive: true });
  const path = "docs/acceptance/maestro-voice-hardware-2026-10-04.json";
  writeFileSync(path, JSON.stringify(evidence, null, 2));
  console.log(`Evidence: ${path}`);
  console.log(evidence.state, evidence.error ?? evidence.checks);
}
