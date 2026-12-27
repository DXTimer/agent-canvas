// Actual signed owner/controller daemon routing, rmux shell PTY and production Ghostty browser.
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
if (process.env.AGENT_CANVAS_LIVE_REMOTE_TERMINAL !== "1") {
  console.log(
    "Skipped: set AGENT_CANVAS_LIVE_REMOTE_TERMINAL=1 for actual rmux/compiled daemon/browser acceptance.",
  );
  process.exit(0);
}
const directory = await realpath(await mkdtemp(join(tmpdir(), "canvas-remote-terminal-")));
const workspace = join(directory, "workspace"),
  data = join(directory, "owner-data"),
  controllerData = join(directory, "controller-data"),
  home = join(directory, "home"),
  ui = join(directory, "ui");
const hostId = `terminal-owner-${randomUUID()}`,
  controllerId = `terminal-controller-${randomUUID()}`,
  sessionId = `remote-terminal-${randomUUID()}`;
const ownerPort = await freePort(),
  daemonPort = await freePort(),
  controlPort = await freePort(),
  origin = `http://127.0.0.1:${controlPort}`,
  daemonOrigin = `http://127.0.0.1:${daemonPort}`,
  ownerOrigin = `http://127.0.0.1:${ownerPort}`;
const evidencePath = "/tmp/agent-canvas-remote-terminal-evidence.json";
const evidence = {
  startedAt: new Date().toISOString(),
  acceptance: "actual /bin/sh + rmux + two signed compiled daemons + production Ghostty",
  ownerHostId: hostId,
  controllerHostId: controllerId,
  ports: [ownerPort, daemonPort, controlPort],
  sessionId,
  scenarios: [],
  screenshots: [],
  geometry: [],
};
let terminal, browser, page;
let logs = "";
const children = [];
try {
  for (const path of [workspace, data, controllerData, home])
    await mkdir(path, { recursive: true, mode: 0o700 });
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
  const controllerDb = new Database(join(controllerData, "agent-canvas.sqlite"));
  initializeDaemonDatabase(controllerDb);
  controllerDb.close();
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
  const daemonBytes = await readFile("dist/agent-canvas-daemon");
  evidence.compiledSha256 = createHash("sha256").update(daemonBytes).digest("hex");
  // Pin both daemons to the measured artifact even if another task rebuilds dist.
  const privateDaemon = join(directory, "agent-canvas-daemon");
  await writeFile(privateDaemon, daemonBytes, { mode: 0o700 });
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
  start([privateDaemon], {
    AGENT_CANVAS_DATA_DIR: data,
    AGENT_CANVAS_HOST_ID: hostId,
    AGENT_CANVAS_DAEMON_PORT: String(ownerPort),
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_ALLOWED_ROOTS: workspace,
    AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: `${origin},http://localhost:${controlPort}`,
    CODEX_HOME: home,
  });
  start([privateDaemon], {
    AGENT_CANVAS_DATA_DIR: controllerData,
    AGENT_CANVAS_HOST_ID: controllerId,
    AGENT_CANVAS_DAEMON_PORT: String(daemonPort),
    AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
    AGENT_CANVAS_ALLOWED_ROOTS: workspace,
    AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: `${origin},http://localhost:${controlPort}`,
    CODEX_HOME: home,
  });
  await wait(
    async () => {
      try {
        return (
          (await fetch(`${daemonOrigin}/health`)).ok && (await fetch(`${ownerOrigin}/health`)).ok
        );
      } catch {
        return false;
      }
    },
    45000,
    "compiled daemon ready",
  );
  const token = await json(`${ownerOrigin}/api/pairing/token`, post());
  await json(
    `${daemonOrigin}/api/hosts`,
    post({
      address: ownerOrigin,
      user: "acceptance",
      auth: { kind: "key", keyPathOrValue: "unused-token-pairing" },
      pairingToken: token.token,
      trust: {
        approvedRoots: [directory],
        allowedRuntimeAdapters: ["codex-cli"],
        terminalPermission: true,
        readOnly: false,
        allowedSourceSensitivities: ["public", "internal"],
      },
    }),
  );
  evidence.scenarios.push(
    "Two actual loopback daemons paired through native signed host protocol; only owner stores the shell session",
  );
  assert.equal(localSessionCount(controllerData), 0);
  evidence.beforeBrowserProbes = await endpointProbes();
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
  evidence.network = [];
  evidence.invalidSessionRequests = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/sessions//"))
      evidence.invalidSessionRequests.push(request.url());
  });
  const pendingRequests = new Set();
  page.on("request", (request) => pendingRequests.add(request.url()));
  page.on("requestfinished", (request) => pendingRequests.delete(request.url()));
  page.on("requestfailed", (request) => pendingRequests.delete(request.url()));
  evidence.pendingRequests = pendingRequests;
  page.on("requestfailed", (req) =>
    evidence.network.push({ kind: "failed", url: req.url(), reason: req.failure()?.errorText }),
  );
  page.on("response", (response) => {
    if (response.status() >= 400)
      evidence.network.push({ kind: "response", url: response.url(), status: response.status() });
  });
  page.on("websocket", (socket) => {
    const observation = {
      kind: "websocket",
      url: socket.url(),
      received: [],
      sent: [],
      closed: false,
    };
    evidence.network.push(observation);
    socket.on("framereceived", (event) => {
      observation.received.push(String(event.payload).slice(0, 160));
      if (observation.received.length > 12) observation.received.shift();
    });
    socket.on("framesent", (event) => {
      observation.sent.push(String(event.payload).slice(0, 160));
      if (observation.sent.length > 12) observation.sent.shift();
    });
    socket.on("close", () => (observation.closed = true));
    socket.on("socketerror", (error) => (observation.error = String(error)));
  });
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
  await page.getByRole("button", { name: "Close panel", exact: true }).click();
  const diffResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/sessions/${sessionId}/review/diff` &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  const response = await diffResponse;
  assert.equal(response.status(), 200);
  assert.ok(!response.url().includes(`:${ownerPort}/`));
  const { snapshot } = await response.json();
  const nativeHead = run(["git", "-C", workspace, "rev-parse", "HEAD"]).trim();
  assert.equal(snapshot.sessionId, sessionId);
  assert.equal(snapshot.baseCommit, nativeHead);
  assert.equal(
    run(["git", "-C", workspace, "show", `${snapshot.headCommit}:example.txt`]),
    "after\n",
  );
  assert.equal(
    run(["git", "-C", workspace, "show", `${snapshot.baseCommit}:example.txt`]),
    "before\n",
  );
  assert.equal(run(["git", "-C", workspace, "rev-parse", "HEAD"]).trim(), nativeHead);
  assert.deepEqual(
    snapshot.files.map((file) => file.path),
    ["example.txt"],
  );
  const lines = snapshot.files[0].hunks.flatMap((hunk) => hunk.lines);
  assert.ok(lines.some((line) => line.kind === "del" && line.text === "before"));
  assert.ok(lines.some((line) => line.kind === "add" && line.text === "after"));
  assert.ok(run(["git", "-C", workspace, "diff", "--", "example.txt"]).includes("+after"));
  await page.locator("[data-line]").filter({ hasText: "before" }).first().waitFor();
  await page.locator("[data-line]").filter({ hasText: "after" }).first().waitFor();
  await page.locator('[data-column-number="1"]').first().click();
  const commentBody = "Keep this remote review anchored to the original line.";
  await page.getByRole("textbox", { name: "Review comment", exact: true }).fill(commentBody);
  const reviewScreenshot = "/tmp/agent-canvas-remote-review-wide-comment.png";
  await page.screenshot({ path: reviewScreenshot, fullPage: true });
  evidence.screenshots.push(reviewScreenshot);
  const commentResponse = page.waitForResponse(
    (value) =>
      new URL(value.url()).pathname === `/api/sessions/${sessionId}/review/comments` &&
      value.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Add to message", exact: true }).click();
  const savedResponse = await commentResponse;
  assert.equal(savedResponse.status(), 200);
  const { comment } = await savedResponse.json();
  assert.equal(comment.snapshotId, snapshot.id);
  assert.equal(comment.path, "example.txt");
  assert.equal(comment.side, "old");
  assert.equal(comment.line, 1);
  assert.equal(comment.body, commentBody);
  await page.getByText("Review comment added to your message.", { exact: true }).waitFor();
  for (const endpoint of [ownerOrigin, daemonOrigin]) {
    const saved = await json(
      `${endpoint}/api/sessions/${sessionId}/review/comments?snapshotId=${encodeURIComponent(snapshot.id)}`,
    );
    assert.deepEqual(saved.comments, [comment]);
  }
  const reviewContext = await page.evaluate((id) => {
    const memory = JSON.parse(localStorage.getItem(`agent-canvas:composer:v1:session:${id}`));
    return memory.draft.document.content
      .flatMap((paragraph) => paragraph.content ?? [])
      .find((node) => node.type === "contextReference")?.attrs.context;
  }, sessionId);
  assert.equal(reviewContext.revision, snapshot.id);
  assert.equal(reviewContext.startLine, 1);
  assert.equal(reviewContext.path, "example.txt");
  assert.ok(reviewContext.text.includes(`Head ${snapshot.headCommit}`));
  assert.ok(reviewContext.text.includes("old side, line 1"));
  assert.ok(reviewContext.text.includes(commentBody));
  evidence.remoteReview = {
    snapshotId: snapshot.id,
    headCommit: snapshot.headCommit,
    branchHead: nativeHead,
    comment,
    context: reviewContext,
  };
  evidence.scenarios.push(
    "Remote Review renders actual owner Git diff through controller; UI line comment persists on owner and becomes revision-bound composer context",
  );
  console.log("Actual remote Git diff and revision-bound comment passed.");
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
      const path = `/tmp/agent-canvas-remote-terminal-${theme}-${width}.png`;
      await page.screenshot({ path, fullPage: true });
      evidence.screenshots.push(path);
    }
  evidence.phase = "socket reconnect";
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
  evidence.phase = "browser refresh";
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
  await page.locator("[data-terminal-input]").first().focus();
  await page.keyboard.type("sleep 30 && printf 'NOT_INTERRUPT_%s\\n' FINISHED");
  await page.keyboard.press("Enter");
  await Bun.sleep(300);
  await page.keyboard.press("Control+c");
  await page.keyboard.type("printf 'REMOTE_INTERRUPT_%s\\n' OK");
  await page.keyboard.press("Enter");
  await rendered("REMOTE_INTERRUPT_OK");
  assert.ok(capture().includes("REMOTE_INTERRUPT_OK"));
  assert.ok(!capture().includes("NOT_INTERRUPT_FINISHED"));
  evidence.scenarios.push(
    "Browser Ctrl-C reaches owner shell PTY and interrupts foreground sleep while shell remains interactive",
  );
  const terminalSockets = await page.evaluate(() =>
    window.__terminalEvidence.sockets.filter((s) => s.url.includes("/terminal")).map((s) => s.url),
  );
  assert.ok(terminalSockets.length > 0);
  assert.ok(
    terminalSockets.every((url) => !url.includes(`:${ownerPort}/`)),
    "Browser must connect through controller, not directly to owner",
  );
  evidence.browserTerminalSockets = terminalSockets;
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await wait(() => ownerSessionStatus() === "stopped", 15000, "remote owner session stopped");
  assert.equal(localSessionCount(controllerData), 0);
  assert.equal(terminalAlive(), false);
  await page.getByRole("radio", { name: "Activity", exact: true }).click();
  await page.getByRole("button", { name: "More composer controls", exact: true }).click();
  await page.getByRole("menuitem", { name: "Composer settings", exact: true }).click();
  await page.getByRole("button", { name: "Use classic conversation", exact: true }).click();
  await page.getByRole("button", { name: "Use coding conversation", exact: true }).click();
  const composer = page.getByRole("textbox", { name: "Session follow-up", exact: true });
  await composer.getByText("example.txt:1", { exact: true }).waitFor();
  evidence.remoteReview.composerChipVisibleAfterRefreshAndStop = true;
  const reviewContextScreenshot = "/tmp/agent-canvas-remote-review-composer-context.png";
  await page.screenshot({ path: reviewContextScreenshot, fullPage: true });
  evidence.screenshots.push(reviewContextScreenshot);
  evidence.scenarios.push(
    "Saved remote review context survives browser refresh and renders as a composer chip after owner Stop; no prompt sent",
  );
  evidence.scenarios.push(
    "Browser Stop routes through controller to owner; owner row stopped and actual owned rmux session removed, no controller session copy",
  );
  evidence.finalProbes = await endpointProbes();
  assert.ok(
    evidence.finalProbes.every((probe) => probe.status === 200),
    "Owner and forwarded controller APIs remain available after refresh and Stop",
  );
  assert.ok(
    !logs.includes("MaxListenersExceededWarning"),
    "No recursive event-stream listener growth",
  );
  assert.deepEqual(
    evidence.invalidSessionRequests,
    [],
    "Remote hydration must not request an empty session identity",
  );
  evidence.result = "passed";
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
  evidence.pendingRequests = Array.from(evidence.pendingRequests ?? []);
  evidence.pageState = await page?.evaluate(() => ({
    url: location.href,
    snapshots: window.__terminalEvidence?.snapshots.slice(-2),
    fonts: document.fonts.status,
    sockets: window.__terminalEvidence?.sockets.map((s) => ({ url: s.url, state: s.readyState })),
    resources: performance
      .getEntriesByType("resource")
      .map((r) => ({ name: r.name, duration: r.duration }))
      .slice(-30),
  }));
  evidence.failureProbes = await endpointProbes();
  evidence.ownerStatus = ownerSessionStatus();
  evidence.ownerTerminalAlive = terminalAlive();
  evidence.ownerCapture = terminalAlive() ? capture().slice(-4000) : "";
  evidence.logs = logs.slice(-10000);
  if (page) {
    evidence.pageText = (
      await page
        .locator("body")
        .innerText()
        .catch(() => "")
    ).slice(-9000);
    await page
      .screenshot({ path: "/tmp/agent-canvas-remote-terminal-failure.png", fullPage: true })
      .catch(() => {});
  }
  throw error;
} finally {
  evidence.pendingRequests = Array.from(evidence.pendingRequests ?? []);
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
  evidence.awaitingRendered = text;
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

function localSessionCount(path) {
  const db = new Database(join(path, "agent-canvas.sqlite"), { readonly: true });
  try {
    return db.query("SELECT COUNT(*) AS n FROM sessions WHERE id = ?").get(sessionId).n;
  } finally {
    db.close();
  }
}
function ownerSessionStatus() {
  const db = new Database(join(data, "agent-canvas.sqlite"), { readonly: true });
  try {
    return db.query("SELECT status FROM sessions WHERE id = ?").get(sessionId)?.status;
  } finally {
    db.close();
  }
}
function terminalAlive() {
  const { socketName, sessionName } = terminal.rmuxEndpoint();
  return (
    Bun.spawnSync([commandPath("rmux"), "-L", socketName, "has-session", "-t", sessionName], {
      stdout: "pipe",
      stderr: "pipe",
    }).exitCode === 0
  );
}
function post(body) {
  return {
    method: "POST",
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  };
}
async function json(url, init) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  const text = await response.text();
  if (!response.ok)
    throw Error(`${new URL(url).pathname}: ${response.status} ${text.slice(0, 1000)}`);
  return text ? JSON.parse(text) : {};
}

async function endpointProbes() {
  return await Promise.all(
    [ownerOrigin, daemonOrigin].flatMap((origin) =>
      [
        "/health",
        `/api/sessions/${sessionId}/runtime-events`,
        `/api/sessions/${sessionId}/review/checkpoints`,
      ].map(async (path) => {
        const at = Date.now();
        try {
          const response = await fetch(`${origin}${path}`, { signal: AbortSignal.timeout(3000) });
          const body = await response.text();
          return {
            origin,
            path,
            status: response.status,
            bytes: body.length,
            elapsed: Date.now() - at,
          };
        } catch (error) {
          return { origin, path, error: error.message, elapsed: Date.now() - at };
        }
      }),
    ),
  );
}
