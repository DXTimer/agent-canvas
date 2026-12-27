// Actual rmux shell PTY, compiled daemon and production Ghostty browser integration.
// Synthetic session metadata selects the PTY transport; no model-provider claim.
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, mkdir, realpath, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { chromium } from "playwright-core";
import { build } from "vite";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { persistContext } from "../packages/daemon/src/contexts/store";
import {
  insertSession,
  insertProviderInstance,
  upsertProviderSessionBinding,
} from "../packages/daemon/src/sessions/store";
import { RmuxControlTerminalBackend } from "../packages/daemon/src/terminal/rmux-terminal-backend";
import { commandPath } from "../packages/daemon/src/system/commands";
if (process.env.AGENT_CANVAS_LIVE_TERMINAL_SURFACES !== "1") {
  console.log(
    "Skipped: set AGENT_CANVAS_LIVE_TERMINAL_SURFACES=1 for actual rmux/compiled daemon/browser acceptance.",
  );
  process.exit(0);
}
const directory = await realpath(await mkdtemp(join(tmpdir(), "canvas-terminal-surfaces-")));
const workspace = join(directory, "workspace"),
  data = join(directory, "data"),
  home = join(directory, "home"),
  ui = join(directory, "ui");
const hostId = `terminal-host-${randomUUID()}`,
  sessionId = `terminal-surfaces-${randomUUID()}`;
const daemonPort = await freePort(),
  controlPort = await freePort(),
  origin = `http://127.0.0.1:${controlPort}`,
  daemonOrigin = `http://127.0.0.1:${daemonPort}`;
const evidencePath = "/tmp/agent-canvas-terminal-surfaces-evidence.json";
const evidence = {
  startedAt: new Date().toISOString(),
  acceptance: "actual /bin/sh PTY + rmux + compiled daemon + production Ghostty",
  sessionId,
  scenarios: [],
  screenshots: [],
  geometry: [],
};
let terminal, browser, page;
let logs = "";
const children = [];
try {
  for (const path of [workspace, data, home]) await mkdir(path, { recursive: true, mode: 0o700 });
  run(["git", "init", "--initial-branch=main", workspace]);
  for (const [k, v] of [
    ["user.name", "Controlled terminal"],
    ["user.email", "terminal@example.test"],
    ["commit.gpgsign", "false"],
  ])
    run(["git", "-C", workspace, "config", k, v]);
  await writeFile(join(workspace, "example.txt"), "before\n");
  run(["git", "-C", workspace, "add", "."]);
  run(["git", "-C", workspace, "commit", "-m", "baseline"]);
  await writeFile(join(workspace, "example.txt"), "after\n");
  const db = new Database(join(data, "agent-canvas.sqlite"));
  initializeDaemonDatabase(db);
  const at = new Date().toISOString();
  persistContext(db, {
    id: "terminal-context",
    hostId,
    path: workspace,
    type: "repo_main",
    label: "Owned terminal workspace",
    repo: { root: workspace, branch: "main" },
    managedBy: "user",
    cleanupPolicy: "retain",
    createdAt: at,
    lastUsedAt: at,
  });
  insertProviderInstance(db, {
    id: "terminal-profile",
    hostId,
    kind: "codex-cli",
    transport: "codex-pty",
    enabled: true,
    label: "Shell PTY acceptance (no agent)",
    config: {},
    createdAt: at,
    updatedAt: at,
  });
  insertSession(db, {
    id: sessionId,
    hostId,
    contextId: "terminal-context",
    runtimeAdapter: "codex-cli",
    status: "running",
    title: "Owned shell PTY surface acceptance",
    prompt: "Actual shell PTY; no model request.",
    launchOptions: { codexRuntime: "pty" },
    createdAt: at,
    updatedAt: at,
  });
  upsertProviderSessionBinding(db, {
    sessionId,
    providerInstanceId: "terminal-profile",
    status: "running",
  });
  db.close();
  terminal = new RmuxControlTerminalBackend(sessionId, "/bin/sh", ["-i"], {
    cwd: workspace,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      SHELL: "/bin/sh",
      TERM: "xterm-256color",
      PS1: "CANVAS_PTY> ",
    },
    cols: 100,
    rows: 30,
  });
  terminal.writeLine("printf 'CANVAS_PTY_%s\\n' READY");
  evidence.rmuxVersion = run([commandPath("rmux"), "-V"]).trim();
  evidence.compiledSha256 = createHash("sha256")
    .update(await readFile("dist/agent-canvas-daemon"))
    .digest("hex");
  process.env.AGENT_CANVAS_DAEMON_PORT = String(daemonPort);
  console.log("Building private production UI.");
  await bounded(
    build({
      root: resolve("packages/control"),
      configFile: resolve("packages/control/vite.config.ts"),
      logLevel: "error",
      plugins: [
        {
          name: "observe-real-ghostty-snapshots",
          enforce: "pre",
          transform(source, id) {
            if (!id.endsWith("/components/terminal/ghostty/core.ts")) return;
            return (
              source +
              `
const observedSnapshot=GhosttyTerminalCore.prototype.snapshot;
GhosttyTerminalCore.prototype.snapshot=function(...args){const value=observedSnapshot.apply(this,args);const e=(globalThis as any).__terminalEvidence;if(e){let id=e.cores.get(this);if(!id){id=++e.coreCount;e.cores.set(this,id);}e.snapshots.push({id,text:value.rowData.map(row=>row.text).join('\\n')});if(e.snapshots.length>200)e.snapshots.shift();}return value;};
`
            );
          },
        },
      ],
      build: { outDir: ui, emptyOutDir: true },
    }),
    90000,
    "private UI build",
  );
  start([resolve("dist/agent-canvas-daemon")], {
    AGENT_CANVAS_DATA_DIR: data,
    AGENT_CANVAS_HOST_ID: hostId,
    AGENT_CANVAS_DAEMON_PORT: String(daemonPort),
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_ALLOWED_ROOTS: workspace,
    AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: `${origin},http://localhost:${controlPort}`,
    CODEX_HOME: home,
  });
  await wait(
    async () => {
      try {
        return (await fetch(`${daemonOrigin}/health`)).ok;
      } catch {
        return false;
      }
    },
    45000,
    "compiled daemon ready",
  );
  start(
    [
      commandPath("node"),
      "node_modules/vite/bin/vite.js",
      "preview",
      "packages/control",
      "--outDir",
      ui,
      "--port",
      String(controlPort),
      "--strictPort",
      "--host",
      "127.0.0.1",
    ],
    {
      AGENT_CANVAS_DAEMON_PORT: String(daemonPort),
      AGENT_CANVAS_CONTROL_PORT: String(controlPort),
    },
  );
  await wait(
    async () => {
      try {
        return (await fetch(origin)).ok;
      } catch {
        return false;
      }
    },
    20000,
    "production UI ready",
  );
  browser = await chromium.launch({
    executablePath:
      process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
  });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(15000);
  await page.addInitScript(() => {
    const evidence = (window.__terminalEvidence = {
      cores: new WeakMap(),
      coreCount: 0,
      snapshots: [],
      sockets: [],
      sent: [],
    });
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(...args) {
        super(...args);
        evidence.sockets.push(this);
      }
      send(data) {
        evidence.sent.push({
          at: Date.now(),
          url: this.url,
          data:
            typeof data === "string"
              ? data
              : ArrayBuffer.isView(data)
                ? new TextDecoder().decode(data)
                : "[binary]",
        });
        super.send(data);
      }
    };
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${origin}/?view=sessions&sessionId=${sessionId}`);
  await rendered("CANVAS_PTY_READY");
  console.log("Actual recovered PTY visible in Ghostty.");
  const primary = page.getByTestId("session-primary-terminal");
  const canvas = await primary.locator("canvas").elementHandle();
  const input = primary.locator("[data-terminal-input]");
  await input.focus();
  assert.equal(await input.evaluate((el) => document.activeElement === el), true);
  await page.keyboard.type("printf 'ACTUAL_%s\\n' PTY");
  await page.keyboard.press("Enter");
  await rendered("ACTUAL_PTY");
  assert.ok(capture().includes("ACTUAL_PTY"));
  evidence.scenarios.push(
    "Compiled daemon recovers actual rmux shell; Ghostty renders browser-entered command output",
  );
  const firstGeometry = geometry();
  evidence.geometry.push({ phase: "primary-wide", ...firstGeometry });
  const initialSocketCount = await page.evaluate(
    () => window.__terminalEvidence.sockets.filter((s) => s.url.includes("/terminal")).length,
  );
  await page.getByRole("radio", { name: "Activity", exact: true }).click();
  assert.equal(await primary.evaluate((el) => getComputedStyle(el).display), "none");
  const hiddenBefore = geometry();
  const sentBefore = await page.evaluate(() => window.__terminalEvidence.sent.length);
  await page.setViewportSize({ width: 900, height: 700 });
  await Bun.sleep(450);
  assert.deepEqual(geometry(), hiddenBefore, "Hidden primary pane must not resize shared PTY");
  const hiddenFrames = await page.evaluate(
    (n) => window.__terminalEvidence.sent.slice(n),
    sentBefore,
  );
  assert.ok(
    !hiddenFrames.some((f) => typeof f.data === "string" && f.data.includes('"type":"resize"')),
    "Hidden pane emitted no resize",
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole("button", { name: "Show session panel", exact: true }).click();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await page.getByText("example.txt", { exact: true }).first().waitFor();
  assert.deepEqual(
    geometry(),
    hiddenBefore,
    "Review-only panel leaves inactive shared PTY unchanged",
  );
  await page
    .locator(".right-panel-tabs-astryx")
    .getByRole("button", { name: "Terminal", exact: true })
    .click();
  await page.locator(".right-panel-content-astryx [data-terminal-input]").focus();
  await page.keyboard.type("printf 'PANEL_%s\\n' PTY");
  await page.keyboard.press("Enter");
  await rendered("PANEL_PTY");
  evidence.geometry.push({ phase: "right-panel-visible", ...geometry() });
  await page.getByRole("button", { name: "Close panel", exact: true }).click();
  await page.getByRole("radio", { name: "Terminal", exact: true }).click();
  await rendered("ACTUAL_PTY");
  assert.equal(
    await primary.locator("canvas").evaluate((el, previous) => el === previous, canvas),
    true,
    "Primary Ghostty canvas stays mounted across Activity/Review/Terminal switches",
  );
  await input.focus();
  await page.keyboard.type("printf 'PRIMARY_RETURN_%s\\n' PTY");
  await page.keyboard.press("Enter");
  await rendered("PRIMARY_RETURN_PTY");
  await page.keyboard.press("F6");
  await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "listbox");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.hasAttribute("data-terminal-input"));
  evidence.scenarios.push(
    "F6 moves terminal focus to the session list; Enter returns focus to the live terminal",
  );
  console.log("Activity/Review/Terminal and inactive geometry checks passed.");
  evidence.scenarios.push(
    "Activity/Review/Terminal switches preserve primary Ghostty canvas; hidden panes do not resize PTY",
  );
  for (const theme of ["light", "dark"])
    for (const width of [1440, 390]) {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 1000 });
      await Bun.sleep(350);
      await input.focus();
      await page.keyboard.type(`printf 'SIZE_%s\\n' ${theme}_${width}`);
      await page.keyboard.press("Enter");
      await rendered(`SIZE_${theme}_${width}`);
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        "No horizontal page overflow",
      );
      evidence.geometry.push({ phase: `primary-${theme}-${width}`, ...geometry() });
      const path = `/tmp/agent-canvas-terminal-${theme}-${width}.png`;
      await page.screenshot({ path, fullPage: true });
      evidence.screenshots.push(path);
    }
  const beforeReconnect = await page.evaluate(() => window.__terminalEvidence.sockets.length);
  await page.evaluate(() => {
    for (const socket of window.__terminalEvidence.sockets)
      if (socket.readyState === WebSocket.OPEN && socket.url.includes("/terminal"))
        socket.close(1000, "Owned acceptance reconnect");
  });
  await page.waitForFunction((n) => window.__terminalEvidence.sockets.length > n, beforeReconnect);
  await rendered("SIZE_dark_390");
  await input.focus();
  await page.keyboard.type("printf 'RECONNECTED_%s\\n' PTY");
  await page.keyboard.press("Enter");
  await rendered("RECONNECTED_PTY");
  assert.ok(capture().includes("RECONNECTED_PTY"));
  await page.reload();
  await rendered("RECONNECTED_PTY");
  await page.locator("[data-terminal-input]").first().focus();
  await page.keyboard.type("printf 'REFRESH_%s\\n' PTY");
  await page.keyboard.press("Enter");
  await rendered("REFRESH_PTY");
  assert.ok(capture().includes("REFRESH_PTY"));
  evidence.scenarios.push(
    "Wide/narrow light/dark actual PTY input and renderer baseline",
    "WebSocket reconnect retains PTY output and accepts new input",
    "Full browser refresh recovers rmux screen and accepts new input",
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await page.getByRole("radio", { name: "Activity", exact: true }).click();
  await page.getByRole("button", { name: "Use classic conversation", exact: true }).click();
  await page.getByRole("button", { name: "Use coding conversation", exact: true }).click();
  await page.evaluate(() => {
    window.__terminalEvidence.snapshots = [];
  });
  await page.getByRole("radio", { name: "Terminal", exact: true }).click();
  await rendered("REFRESH_PTY");
  evidence.scenarios.push(
    "After stopping the owned shell, classic/coding presentation toggles retain recorded terminal replay; live PTY sessions intentionally expose terminal controls instead of the composer toggle",
  );
  evidence.initialSocketCount = initialSocketCount;
  evidence.pageErrors = errors;
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      scenarios: evidence.scenarios,
      geometry: evidence.geometry,
      screenshots: evidence.screenshots,
    }),
  );
} catch (error) {
  evidence.error = error.message;
  evidence.logs = logs.slice(-10000);
  if (page) {
    evidence.pageText = (
      await page
        .locator("body")
        .innerText()
        .catch(() => "")
    ).slice(-9000);
    await page
      .screenshot({ path: "/tmp/agent-canvas-terminal-failure.png", fullPage: true })
      .catch(() => {});
  }
  throw error;
} finally {
  evidence.finishedAt = new Date().toISOString();
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2));
  await browser?.close();
  for (const child of children.reverse()) {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await Promise.race([child.exited, Bun.sleep(2500)]);
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await child.exited;
      }
    }
  }
  terminal?.kill();
  await rm(directory, { recursive: true, force: true });
  console.log(`Evidence: ${evidencePath}`);
}
function start(args, env) {
  const child = Bun.spawn(args, {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.push(child);
  for (const stream of [child.stdout, child.stderr])
    void (async () => {
      for await (const chunk of stream) logs = (logs + Buffer.from(chunk).toString()).slice(-16000);
    })();
  return child;
}
function run(args) {
  const result = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode) throw Error(result.stderr.toString());
  return result.stdout.toString();
}
function capture() {
  const { socketName, sessionName } = terminal.rmuxEndpoint();
  return run([
    commandPath("rmux"),
    "-L",
    socketName,
    "capture-pane",
    "-p",
    "-S",
    "-200",
    "-t",
    sessionName,
  ]);
}
function geometry() {
  const { socketName, sessionName } = terminal.rmuxEndpoint();
  const [cols, rows] = run([
    commandPath("rmux"),
    "-L",
    socketName,
    "display-message",
    "-p",
    "-t",
    sessionName,
    "#{pane_width}:#{pane_height}",
  ])
    .trim()
    .split(":")
    .map(Number);
  return { cols, rows };
}
async function rendered(text) {
  await page.waitForFunction(
    (needle) => window.__terminalEvidence.snapshots.at(-1)?.text.includes(needle),
    text,
    { timeout: 20000 },
  );
}
async function freePort() {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = s.port;
  await s.stop(true);
  assert.ok(![4127, 43187, 5173, 5417, 5418, 5733].includes(port));
  return port;
}
async function wait(fn, ms, label) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await Bun.sleep(150);
  }
  throw Error(`Timed out: ${label}`);
}

async function bounded(work, ms, label) {
  let timer;
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(`Timed out: ${label}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
