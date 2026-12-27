import { chromium } from "playwright-core";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { cleanupAcceptanceRuntimes } from "./maestro-acceptance-cleanup.mjs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { createServer } from "node:net";
import { build } from "vite";

const acceptanceDate = process.env.MAESTRO_ACCEPTANCE_DATE ?? new Date().toISOString().slice(0, 10);
const root = mkdtempSync(join(tmpdir(), "maestro-ui-"));
const dist = join(root, "control");
const socket = createServer();
await new Promise((resolve) => socket.listen(0, "127.0.0.1", resolve));
const port = socket.address().port;
await new Promise((resolve) => socket.close(resolve));
const base = `http://127.0.0.1:${port}`;
process.env.VITE_AGENT_CANVAS_DAEMON_ORIGIN = base;
process.env.AGENT_CANVAS_DAEMON_PORT = String(port);
await build({ root: resolve("packages/control"), build: { outDir: dist }, logLevel: "warn" });
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 255,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/api/") || path === "/events")
      return fetch(base + path + new URL(request.url).search, request);
    if (path === "/") return new Response(Bun.file(join(dist, "index.html")));
    const safe = resolve(dist, `.${path}`);
    if (!safe.startsWith(`${dist}/`)) return new Response("Not found", { status: 404 });
    const file = Bun.file(safe);
    return new Response((await file.exists()) ? file : Bun.file(join(dist, "index.html")));
  },
});
const origin = `http://127.0.0.1:${server.port}`;
const daemon = spawn("bun", ["packages/daemon/src/index.ts"], {
  detached: true,
  cwd: resolve("."),
  env: {
    ...process.env,
    AGENT_CANVAS_HOST_ID: "maestro-ui-acceptance",
    AGENT_CANVAS_DATA_DIR: join(root, "state"),
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_DAEMON_PORT: String(port),
    AGENT_CANVAS_ALLOWED_ROOTS: root,
    AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: `${origin},http://localhost:${server.port}`,
  },
});
let logs = "";
for (const stream of [daemon.stdout, daemon.stderr])
  stream.on("data", (chunk) => {
    logs = (logs + chunk).slice(-50000);
    writeFileSync(join(root, "daemon.log"), logs);
  });
const browser = await chromium.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true,
});
const evidence = {
  startedAt: new Date().toISOString(),
  browser: browser.version(),
  checks: [],
  errors: [],
  limitations: [
    "The real microphone is muted after readiness for deterministic playback and navigation checks; ambient speech otherwise triggers barge-in",
    "Native playback acknowledgments do not establish audible output",
    "Physical human utterance, speaker/headphone barge-in, Safari and desktop remain operator acceptance gates",
  ],
};
let page;
const check = (label) => {
  evidence.checks.push(label);
  console.log(label);
};
async function api(path, body) {
  const r = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { origin, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r.json();
}
async function wait(read, timeout = 90000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (daemon.exitCode !== null) throw new Error(`Daemon exited: ${logs.slice(-3000)}`);
    const result = await read();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("Acceptance wait timed out.");
}
try {
  await wait(() => api("/api/provider-instances").catch(() => null), 90000);
  const chat = await api("/api/maestro/chat", {
    configuration: { providerInstanceId: "claude-sdk", model: "sonnet" },
  });
  evidence.sessionId = chat.sessionId;
  const context = await browser.newContext({
    permissions: ["microphone"],
    viewport: { width: 1440, height: 1000 },
  });
  await context.addInitScript(() => {
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await capture(constraints);
      window.maestroAcceptanceMicrophone = stream;
      return stream;
    };
  });
  page = await context.newPage();
  page.on("pageerror", (error) => evidence.errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") console.error(message.text());
  });
  page.on("requestfailed", (request) => console.error(request.url(), request.failure()?.errorText));
  await page.goto(origin);
  await page.getByRole("button", { name: "Start Voice", exact: true }).waitFor();
  await wait(
    () => page.getByRole("button", { name: "Fresh Chat", exact: true }).isEnabled(),
    30000,
  );
  check("Maestro home renders with the shared composer and Fresh Chat controls");
  mkdirSync("docs/acceptance", { recursive: true });
  await page.screenshot({ path: `docs/acceptance/maestro-home-${acceptanceDate}.png` });
  await page.getByRole("button", { name: "Start Voice", exact: true }).click();
  await wait(async () => {
    const region = page.getByRole("region", { name: "Maestro microphone" });
    if (await region.getByRole("button", { name: "Dismiss voice error" }).count())
      throw new Error(await region.innerText());
    return (await region.innerText().catch(() => "")).includes("Listening");
  }, 120000);
  check(
    "Production voice controller loads pinned Whisper and Silero assets and listens on the physical microphone",
  );
  await page.evaluate(() =>
    window.maestroAcceptanceMicrophone.getAudioTracks().forEach((track) => {
      track.enabled = false;
    }),
  );
  const lease = (await api("/api/maestro")).voiceLease;
  if (!lease) throw new Error("No voice lease.");
  const input = page.locator('[data-root-composer] [role="textbox"]').first();
  await input.fill(
    "Call speak exactly once with text 'Maestro local playback is ready.' After it returns, reply with its playback state. Do not create any workers or use any other tool.",
  );
  await input.press("Enter");
  const utterance = await wait(async () =>
    (await api("/api/maestro/voice/state")).utterances.find(
      (u) => u.state === "completed" || u.state === "error" || u.state === "interrupted",
    ),
  );
  if (utterance.state !== "completed")
    throw new Error(`Actual speak playback ${utterance.state}: ${utterance.error ?? ""}`);
  evidence.utterance = utterance;
  check("Real Claude MCP speak waits for production local playback completion");
  const sessions = page.getByRole("link", { name: /All sessions/ }).first();
  await sessions.click();
  await page.getByRole("region", { name: "Maestro microphone" }).waitFor();
  if ((await api("/api/maestro")).voiceLease.id !== lease.id)
    throw new Error("Navigation replaced voice ownership.");
  check("Microphone ownership and End Voice survive navigation to sessions");
  await page.keyboard.press("Control+i");
  await page.getByRole("button", { name: "Fresh Chat", exact: true }).waitFor();
  await page.getByRole("button", { name: "Fresh Chat", exact: true }).click();
  const successor = await wait(async () => {
    const state = await api("/api/maestro");
    return state.conversation.sessionId !== chat.sessionId && state;
  });
  if (
    successor.voiceLease?.clientId !== lease.clientId ||
    successor.voiceLease?.sessionId !== successor.conversation.sessionId
  )
    throw new Error("Voice lease did not transfer.");
  await page
    .getByRole("region", { name: "Maestro microphone" })
    .getByText("Listening", { exact: true })
    .waitFor();
  check("Fresh Chat transfers the voice lease while microphone mode remains active");
  await page
    .getByRole("region", { name: "Maestro microphone" })
    .getByRole("button", { name: "End Voice", exact: true })
    .click();
  await page.getByRole("region", { name: "Maestro microphone" }).waitFor({ state: "detached" });
  if ((await api("/api/maestro")).voiceLease) throw new Error("End Voice retained a lease.");
  check("End Voice releases capture and playback without ending the conversation");
  evidence.latencies = await page.evaluate(() =>
    performance
      .getEntriesByType("measure")
      .filter((e) => e.name.startsWith("maestro."))
      .map((e) => ({ name: e.name, durationMs: e.duration })),
  );
  if (evidence.errors.length) throw new Error(evidence.errors.join("\n"));
  evidence.state = "passed";
} catch (error) {
  evidence.state = "failed";
  evidence.error = String(error);
  process.exitCode = 1;
  console.error(error);
  if (page) {
    mkdirSync("docs/acceptance", { recursive: true });
    await page
      .screenshot({ path: `docs/acceptance/maestro-ui-failure-${acceptanceDate}.png` })
      .catch(() => {});
  }
} finally {
  await browser.close();
  server.stop();
  try {
    process.kill(-daemon.pid, "SIGTERM");
  } catch (error) {
    if (error.code !== "ESRCH") {
      process.exitCode = 1;
      evidence.state = "failed";
      evidence.cleanupError = String(error);
      console.error(error);
    }
  }
  await cleanupAcceptanceRuntimes(root).then(
    (result) => {
      evidence.runtimeCleanup = result;
    },
    (error) => {
      evidence.cleanupError = String(error);
      evidence.state = "failed";
      process.exitCode = 1;
    },
  );
  evidence.finishedAt = new Date().toISOString();
  mkdirSync("docs/acceptance", { recursive: true });
  writeFileSync(
    `docs/acceptance/maestro-ui-${acceptanceDate}.json`,
    JSON.stringify(evidence, null, 2),
  );
  console.log(
    `Evidence: docs/acceptance/maestro-ui-${acceptanceDate}.json; daemon workspace ${root}`,
  );
}
