import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { chromium, webkit, type Page } from "playwright-core";
import type { HostRecord, SessionRecord } from "@agent-canvas/shared";
import { RmuxControlTerminalBackend } from "../../../../daemon/src/terminal/rmux-terminal-backend";
import {
  broadcastTerminalOutput,
  closeTerminalClients,
} from "../../../../daemon/src/terminal/client-connections";
import { configureTerminalWebSocketUpgrade } from "../../../../daemon/src/terminal/websocket-upgrade";
import { terminalRuntimeEnv } from "../../../../daemon/src/terminal/runtime-args";
import { commandPath } from "../../../../daemon/src/system/commands";
import { shellCommand } from "../../../../daemon/src/terminal/rmux-control-helpers";
import type { GhosttySnapshot } from "./ghostty/core";

declare global {
  interface Window {
    terminalEvidence: {
      snapshots: GhosttySnapshot[];
      synchronizedSnapshots: number;
      geometry: { width: number; height: number; originY: number };
      measurePerformance: boolean;
      timings: { kind: string; at: number; duration: number; text?: string }[];
      inputs: string[];
      sockets: WebSocket[];
      listFocus: number;
      mounts: number;
      cleanups: number;
      cursorEvents?: { type: string; cursor: string }[];
    };
    holdTerminalActivity(hold: boolean): void;
    setTestDesktopActivity(visible: boolean): void;
    disposeTerminalFixture(): void;
    writeTerminalBurst(data: string): void;
  }
}

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const useWebKit = process.env.AGENT_CANVAS_GHOSTTY_BROWSER === "webkit";
const canRun = existsSync(useWebKit ? webkit.executablePath() : chrome) && !!commandPath("rmux");

function requireShutdownAcknowledgments(stopped: PromiseSettledResult<unknown>[]) {
  const failures = stopped.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length)
    throw new AggregateError(failures, "Browser fixture terminals did not stop.");
}

async function browserHarness(
  run: (
    page: Page,
    context: {
      sessionId: string;
      terminal: RmuxControlTerminalBackend;
      resizes: { cols: number; rows: number }[];
      output: () => string;
      attachTerminal: () => void;
    },
  ) => Promise<void>,
  environment: NodeJS.ProcessEnv = process.env,
  options: { startupArchive?: string; onReadArchive?: () => void; deviceScaleFactor?: number } = {},
) {
  const bundle = await Bun.build({
    entrypoints: [`${import.meta.dir}/ghostty.browser-fixture.tsx`],
    target: "browser",
    minify: true,
    define: { "process.env.NODE_ENV": JSON.stringify("production"), "import.meta.env": "{}" },
  });
  expect(bundle.success).toBe(true);
  const assets = new Map<string, { bytes: Buffer; type: string }>(
    await Promise.all(
      bundle.outputs.map(
        async (output) =>
          [
            `/${basename(output.path)}`,
            { bytes: Buffer.from(await output.arrayBuffer()), type: output.type },
          ] as const,
      ),
    ),
  );
  const sessionId = `ghostty-browser-${process.pid}-${Date.now()}`;
  const resizes: { cols: number; rows: number }[] = [];
  class ObservedTerminal extends RmuxControlTerminalBackend {
    override resize(cols: number, rows: number) {
      if (this.rmuxEndpoint().sessionName === `agent-canvas-${sessionId}`) {
        resizes.push({ cols, rows });
      }
      super.resize(cols, rows);
    }
  }
  const start = (id: string) =>
    new ObservedTerminal(id, "/bin/sh", ["-i"], {
      cwd: process.cwd(),
      env: { ...environment, PS1: "GHOSTTY> ", TERM: "xterm-256color" },
      cols: 100,
      rows: 30,
    });
  const terminal = start(sessionId);
  const second = start(`${sessionId}-second`);
  let output = "";
  terminal.onData((text, sequence) => {
    output += text;
    broadcastTerminalOutput(sessionId, text, sequence);
  });
  second.onData((text, sequence) => broadcastTerminalOutput(`${sessionId}-second`, text, sequence));
  const host = { id: "ghostty-test-host" } as HostRecord;
  const liveTerminals = new Map([
    [sessionId, terminal],
    [`${sessionId}-second`, second],
  ]);
  if (options.startupArchive !== undefined) liveTerminals.delete(sessionId);
  const server = createServer((request, response) => {
    const path = new URL(request.url!, "http://localhost").pathname;
    const asset = assets.get(path);
    if (asset) {
      response.writeHead(200, { "Content-Type": asset.type });
      response.end(asset.bytes);
      return;
    }
    if (/^\/(vendor|fonts)\/[\w.-]+$/.test(path)) {
      const file = `${import.meta.dir}/ghostty${path}`;
      if (existsSync(file)) {
        response.writeHead(200, {
          "Content-Type": path.endsWith(".wasm") ? "application/wasm" : "font/woff2",
        });
        response.end(readFileSync(file));
        return;
      }
    }
    if (path.endsWith("/terminal-log")) {
      response.writeHead(200, { "Content-Type": "text/plain" });
      response.end("RECORDED_SESSION\r\n");
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(
      '<!doctype html><html><head><link rel="stylesheet" href="/ghostty.browser-fixture.css"></head><body><main id="root"></main><script type="module" src="/ghostty.browser-fixture.js"></script></body></html>',
    );
  });
  configureTerminalWebSocketUpgrade({
    server,
    bindHost: "127.0.0.1",
    port: 0,
    localHostId: host.id,
    liveTerminalSessions: liveTerminals,
    getSession: (id) =>
      [sessionId, `${sessionId}-second`].includes(id)
        ? ({ id, status: "running" } as SessionRecord)
        : undefined,
    listHosts: () => [host],
    upsertHost: () => host,
    assertLocalWritable: () => {},
    assertHostWritable: () => {},
    assertTerminalAllowed: () => {},
    readLocalTerminalLog: () => {
      options.onReadArchive?.();
      return options.startupArchive ?? "";
    },
    getTrustRecord: () => undefined,
    signedRequestHeaders: () => new Headers(),
    pingIntervalMs: 1000,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  const browser = useWebKit
    ? await webkit.launch({ headless: true })
    : await chromium.launch({ headless: true, executablePath: chrome });
  try {
    const context = await browser.newContext({
      viewport: { width: 1100, height: 720 },
      deviceScaleFactor: options.deviceScaleFactor ?? 1,
      ...(useWebKit ? {} : { permissions: ["clipboard-read", "clipboard-write"] }),
    });
    const page = await context.newPage();
    if (environment.AGENT_CANVAS_TEST_DESKTOP_ACTIVITY === "1") {
      // Only the macOS event bridge is simulated; the PTY, socket, WASM and
      // React lifecycle below are real. Native banner acceptance is separate.
      await page.addInitScript(() => {
        let visible = true;
        const handlers = new Set<
          (event: { payload: { visible: boolean; focused: boolean } }) => void
        >();
        Object.assign(window, {
          __TAURI__: {
            core: {
              invoke: async (command: string) =>
                command === "desktop_activity" ? { visible, focused: visible } : undefined,
            },
            event: {
              listen: async (
                _name: string,
                handler: (event: { payload: { visible: boolean; focused: boolean } }) => void,
              ) => {
                handlers.add(handler);
                return () => handlers.delete(handler);
              },
            },
          },
        });
        window.setTestDesktopActivity = (next) => {
          visible = next;
          for (const handler of handlers) handler({ payload: { visible, focused: visible } });
        };
      });
    }
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    // Exercise failure + retry and prove no live socket opens before WASM works.
    await page.route(
      "**/vendor/ghostty-vt.wasm",
      (route) => route.fulfill({ status: 503, body: "Temporary failure" }),
      { times: 1 },
    );
    await page.goto(`http://127.0.0.1:${address.port}/?session=${sessionId}`);
    await page.getByText("Terminal could not load", { exact: true }).waitFor();
    expect(await page.evaluate(() => window.terminalEvidence.sockets.length)).toBe(0);
    await page.getByRole("button", { name: "Retry terminal", exact: true }).click();
    try {
      if (options.startupArchive === undefined) await rendered(page, "GHOSTTY>");
      else
        await page.waitForFunction(
          () =>
            window.terminalEvidence.sockets.some(
              (socket) => socket.readyState === WebSocket.OPEN,
            ) && window.terminalEvidence.snapshots.length > 0,
        );
    } catch (error) {
      console.error(
        "Ghostty startup:",
        await page.locator("body").innerText(),
        errors,
        await page.evaluate(() => ({
          sockets: window.terminalEvidence.sockets.map((s) => ({
            url: s.url,
            state: s.readyState,
          })),
          snapshots: window.terminalEvidence.snapshots.at(-1),
        })),
      );
      throw error;
    }
    try {
      await run(page, {
        sessionId,
        terminal,
        resizes,
        output: () => output,
        attachTerminal: () => liveTerminals.set(sessionId, terminal),
      });
    } catch (error) {
      console.error(
        "Last terminal screen:",
        await page.evaluate(() =>
          window.terminalEvidence.snapshots
            .at(-1)
            ?.rowData.map((row) => row.text)
            .join("\n"),
        ),
      );
      if (process.env.AGENT_CANVAS_GHOSTTY_SCREENSHOT)
        await page.screenshot({ path: process.env.AGENT_CANVAS_GHOSTTY_SCREENSHOT });
      throw error;
    }
    expect(errors).toEqual([]);
    await page.evaluate(() => window.disposeTerminalFixture());
  } finally {
    try {
      await browser.close();
    } finally {
      closeTerminalClients(sessionId);
      closeTerminalClients(`${sessionId}-second`);
      const stopped = await Promise.allSettled([terminal.stop(), second.stop()]);
      server.closeAllConnections();
      server.close();
      requireShutdownAcknowledgments(stopped);
    }
  }
}

test.skipIf(!canRun)(
  "Ghostty resume waits for the real terminal without painting its historical archive",
  async () => {
    const archivePath = process.env.AGENT_CANVAS_GHOSTTY_STARTUP_ARCHIVE_PATH;
    const archive = archivePath
      ? readFileSync(archivePath, "utf8")
      : Array.from(
          { length: 250 },
          (_, index) => `\x1b[?2026h\x1b[2J\x1b[HOLD_FRAME_${index}\x1b[?2026l`,
        ).join("");
    let logReads = 0;
    await browserHarness(
      async (page, { terminal, attachTerminal }) => {
        expect(logReads).toBe(0);
        expect(await page.evaluate(() => window.terminalEvidence.snapshots.length)).toBeLessThan(
          10,
        );
        attachTerminal();
        terminal.write("printf '\\033[2J\\033[HLIVE_AFTER_RESUME\\n'\n");
        await rendered(page, "LIVE_AFTER_RESUME");
        await page.locator("[data-terminal-input]").focus();
        await page.keyboard.type("printf 'INPUT_AFTER_%s\\n' RESUME");
        await page.keyboard.press("Enter");
        await rendered(page, "INPUT_AFTER_RESUME");
        expect(logReads).toBe(0);
      },
      process.env,
      { startupArchive: archive, onReadArchive: () => logReads++ },
    );
  },
  30_000,
);

test.skipIf(!canRun)(
  "Ghostty archived replay paints the final synchronized frame without replaying historical paints",
  async () => {
    await browserHarness(async (page) => {
      const log = Array.from(
        { length: 250 },
        (_, index) => `\x1b[?2026h\x1b[2J\x1b[HARCHIVED_FRAME_${index}\x1b[?2026l`,
      ).join("");
      await page.route("**/terminal-log", (route) =>
        route.fulfill({ status: 200, contentType: "text/plain", body: log }),
      );
      await page.evaluate(() => {
        window.terminalEvidence.snapshots.length = 0;
      });
      await page.getByRole("button", { name: "Replay", exact: true }).click();
      await rendered(page, "ARCHIVED_FRAME_249");
      const screens = await page.evaluate(() =>
        window.terminalEvidence.snapshots.map((snapshot) =>
          snapshot.rowData.map((row) => row.text).join("\n"),
        ),
      );
      expect(screens.length).toBeLessThan(10);
      expect(screens.filter((screen) => /ARCHIVED_FRAME_/.test(screen)).length).toBeGreaterThan(0);
      expect(
        screens
          .filter((screen) => /ARCHIVED_FRAME_/.test(screen))
          .every((screen) => screen.includes("ARCHIVED_FRAME_249")),
      ).toBe(true);
      expect(await page.locator("[data-terminal-input]").getAttribute("readonly")).not.toBeNull();
    });
  },
  20000,
);

test.skipIf(!canRun)(
  "desktop suspension releases an idle viewer and restores the running real PTY",
  async () => {
    await browserHarness(
      async (page, { terminal, output }) => {
        await page.getByRole("button", { name: "Theme", exact: true }).click();
        await page.evaluate(() => {
          window.holdTerminalActivity(true);
          window.setTestDesktopActivity(false);
        });
        await page.waitForTimeout(2200);
        expect(await page.evaluate(() => window.terminalEvidence.cleanups)).toBe(0);
        await page.evaluate(() => window.holdTerminalActivity(false));
        await page.waitForFunction(() => window.terminalEvidence.cleanups === 1);
        // Suspension closes the viewer immediately; the cached engine can stay warm.
        await page.waitForFunction(
          () => window.terminalEvidence.sockets.every((s) => s.readyState === WebSocket.CLOSED),
          undefined,
          { timeout: 5000 },
        );
        const snapshots = await page.evaluate(() => window.terminalEvidence.snapshots.length);
        terminal.writeLine("printf 'BACKGROUND_%s\\n' CONTINUED");
        const deadline = Date.now() + 3000;
        while (!output().includes("BACKGROUND_CONTINUED") && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 20));
        expect(output()).toContain("BACKGROUND_CONTINUED");
        expect(await page.evaluate(() => window.terminalEvidence.snapshots.length)).toBe(snapshots);
        await page.evaluate(() => window.setTestDesktopActivity(true));
        await rendered(page, "BACKGROUND_CONTINUED");
        expect(await page.evaluate(() => window.terminalEvidence.mounts)).toBe(2);
        expect(
          await page
            .locator("[data-terminal-color-scheme]")
            .getAttribute("data-terminal-color-scheme"),
        ).toBe("light");
        expect(
          await page.evaluate(
            () =>
              window.terminalEvidence.sockets.filter((s) => s.readyState === WebSocket.OPEN).length,
          ),
        ).toBe(1);
      },
      { ...process.env, AGENT_CANVAS_TEST_DESKTOP_ACTIVITY: "1" },
    );
  },
  60000,
);

async function rendered(page: Page, text: string, timeout = 15000) {
  await page.waitForFunction(
    (needle) =>
      window.terminalEvidence.snapshots.at(-1)?.rowData.some((row) => row.text.includes(needle)),
    text,
    { timeout },
  );
}

test.skipIf(!canRun)(
  "Ghostty forwards gentle wheel input immediately and batches larger gestures",
  async () => {
    await browserHarness(async (page, { terminal }) => {
      const script = [
        "import os, tty, re",
        "tty.setraw(0)",
        "os.write(1, b'\\x1b[?1049h\\x1b[?1000h\\x1b[?1006h\\x1b[2J\\x1b[HMOUSE_READY')",
        "pending = b''",
        "up = down = 0",
        "while True:",
        " pending += os.read(0, 4096)",
        " while (match := re.search(rb'\\x1b\\[<(64|65);[0-9]+;[0-9]+M', pending)):",
        "  up += match[1] == b'64'",
        "  down += match[1] == b'65'",
        "  pending = pending[match.end():]",
        " os.write(1, ('\\x1b[H\\x1b[2KUP_%d_DOWN_%d' % (up, down)).encode())",
      ].join("\n");
      terminal.writeLine(
        shellCommand([
          "python3",
          "-c",
          `exec(__import__('base64').b64decode('${Buffer.from(script).toString("base64")}'))`,
        ]),
      );
      await rendered(page, "MOUSE_READY");
      await page.mouse.move(450, 300);
      const start = await page.evaluate(() => window.terminalEvidence.inputs.length);
      await page.mouse.wheel(0, -1);
      await rendered(page, "UP_1_DOWN_0", 1000);
      expect(await page.evaluate(() => window.terminalEvidence.inputs.length)).toBe(start + 1);
      await page.mouse.wheel(0, -72);
      await rendered(page, "UP_5_DOWN_0", 1000);
      expect(await page.evaluate(() => window.terminalEvidence.inputs.length)).toBe(start + 2);
      // Reversing direction must not first pay off the old direction's fraction.
      await page.mouse.wheel(0, 1);
      await rendered(page, "UP_5_DOWN_1", 1000);
      await page.waitForTimeout(200);
      await page.mouse.wheel(0, 1);
      await rendered(page, "UP_5_DOWN_2", 1000);
    });
  },
  20000,
);

test.skipIf(!canRun)(
  "Ghostty paints synchronized PTY redraws atomically and recovers from a missing end marker",
  async () => {
    await browserHarness(async (page, { terminal, output }) => {
      const script = [
        "import os, tty",
        "tty.setraw(0)",
        "def frame(data): os.write(1, data)",
        "def next(): os.read(0, 1)",
        "frame(b'\\x1b[?1049h\\x1b[2J\\x1b[HSYNC_OLD_TOP\\x1b[8;1HSYNC_OLD_BOTTOM')",
        "next()",
        "frame(b'\\x1b[?202')",
        "next()",
        "frame(b'6h\\x1b[2J\\x1b[HSYNC_NEW_TOP')",
        "next()",
        "frame(b'\\x1b[8;1HSYNC_NEW_BOTTOM')",
        "next()",
        "frame(b'\\x1b[?2026')",
        "next()",
        "frame(b'l')",
        "next()",
        // An application can crash while holding rendering. Keep the PTY alive
        // but omit the reset to prove that painting eventually recovers.
        "frame(b'\\x1b[?2026h\\x1b[HSYNC_STALLED')",
        "next()",
        "frame(b'\\x1b[9;1HSYNC_AFTER_TIMEOUT')",
        "next()",
      ].join("\n");
      terminal.writeLine(
        shellCommand([
          "python3",
          "-c",
          `exec(__import__('base64').b64decode('${Buffer.from(script).toString("base64")}'))`,
        ]),
      );
      await rendered(page, "SYNC_OLD_BOTTOM");
      const initial = await page.evaluate(() => window.terminalEvidence.snapshots.length);
      terminal.write("s");
      await page.waitForTimeout(50);
      terminal.write("s");
      const deadline = Date.now() + 3000;
      while (!output().includes("\x1b[HSYNC_NEW_TOP") && Date.now() < deadline) await Bun.sleep(10);
      expect(output()).toContain("\x1b[HSYNC_NEW_TOP");
      await page.waitForTimeout(100);
      terminal.write("s");
      await page.waitForTimeout(100);
      terminal.write("s");
      await page.waitForTimeout(100);
      const pending = await page.evaluate(
        (start) =>
          window.terminalEvidence.snapshots
            .slice(start)
            .map((snapshot) => snapshot.rowData.map((row) => row.text).join("\n")),
        initial,
      );
      expect(pending.every((screen) => !screen.includes("SYNC_NEW_"))).toBe(true);
      terminal.write("s");
      await rendered(page, "SYNC_NEW_BOTTOM");
      const committed = await page.evaluate(() => window.terminalEvidence.snapshots.at(-1)!);
      expect(committed.rowData[0]!.text).toBe("SYNC_NEW_TOP");
      expect(committed.rowData[7]!.text).toBe("SYNC_NEW_BOTTOM");
      terminal.write("s");
      await rendered(page, "SYNC_STALLED", 2500);
      terminal.write("s");
      await rendered(page, "SYNC_AFTER_TIMEOUT", 1500);
    });
  },
  20000,
);

test.skipIf(!canRun)(
  "Ghostty paints completed synchronized redraws while a following redraw remains open",
  async () => {
    await browserHarness(async (page, { terminal }) => {
      const script = [
        "import os, tty",
        "tty.setraw(0)",
        "os.write(1, b'\\x1b[?1049h\\x1b[2J\\x1b[HSYNC_BASELINE')",
        "os.read(0, 1)",
        // Both redraws arrive in one PTY write. A frame callback sees the next
        // hold, but the completed redraw must still reach the canvas first.
        "os.write(1, b'\\x1b[?2026h\\x1b[2J\\x1b[HSYNC_COMPLETE_TOP\\x1b[8;1HSYNC_COMPLETE_BOTTOM\\x1b[?2026l\\x1b[?2026h\\x1b[HSYNC_PENDING_TOP')",
        "os.read(0, 1)",
        "os.write(1, b'\\x1b[8;1HSYNC_PENDING_BOTTOM\\x1b[?2026l')",
        "os.read(0, 1)",
      ].join("\n");
      terminal.writeLine(
        shellCommand([
          "python3",
          "-c",
          `exec(__import__('base64').b64decode('${Buffer.from(script).toString("base64")}'))`,
        ]),
      );
      await rendered(page, "SYNC_BASELINE");
      const initial = await page.evaluate(() => window.terminalEvidence.snapshots.length);
      terminal.write("s");
      await rendered(page, "SYNC_COMPLETE_BOTTOM", 500);
      const completed = await page.evaluate(
        (start) =>
          window.terminalEvidence.snapshots
            .slice(start)
            .map((snapshot) => snapshot.rowData.map((row) => row.text).join("\n")),
        initial,
      );
      expect(completed.some((screen) => screen.includes("SYNC_COMPLETE_TOP"))).toBe(true);
      expect(completed.every((screen) => !screen.includes("SYNC_PENDING_"))).toBe(true);
      terminal.write("s");
      await rendered(page, "SYNC_PENDING_BOTTOM", 500);
      expect(await page.evaluate(() => window.terminalEvidence.synchronizedSnapshots)).toBe(0);
    });
  },
  20000,
);

test.skipIf(!canRun)(
  "Ghostty keeps hover and drag cursors stable across application redraws",
  async () => {
    await browserHarness(async (page, { terminal }) => {
      const script = [
        "import os, tty",
        "tty.setraw(0)",
        "def mode(value):",
        " os.write(1, b'\\x1b[?1000l\\x1b[?1002l\\x1b[?1003l' + (b'\\x1b[?1003h' if value == 'ANY' else b'\\x1b[?1002h' if value == 'BUTTON' else b'') + b'\\x1b[4;1H\\x1b[2KCURSOR_MODE_' + value.encode())",
        "os.write(1, b'\\x1b[?1049h\\x1b[?1006h\\x1b[?25l\\x1b[2J\\x1b[HCURSOR_READY\\x1b[2;1Hhttps://example.com/cursor')",
        "mode('ANY')",
        "repaints = 0",
        "events = 0",
        "while True:",
        " data = os.read(0, 4096)",
        " for command, value in [(b'a', 'ANY'), (b'b', 'BUTTON'), (b'n', 'OFF')]:",
        "  if command in data: mode(value)",
        " if b'r' in data:",
        "  repaints += 1",
        "  os.write(1, b'\\x1b[3;1H\\x1b[2KCURSOR_REPAINT_' + str(repaints).encode())",
        " else:",
        "  events += 1",
        "  os.write(1, b'\\x1b[5;1H\\x1b[2KCURSOR_EVENT_' + str(events).encode())",
      ].join("\n");
      terminal.writeLine(
        shellCommand([
          "python3",
          "-c",
          `exec(__import__('base64').b64decode('${Buffer.from(script).toString("base64")}'))`,
        ]),
      );
      await rendered(page, "CURSOR_MODE_ANY");
      const geometry = await page.evaluate(() => {
        const canvas = document.querySelector("canvas")!;
        const bounds = canvas.getBoundingClientRect();
        window.terminalEvidence.cursorEvents = [];
        for (const type of ["pointerdown", "pointermove", "pointerup"]) {
          canvas.addEventListener(type, () => {
            window.terminalEvidence.cursorEvents!.push({
              type,
              cursor: getComputedStyle(canvas).cursor,
            });
          });
        }
        return { left: bounds.left + 4, top: bounds.top, ...window.terminalEvidence.geometry };
      });
      const cursor = () => page.locator("canvas").evaluate((node) => getComputedStyle(node).cursor);
      let repaints = 0;
      const repaint = async (expected: string) => {
        expect(await cursor()).toBe(expected);
        terminal.write("r");
        await rendered(page, `CURSOR_REPAINT_${++repaints}`);
        expect(await cursor()).toBe(expected);
      };
      const move = async (column: number, row: number, expected: string) => {
        await page.mouse.move(
          geometry.left + (column + 0.25) * geometry.width,
          geometry.top + geometry.originY + (row + 0.5) * geometry.height,
        );
        expect(
          await page.evaluate(() => window.terminalEvidence.cursorEvents!.at(-1)?.cursor),
        ).toBe(expected);
        await repaint(expected);
      };

      await move(3, 0, "default");
      await move(40, 0, "default");
      await move(3, 1, "default");
      await page.mouse.down();
      await repaint("default");
      await page.keyboard.down("Shift");
      await move(8, 1, "default");
      await page.keyboard.up("Shift");
      await page.mouse.up();
      await repaint("default");

      // Modifier overrides allow local link feedback and text selection while
      // the application retains mouse tracking for unmodified gestures.
      for (const modifier of ["Shift", "Control", "Meta"]) {
        await page.keyboard.down(modifier);
        await move(4, 1, "pointer");
        await page.keyboard.up(modifier);
        await move(5, 1, "default");
      }
      await page.keyboard.down("Shift");
      await move(0, 0, "text");
      await page.mouse.down();
      await move(6, 0, "text");
      expect(await page.locator("[data-terminal-input]").inputValue()).toBe("CURSOR");
      await move(6, 1, "text");
      await page.mouse.up();
      await page.keyboard.up("Shift");

      // Button tracking reports drags but leaves ordinary hover to local links.
      terminal.write("b");
      await rendered(page, "CURSOR_MODE_BUTTON");
      await move(3, 1, "pointer");
      await move(3, 0, "text");
      await page.mouse.down();
      await repaint("default");
      await move(6, 1, "default");
      await page.mouse.up();
      await repaint("pointer");

      // Mode changes must also update a stationary pointer on the next repaint.
      terminal.write("a");
      await rendered(page, "CURSOR_MODE_ANY");
      await repaint("default");
      terminal.write("n");
      await rendered(page, "CURSOR_MODE_OFF");
      await repaint("pointer");
      await move(0, 0, "text");
      await page.mouse.down();
      await move(6, 1, "text");
      await page.mouse.up();
    });
  },
  20_000,
);

test.skipIf(!canRun)(
  "Ghostty paints a redraw burst once and preserves its last completion before an open hold",
  async () => {
    await browserHarness(async (page, { terminal }) => {
      terminal.writeLine("printf 'BURST_%s\\n' READY");
      await rendered(page, "BURST_READY");
      const result = await page.evaluate(() => {
        const before = window.terminalEvidence.snapshots.length;
        let burst = "";
        for (let frame = 0; frame < 20; frame += 1)
          burst += `\x1b[?2026h\x1b[2J\x1b[HBURST_FRAME_${frame}\x1b[?2026l`;
        window.writeTerminalBurst(burst + "\x1b[?2026h\x1b[HBURST_PENDING");
        return {
          paints: window.terminalEvidence.snapshots.length - before,
          screen: window.terminalEvidence.snapshots
            .at(-1)!
            .rowData.map((row) => row.text)
            .join("\n"),
        };
      });
      expect(result.paints).toBe(1);
      expect(result.screen).toContain("BURST_FRAME_19");
      expect(result.screen).not.toContain("BURST_PENDING");
      await page.evaluate(() => window.writeTerminalBurst("\x1b[?2026l"));
      await rendered(page, "BURST_PENDING");
      expect(await page.evaluate(() => window.terminalEvidence.synchronizedSnapshots)).toBe(0);
    });
  },
  20000,
);

test.skipIf(!canRun)(
  "Ghostty reports the rendered mouse column to a real terminal application",
  async () => {
    await browserHarness(async (page, { terminal }) => {
      const script = [
        "import os, re, tty",
        "tty.setraw(0)",
        "os.write(1, b'\\x1b[?1049h\\x1b[?1000h\\x1b[?1006h\\x1b[?25l\\x1b[2J\\x1b[HMOUSE_COLUMNS_READY')",
        "pending = b''",
        "while True:",
        " pending += os.read(0, 4096)",
        " while (match := re.search(rb'\\x1b\\[<0;([0-9]+);([0-9]+)[Mm]', pending)):",
        "  os.write(1, b'\\x1b[2;1H\\x1b[2KMOUSE_COL_' + match[1] + b'_ROW_' + match[2])",
        "  pending = pending[match.end():]",
      ].join("\n");
      terminal.writeLine(
        shellCommand([
          "python3",
          "-c",
          `exec(__import__('base64').b64decode('${Buffer.from(script).toString("base64")}'))`,
        ]),
      );
      await rendered(page, "MOUSE_COLUMNS_READY");
      const geometry = await page.evaluate(() => {
        const bounds = document.querySelector("canvas")!.getBoundingClientRect();
        return { left: bounds.left + 4, top: bounds.top, ...window.terminalEvidence.geometry };
      });
      for (const column of [5, 40, 80]) {
        await page.mouse.click(
          geometry.left + (column + 0.5) * geometry.width,
          geometry.top + geometry.originY + geometry.height / 2,
        );
        await rendered(page, `MOUSE_COL_${column + 1}_ROW_1`, 2000);
      }
    });
  },
  20_000,
);

test.skipIf(!canRun)(
  "Ghostty drag selection starts at the nearest character boundary in both directions",
  async () => {
    await browserHarness(async (page, { terminal }) => {
      const script = [
        "import os, tty",
        "tty.setraw(0)",
        "os.write(1, b'\\x1b[?1049h\\x1b[?25l\\x1b[2J\\x1b[HprefixSELECTsuffix')",
        "os.read(0, 1)",
      ].join("\n");
      terminal.writeLine(
        shellCommand([
          "python3",
          "-c",
          `exec(__import__('base64').b64decode('${Buffer.from(script).toString("base64")}'))`,
        ]),
      );
      await rendered(page, "prefixSELECTsuffix");
      const geometry = await page.evaluate(() => {
        const canvas = document.querySelector("canvas")!;
        const bounds = canvas.getBoundingClientRect();
        const metrics = window.terminalEvidence.geometry;
        return {
          left: bounds.left + 4,
          width: metrics.width,
          y: bounds.top + metrics.originY + metrics.height / 2,
        };
      });
      const input = page.locator("[data-terminal-input]");
      for (const [start, end, expected] of [
        [5.8, 11.8, "SELECT"],
        [12.2, 6.2, "SELECT"],
        [5.2, 5.8, "x"],
      ] as const) {
        await page.mouse.move(geometry.left + start * geometry.width, geometry.y);
        await page.mouse.down();
        await page.mouse.move(geometry.left + end * geometry.width, geometry.y);
        await page.mouse.up();
        expect(await input.inputValue()).toBe(expected);
        const startColumn = expected === "SELECT" ? 6 : 5;
        await page.waitForFunction(
          ({ startColumn, length }) => {
            const cells = window.terminalEvidence.snapshots.at(-1)?.rowData[0]?.cells;
            return cells?.every(
              (cell, column) =>
                cell.selected === (column >= startColumn && column < startColumn + length),
            );
          },
          { startColumn, length: expected.length },
        );
      }
    });
  },
  20_000,
);

test.skipIf(!canRun)(
  "Ghostty keeps text and selection aligned after wide fallback glyphs",
  async () => {
    await browserHarness(async (page, { terminal }) => {
      const target = "ALIGN_TARGET";
      const script = [
        "import os, tty",
        "tty.setraw(0)",
        `os.write(1, ('\\x1b[?1049h\\x1b[?25l\\x1b[2J\\x1b[H' + ' ' * 20 + '${target}' + '\\r\\n' + '界' * 10 + '${target}').encode())`,
        "os.read(0, 1)",
      ].join("\n");
      terminal.writeLine(
        shellCommand([
          "python3",
          "-c",
          `exec(__import__('base64').b64decode('${Buffer.from(script).toString("base64")}'))`,
        ]),
      );
      await page.waitForFunction(
        (target) => window.terminalEvidence.snapshots.at(-1)?.rowData[1]?.text.includes(target),
        target,
      );
      const alignment = await page.evaluate((target) => {
        const canvas = document.querySelector("canvas")!;
        const context = canvas.getContext("2d")!;
        const { width: cellWidth, height: cellHeight, originY } = window.terminalEvidence.geometry;
        const ratio = context.getTransform().a;
        const left = Math.ceil((4 + 20 * cellWidth) * ratio);
        const width = Math.floor(target.length * cellWidth * ratio);
        const height = Math.round(cellHeight * ratio);
        const first = context.getImageData(left, Math.round(originY * ratio), width, height).data;
        const second = context.getImageData(
          left,
          Math.round((originY + cellHeight) * ratio),
          width,
          height,
        ).data;
        const bounds = canvas.getBoundingClientRect();
        const background = window.terminalEvidence.snapshots.at(-1)!.background;
        const channels = [background.r, background.g, background.b];
        return {
          hasInk: first.some((value, index) => index % 4 < 3 && value !== channels[index % 4]),
          identical: first.every((value, index) => value === second[index]),
          x: bounds.left + 4 + 20.5 * cellWidth,
          y: bounds.top + originY + 1.5 * cellHeight,
        };
      }, target);
      expect(alignment.hasInk).toBe(true);
      expect(alignment.identical).toBe(true);
      await page.mouse.dblclick(alignment.x, alignment.y);
      expect(await page.locator("[data-terminal-input]").inputValue()).toBe(target);
      await page.waitForFunction(() =>
        window.terminalEvidence.snapshots.at(-1)?.rowData[1]?.cells.some((cell) => cell.selected),
      );
      const selected = await page.evaluate(() =>
        window.terminalEvidence.snapshots
          .at(-1)!
          .rowData[1]!.cells.flatMap((cell, column) => (cell.selected ? [column] : [])),
      );
      expect(selected).toEqual(Array.from({ length: target.length }, (_, index) => 20 + index));
    });
  },
  20_000,
);

test.skipIf(!canRun)(
  "Ghostty exposes canvas selections to native Copy before a keyboard shortcut",
  async () => {
    await browserHarness(async (page, { terminal }) => {
      terminal.writeLine("printf 'NATIVE_%s\\n' COPY_SELECTION");
      await rendered(page, "NATIVE_COPY_SELECTION");
      const target = await page.evaluate(() => {
        const snapshot = window.terminalEvidence.snapshots.at(-1)!;
        const row = snapshot.rowData.findIndex((line) => line.text === "NATIVE_COPY_SELECTION");
        const box = document.querySelector("canvas")!.getBoundingClientRect();
        return { x: box.left + 12, y: box.top + 4 + row * 18 + 9 };
      });
      const input = page.locator("[data-terminal-input]");
      const selectedInput = () =>
        input.evaluate((element) => {
          const input = element as HTMLTextAreaElement;
          return input.value.slice(input.selectionStart, input.selectionEnd);
        });
      await page.mouse.dblclick(target.x, target.y);
      expect(await selectedInput()).toBe("NATIVE_COPY_SELECTION");
      // A native Edit-menu action can run without a keydown. WebKit needs the
      // DOM selection already in place before it dispatches a copy event.
      await input.evaluate(() => document.execCommand("copy"));
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        "NATIVE_COPY_SELECTION",
      );
      const modifier = process.platform === "darwin" ? "Meta" : "Control";
      await page.keyboard.down(modifier);
      expect(await selectedInput()).toBe("NATIVE_COPY_SELECTION");
      await page.keyboard.up(modifier);
      await page.keyboard.press(process.platform === "darwin" ? "Meta+c" : "Control+Shift+c");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        "NATIVE_COPY_SELECTION",
      );
      // Move away from the double-click so this clears selection instead of
      // becoming a triple-click that selects the entire output line.
      await page.mouse.click(target.x + 300, target.y + 60);
      expect(await input.inputValue()).toBe("");
    });
  },
  20_000,
);

test.skipIf(!canRun)(
  "Ghostty composition owns Shift+Enter and its release before terminal shortcuts",
  async () => {
    await browserHarness(async (page, { terminal }) => {
      // Event reporting makes a stray release observable after composition ends.
      terminal.writeLine("printf '\\033[>3uCOMPOSITION_%s\\n' READY");
      await rendered(page, "COMPOSITION_READY");
      const input = page.locator("[data-terminal-input]");
      await input.focus();
      for (const signal of ["event", "active", "safari"] as const) {
        const evidence = await input.evaluate((element, signal) => {
          const input = element as HTMLTextAreaElement;
          window.terminalEvidence.inputs.length = 0;
          if (signal !== "safari")
            input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
          input.value = "にほんご";
          const keydown = new KeyboardEvent("keydown", {
            key: "Enter",
            code: "Enter",
            shiftKey: true,
            isComposing: signal === "event",
            keyCode: signal === "safari" ? 229 : 13,
            bubbles: true,
            cancelable: true,
          });
          input.dispatchEvent(keydown);
          const during = window.terminalEvidence.inputs.slice();
          const candidate = input.value;
          input.value = "日本語";
          input.dispatchEvent(
            new CompositionEvent("compositionend", { bubbles: true, data: "日本語" }),
          );
          // Browsers can clear isComposing before the confirming key is released.
          input.dispatchEvent(
            new KeyboardEvent("keyup", {
              key: "Enter",
              code: "Enter",
              shiftKey: true,
              bubbles: true,
              cancelable: true,
            }),
          );
          input.dispatchEvent(
            new InputEvent("input", {
              bubbles: true,
              data: "日本語",
              inputType: "insertFromComposition",
            }),
          );
          return {
            during,
            candidate,
            prevented: keydown.defaultPrevented,
            after: window.terminalEvidence.inputs.slice(),
          };
        }, signal);
        expect(evidence).toEqual({
          during: [],
          candidate: "にほんご",
          prevented: false,
          after: ["日本語"],
        });
      }
      await page.evaluate(() => {
        window.terminalEvidence.inputs.length = 0;
      });
      await page.keyboard.press("Shift+Enter");
      expect(await page.evaluate(() => window.terminalEvidence.inputs)).toEqual(["\x1b[13;2u"]);
    });
  },
  20_000,
);

test.skipIf(!canRun || process.platform !== "darwin")(
  "Ghostty Mac copy never sends the shortcut to the PTY without a selection",
  async () => {
    await browserHarness(async (page, { terminal }) => {
      const input = page.locator("[data-terminal-input]");
      await page.evaluate(async () => {
        window.terminalEvidence.inputs.length = 0;
        await navigator.clipboard.writeText("clipboard sentinel");
      });
      await input.focus();
      await page.keyboard.press("Meta+c");
      expect(await page.evaluate(() => window.terminalEvidence.inputs)).toEqual([]);
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("clipboard sentinel");

      // Kitty's event-types flag also encodes key releases. Neither half of
      // the desktop shortcut may reach the PTY, even without a selection.
      terminal.writeLine("printf '\\033[>3uKITTY_COPY_READY\\n'");
      await rendered(page, "KITTY_COPY_READY");
      await page.keyboard.press("Meta+c");
      expect(await page.evaluate(() => window.terminalEvidence.inputs)).toEqual([]);
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("clipboard sentinel");
    });
  },
  20_000,
);

test.skipIf(!canRun)(
  "Ghostty receives a program-owned selection through OSC 52 and supports explicit copy",
  async () => {
    await browserHarness(async (page, { terminal }) => {
      const input = page.locator("[data-terminal-input]");
      await input.focus();
      // Emit through the actual shell/rmux/WebSocket path. A program-owned
      // highlight has no canvas selection; the clipboard payload carries it.
      terminal.writeLine("printf '\\033]52;c;Y2Fmw6kg8J+miQ==\\007OSC_COPY_READY\\n'");
      await rendered(page, "OSC_COPY_READY");
      await page.waitForFunction(
        () =>
          (document.querySelector("[data-terminal-input]") as HTMLTextAreaElement).value ===
          "café 🦉",
      );
      expect(await input.inputValue()).toBe("café 🦉");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("café 🦉");
      await page.evaluate(() => navigator.clipboard.writeText("replace clipboard"));
      await page.keyboard.press(process.platform === "darwin" ? "Meta+c" : "Control+c");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("café 🦉");

      // Unfocused/background output cannot overwrite another application's copy.
      await page.getByRole("button", { name: "Theme", exact: true }).focus();
      terminal.writeLine("printf '\\033]52;c;YmFja2dyb3VuZA==\\007OSC_IGNORED\\n'");
      await rendered(page, "OSC_IGNORED");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("café 🦉");
    });
  },
  20_000,
);

test.skipIf(!canRun || process.platform !== "darwin")(
  "Ghostty Command-V pastes once through the native event without requesting clipboard access",
  async () => {
    await browserHarness(async (page) => {
      await page.evaluate(async () => {
        const clipboard = navigator.clipboard;
        const readText = clipboard.readText.bind(clipboard);
        clipboard.readText = () => {
          document.body.dataset.clipboardReads = String(
            Number(document.body.dataset.clipboardReads ?? 0) + 1,
          );
          return readText();
        };
        document.body.dataset.clipboardReads = "0";
        await clipboard.writeText("first\nsecond");
        window.terminalEvidence.inputs.length = 0;
      });
      await page.locator("[data-terminal-input]").focus();
      await page.keyboard.press("Meta+v");
      await page.waitForFunction(() => window.terminalEvidence.inputs.length > 0);
      expect(await page.locator("body").getAttribute("data-clipboard-reads")).toBe("0");
      const paste = "\x1b[200~first\rsecond\x1b[201~";
      expect(await page.evaluate(() => window.terminalEvidence.inputs)).toEqual([paste]);
      await page.keyboard.press("Meta+v");
      await page.waitForFunction(() => window.terminalEvidence.inputs.length > 1);
      expect(await page.evaluate(() => window.terminalEvidence.inputs)).toEqual([paste, paste]);
      expect(await page.locator("body").getAttribute("data-clipboard-reads")).toBe("0");
    });
  },
  20_000,
);

test.skipIf(!canRun)(
  "Ghostty browser connects to real rmux, preserves cached sessions, input, resizing and replay",
  async () => {
    await browserHarness(async (page, { sessionId, terminal, resizes, output }) => {
      const input = page.locator("[data-terminal-input]");
      expect(await input.evaluate((element) => document.activeElement === element)).toBe(true);
      await page.waitForTimeout(300); // Settle initial layout/font notifications.
      await page.evaluate(() => {
        window.terminalEvidence.timings.length = 0;
        window.terminalEvidence.measurePerformance = true;
      });
      await page.keyboard.type("printf 'GHOSTTY_%s\\n' REAL_PTY");
      await page.keyboard.press("Enter");
      await rendered(page, "GHOSTTY_REAL_PTY");
      expect(output()).toContain("GHOSTTY_REAL_PTY");
      expect(
        await page.evaluate(() => {
          window.terminalEvidence.measurePerformance = false;
          return window.terminalEvidence.timings.filter((event) => event.kind === "fit").length;
        }),
      ).toBe(0);
      // Select the output on the actual canvas and copy through the browser.
      const target = await page.evaluate(() => {
        const snapshot = window.terminalEvidence.snapshots.at(-1)!;
        const row = snapshot.rowData.findIndex((line) => line.text.includes("GHOSTTY_REAL_PTY"));
        const canvas = document.querySelector("canvas")!;
        const box = canvas.getBoundingClientRect();
        return { x: box.left + 12, y: box.top + 4 + row * 18 + 9 };
      });
      await page.mouse.dblclick(target.x, target.y);
      await page.keyboard.press(process.platform === "darwin" ? "Meta+c" : "Control+Shift+c");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
        "GHOSTTY_REAL_PTY",
      );
      await page.keyboard.press("Control+c");
      expect(resizes[0]!.cols).toBeGreaterThan(80);
      expect(resizes[0]!.rows).toBeGreaterThan(24);

      const firstCanvas = await page.locator("canvas").elementHandle();
      await page.getByRole("button", { name: "Second session", exact: true }).click();
      await rendered(page, "GHOSTTY>");
      await page.waitForFunction(() => window.terminalEvidence.sockets.length === 2);
      await page.waitForFunction(
        () => window.terminalEvidence.sockets[0]!.readyState === WebSocket.CLOSED,
      );
      terminal.writeLine("printf 'CACHED_%s\\n' OUTPUT");
      await page.waitForTimeout(250);
      await page.getByRole("button", { name: "First session", exact: true }).click();
      await rendered(page, "CACHED_OUTPUT");
      expect(
        await page
          .locator("canvas")
          .evaluate((canvas, previous) => canvas === previous, firstCanvas),
      ).toBe(true);
      expect(await page.evaluate(() => window.terminalEvidence.sockets.length)).toBe(3);
      expect(
        await page.evaluate(
          () =>
            window.terminalEvidence.sockets.filter((socket) => socket.readyState === WebSocket.OPEN)
              .length,
        ),
      ).toBe(1);

      // Reconnect only the socket: the rmux process and browser terminal survive.
      closeTerminalClients(sessionId, 1012, "Test reconnect");
      await page.getByText("Terminal disconnected", { exact: true }).waitFor();
      await page.waitForFunction(
        () =>
          window.terminalEvidence.sockets.length === 4 &&
          window.terminalEvidence.sockets[3]!.readyState === WebSocket.OPEN,
      );
      await rendered(page, "CACHED_OUTPUT");
      await input.focus();
      await page.keyboard.type("printf 'RECONNECT_%s\\n' OK");
      await page.keyboard.press("Enter");
      await rendered(page, "RECONNECT_OK");

      await page.keyboard.press("F6");
      expect(await page.evaluate(() => window.terminalEvidence.listFocus)).toBe(1);
      await input.focus();
      await page.keyboard.press("Control+=");
      await page.getByText("110%", { exact: true }).waitFor();
      await page.keyboard.press("Control+=");
      await page.getByText("120%", { exact: true }).waitFor();
      await page.keyboard.press("Control+0");
      await page.getByText("100%", { exact: true }).waitFor();
      await page.keyboard.press("Shift+Enter");
      expect(await page.evaluate(() => window.terminalEvidence.inputs.at(-1))).toBe("\x1b[13;2u");
      await input.evaluate((element) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", "first\nsecond");
        element.dispatchEvent(
          new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }),
        );
      });
      expect(await page.evaluate(() => window.terminalEvidence.inputs.at(-1))).toBe(
        "\x1b[200~first\rsecond\x1b[201~",
      );
      const beforeComposition = await page.evaluate(() => window.terminalEvidence.inputs.length);
      await input.evaluate((element) => {
        element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        (element as HTMLTextAreaElement).value = "日本語";
        element.dispatchEvent(
          new InputEvent("input", { bubbles: true, data: "日本語", isComposing: true }),
        );
        element.dispatchEvent(
          new CompositionEvent("compositionend", { bubbles: true, data: "日本語" }),
        );
        element.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            data: "日本語",
            inputType: "insertFromComposition",
          }),
        );
      });
      expect(await page.evaluate(() => window.terminalEvidence.inputs.slice(-1))).toEqual([
        "日本語",
      ]);
      expect(await page.evaluate(() => window.terminalEvidence.inputs.length)).toBe(
        beforeComposition + 1,
      );
      await page.keyboard.press("Control+c");

      const before = resizes.length;
      await page.getByRole("button", { name: "Visibility", exact: true }).click();
      await page.setViewportSize({ width: 900, height: 600 });
      await page.waitForTimeout(250);
      expect(resizes.length).toBe(before);
      await page.getByRole("button", { name: "Visibility", exact: true }).click();
      await page.waitForTimeout(250);
      expect(resizes.at(-1)!.cols).toBeLessThan(resizes[0]!.cols);
      expect(resizes.every(({ cols, rows }) => cols > 1 && rows > 1)).toBe(true);
      await page.getByRole("button", { name: "Theme", exact: true }).click();
      await page.waitForFunction(
        () => window.terminalEvidence.snapshots.at(-1)?.background.r === 252,
      );
      await page.getByRole("button", { name: "Replay", exact: true }).click();
      await rendered(page, "RECORDED_SESSION");
      const sent = await page.evaluate(() => window.terminalEvidence.inputs.length);
      await input.focus();
      await page.keyboard.type("MUST_NOT_SEND");
      expect(await input.getAttribute("readonly")).not.toBeNull();
      expect(await page.evaluate(() => window.terminalEvidence.inputs.length)).toBe(sent);
    });
  },
  30000,
);

test.skipIf(!canRun)(
  "Ghostty browser replaces real rmux history on resize and reconnect",
  async () => {
    await browserHarness(async (page, { sessionId, terminal }) => {
      terminal.writeLine(
        "stty -echo; printf '\\033[H\\033[2J\\033[3J'; " +
          "printf 'HISTORY_ROW_%02d │ 🔨 moderation │\\n' " +
          Array.from({ length: 80 }, (_, index) => index + 1).join(" "),
      );
      await rendered(page, "HISTORY_ROW_80");
      const { socketName, sessionName } = terminal.rmuxEndpoint();
      const historySize = () =>
        Number(
          execFileSync(
            commandPath("rmux")!,
            ["-L", socketName, "display-message", "-p", "-t", sessionName, "#{history_size}"],
            { encoding: "utf8" },
          ).trim(),
        );
      const assertHistory = async () => {
        const size = historySize();
        expect(size).toBeGreaterThan(0);
        await page.waitForFunction(
          (expected) =>
            document.querySelector('[role="scrollbar"]')?.getAttribute("aria-valuemax") ===
            String(expected),
          size,
        );
        await page.locator("canvas").hover();
        await page.mouse.wheel(0, -100_000);
        await rendered(page, "HISTORY_ROW_01");
        const rows = await page.evaluate(() =>
          window.terminalEvidence.snapshots
            .at(-1)!
            .rowData.map((row) => row.text)
            .filter((text) => text.startsWith("HISTORY_ROW_")),
        );
        expect(rows.length).toBeGreaterThan(1);
        rows.forEach((row, index) =>
          expect(row).toBe(`HISTORY_ROW_${String(index + 1).padStart(2, "0")} │ 🔨  moderation │`),
        );
        await page.mouse.wheel(0, 100_000);
        await rendered(page, "HISTORY_ROW_80");
      };
      await assertHistory();
      for (const viewport of [
        { width: 950, height: 620 },
        { width: 1100, height: 720 },
      ]) {
        await page.setViewportSize(viewport);
        // Wait for fit, the PTY resize and the daemon's settled snapshot.
        await page.waitForTimeout(400);
        await assertHistory();
      }
      closeTerminalClients(sessionId, 1012, "History replay regression");
      await page.waitForFunction(
        () =>
          window.terminalEvidence.sockets.length === 2 &&
          window.terminalEvidence.sockets[1]!.readyState === WebSocket.OPEN,
      );
      await page.waitForTimeout(400);
      await assertHistory();
    });
  },
  30000,
);

test.skipIf(!canRun)(
  "viewers parse live rmux output at the shared grid and recover when the smaller viewer closes",
  async () => {
    await browserHarness(async (page, { terminal }) => {
      const wide = await page.evaluate(() => {
        const { cols, rows } = window.terminalEvidence.snapshots.at(-1)!;
        return { cols, rows };
      });
      const narrow = await page.context().browser()!.newPage();
      try {
        await narrow.setViewportSize({ width: 700, height: 420 });
        await narrow.goto(page.url());
        await rendered(narrow, "GHOSTTY>");
        await narrow.waitForTimeout(400);
        const small = await narrow.evaluate(() => {
          const { cols, rows } = window.terminalEvidence.snapshots.at(-1)!;
          return { cols, rows };
        });
        expect(small.cols).toBeLessThan(wide.cols);
        expect(small.rows).toBeLessThan(wide.rows);
        // Output arrives after resize snapshots settled. Relative cursor moves,
        // full-width lines and scrolling must mean the same thing to both panes.
        terminal.writeLine(
          "stty -echo; " +
            shellCommand([
              "python3",
              "-c",
              'import sys,time; sys.stdout.write("\\x1b[H\\x1b[2J\\x1b[3J"); sys.stdout.flush(); ' +
                `[(sys.stdout.write("ROW_%02d │ " % i + "x" * ${small.cols - 10} + "\\n"), sys.stdout.flush(), time.sleep(.01)) for i in range(60)]; ` +
                'sys.stdout.write("SHARED_GRID_DONE\\n"); sys.stdout.flush()',
            ]),
        );
        await Promise.all([
          rendered(page, "SHARED_GRID_DONE"),
          rendered(narrow, "SHARED_GRID_DONE"),
        ]);
        const { socketName, sessionName } = terminal.rmuxEndpoint();
        const screen = execFileSync(
          commandPath("rmux")!,
          ["-L", socketName, "capture-pane", "-p", "-t", sessionName],
          { encoding: "utf8" },
        )
          .trimEnd()
          .split("\n");
        for (const viewer of [page, narrow]) {
          const actual = await viewer.evaluate(() =>
            window.terminalEvidence.snapshots
              .at(-1)!
              .rowData.map((row) => row.text)
              .join("\n")
              .trimEnd()
              .split("\n"),
          );
          expect(actual).toEqual(screen);
        }
      } finally {
        await narrow.close();
      }
      await page.waitForFunction((size) => {
        const actual = window.terminalEvidence.snapshots.at(-1);
        return actual?.cols === size.cols && actual.rows === size.rows;
      }, wide);
      await rendered(page, "SHARED_GRID_DONE");
    });
  },
  30000,
);

test.skipIf(!canRun)(
  "Ghostty follows the active viewport with another viewer open, hidden, cached and reconnected",
  async () => {
    await browserHarness(async (page, { resizes }) => {
      const wide = { ...resizes.at(-1)! };
      const narrow = await page.context().newPage();
      try {
        await narrow.setViewportSize({ width: 700, height: 420 });
        await narrow.goto(page.url());
        await useWindowFocus(page, narrow);
        await narrow.bringToFront();
        await rendered(narrow, "GHOSTTY>");
        await narrow.waitForTimeout(400);
        const small = { ...resizes.at(-1)! };
        expect(small.cols).toBeLessThan(wide.cols);

        await page.bringToFront();
        await page.waitForTimeout(400);
        expect(resizes.at(-1)).toEqual(wide);
        await page.setViewportSize({ width: 1300, height: 800 });
        await page.waitForTimeout(400);
        const grown = { ...resizes.at(-1)! };
        expect(grown.cols).toBeGreaterThan(wide.cols);
        expect(grown.rows).toBeGreaterThan(wide.rows);

        await narrow.bringToFront();
        await narrow.waitForTimeout(400);
        expect(resizes.at(-1)).toEqual(small);
        await narrow.getByRole("button", { name: "Visibility", exact: true }).click();
        await page.bringToFront();
        await narrow.waitForTimeout(400);
        expect(resizes.at(-1)).toEqual(grown);
        await narrow.bringToFront();
        await narrow.getByRole("button", { name: "Visibility", exact: true }).click();
        await narrow.waitForTimeout(400);
        expect(resizes.at(-1)).toEqual(small);
        await narrow.getByRole("button", { name: "Second session", exact: true }).click();
        await page.bringToFront();
        await narrow.waitForTimeout(400);
        // The cached first session has no viewer and no longer owns size.
        expect(await narrow.evaluate(() => window.terminalEvidence.sockets[0]!.readyState)).toBe(3);
        expect(resizes.at(-1)).toEqual(grown);
        await narrow.bringToFront();
        await narrow.getByRole("button", { name: "First session", exact: true }).click();
        await narrow.waitForTimeout(400);
        expect(resizes.at(-1)).toEqual(small);

        await page.bringToFront();
        await page.waitForTimeout(400);
        // Reconnecting the background viewer must not shrink the owner either.
        await narrow.evaluate(() => window.terminalEvidence.sockets.at(-1)!.close());
        await narrow.waitForFunction(
          () => window.terminalEvidence.sockets.length === 4,
          undefined,
          { polling: 50 },
        );
        await narrow.waitForTimeout(400);
        expect(resizes.at(-1)).toEqual(grown);
      } finally {
        await narrow.close();
      }
    });
  },
  30000,
);

test.skipIf(!canRun)(
  "cached session remounts preserve the settled PTY grid",
  async () => {
    await browserHarness(async (page, { resizes }) => {
      await page.waitForTimeout(400);
      const initial = { ...resizes.at(-1)! };
      const before = resizes.length;
      for (let visit = 0; visit < 4; visit += 1) {
        await page.getByRole("button", { name: "Second session", exact: true }).click();
        await rendered(page, "GHOSTTY>", 3000);
        await page.waitForTimeout(250);
        await page.getByRole("button", { name: "First session", exact: true }).click();
        await rendered(page, "GHOSTTY>", 3000);
        await page.waitForTimeout(250);
      }
      expect(resizes.slice(before)).toEqual([]);
      const screen = await page.evaluate(() => window.terminalEvidence.snapshots.at(-1)!);
      expect({ cols: screen.cols, rows: screen.rows }).toEqual(initial);
    });
  },
  30000,
);

// Opt-in provider acceptance: real interactive Claude Code, real authentication,
// browser input, production transport and rmux. No model/provider substitutes.
async function fullBlockPixelEvidence(page: Page) {
  return page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>("canvas")!;
    const context = canvas.getContext("2d")!;
    const snapshot = window.terminalEvidence.snapshots.at(-1)!;
    const { width, height, originY } = window.terminalEvidence.geometry;
    const ratio = window.devicePixelRatio;
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let cells = 0;
    let checked = 0;
    let mismatches = 0;
    for (let row = 0; row < snapshot.rows; row += 1) {
      for (let column = 0; column < snapshot.cols; column += 1) {
        const cell = snapshot.rowData[row]!.cells[column]!;
        if (cell.text !== "█" || cell.invisible) continue;
        cells += 1;
        const x0 = Math.round((4 + column * width) * ratio);
        const x1 = Math.round((4 + (column + 1) * width) * ratio);
        const y0 = Math.round((originY + row * height) * ratio);
        const y1 = Math.round((originY + (row + 1) * height) * ratio);
        for (let y = y0; y < y1; y += 1) {
          for (let x = x0; x < x1; x += 1) {
            const index = (y * canvas.width + x) * 4;
            checked += 1;
            if (
              pixels[index] !== cell.foreground.r ||
              pixels[index + 1] !== cell.foreground.g ||
              pixels[index + 2] !== cell.foreground.b ||
              pixels[index + 3] !== 255
            )
              mismatches += 1;
          }
        }
      }
    }
    return { cells, checked, mismatches };
  });
}

test.skipIf(!canRun)(
  "real rmux block artwork fills adjoining cells at fractional zoom and pixel ratios",
  async () => {
    for (const ratio of [1, 1.5, 2]) {
      await browserHarness(
        async (page, { terminal }) => {
          for (const zoom of [100, 110, 120]) {
            if (zoom > 100) {
              await page.getByRole("button", { name: "Zoom terminal in", exact: true }).click();
              await page.waitForFunction(
                (expected) =>
                  document.querySelector(".terminal-zoom-value-astryx")?.textContent ===
                  `${expected}%`,
                zoom,
              );
            }
            for (const light of [false, true]) {
              if (light) await page.getByRole("button", { name: "Theme", exact: true }).click();
              const marker = `PIXELS_${ratio}_${zoom}_${light}`;
              terminal.write(
                shellCommand([
                  "printf",
                  `\\033[?25l\\033[2J\\033[H\\033[38;2;40;20;10m██████\\r\\n██████\\033[0m\\033[3;1H${marker}\\r\\n`,
                ]) + "\r",
              );
              await page.waitForFunction((value) => {
                const rows = window.terminalEvidence.snapshots.at(-1)?.rowData;
                return (
                  rows?.[0]?.text === "██████" &&
                  rows[1]?.text === "██████" &&
                  rows[2]?.text === value
                );
              }, marker);
              // Include a partial repaint: clearing one row must not erase an
              // adjacent row's rounded edge at a fractional backing-store scale.
              terminal.write(
                shellCommand(["printf", `\\033[1;20HPAINT_${marker}\\033[4;1H`]) + "\r",
              );
              await page.waitForFunction((value) => {
                const rows = window.terminalEvidence.snapshots.at(-1)?.rowData;
                return (
                  rows?.[0]?.text.startsWith("██████") &&
                  rows[0].text.includes(`PAINT_${value}`) &&
                  rows[1]?.text === "██████" &&
                  rows[2]?.text === value
                );
              }, marker);
              const pixels = await fullBlockPixelEvidence(page);
              expect(pixels.cells).toBe(12);
              expect(pixels.checked).toBeGreaterThan(500);
              expect(pixels.mismatches).toBe(0);
              if (light) await page.getByRole("button", { name: "Theme", exact: true }).click();
            }
          }
        },
        process.env,
        { deviceScaleFactor: ratio },
      );
    }
  },
  60000,
);

test.skipIf(!canRun || process.env.AGENT_CANVAS_GHOSTTY_LIVE_CLAUDE !== "1")(
  "real Claude Code keeps Shift+Enter and an IME commit in the composer until Enter",
  async () => {
    await browserHarness(
      async (page, { terminal }) => {
        const input = page.locator("[data-terminal-input]");
        await input.focus();
        await page.keyboard.insertText(liveClaudeCommand());
        await page.keyboard.press("Enter");
        await rendered(page, "Claude Code", 30000);
        await page.waitForFunction(() =>
          window.terminalEvidence.snapshots
            .at(-1)
            ?.rowData.some((row) => row.text.trimStart().startsWith("❯")),
        );
        await input.focus();
        await page.keyboard.insertText(
          "Reply only with the token formed by joining the next two lines. Ignore the Japanese label on the third line:",
        );
        await page.keyboard.press("Shift+Enter");
        await page.keyboard.insertText("JS_SHIFT_");
        await page.keyboard.press("Shift+Enter");
        await page.keyboard.insertText("ENTER_OK");
        await page.keyboard.press("Shift+Enter");
        const committed = await input.evaluate((element) => {
          const input = element as HTMLTextAreaElement;
          const start = window.terminalEvidence.inputs.length;
          input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
          input.value = "にほんご";
          input.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Enter",
              code: "Enter",
              shiftKey: true,
              isComposing: true,
              bubbles: true,
              cancelable: true,
            }),
          );
          input.value = "日本語";
          input.dispatchEvent(
            new CompositionEvent("compositionend", { bubbles: true, data: "日本語" }),
          );
          input.dispatchEvent(
            new KeyboardEvent("keyup", {
              key: "Enter",
              code: "Enter",
              shiftKey: true,
              bubbles: true,
              cancelable: true,
            }),
          );
          return window.terminalEvidence.inputs.slice(start);
        });
        expect(committed).toEqual(["日本語"]);
        // Snapshot text includes a blank continuation cell for each wide glyph.
        await page.waitForFunction(() =>
          window.terminalEvidence.snapshots
            .at(-1)
            ?.rowData.some((row) => row.text.replace(/\s/g, "").includes("日本語")),
        );
        const draft = await page.evaluate(() => {
          const rows = window.terminalEvidence.snapshots.at(-1)!.rowData.map((row) => row.text);
          const separators = rows.flatMap((row, index) =>
            /^─{5}/.test(row.trimStart()) ? [index] : [],
          );
          const [top, bottom] = separators.slice(-2);
          return {
            version: rows.find((row) => row.includes("Claude Code"))?.trim(),
            composer: rows.slice(top! + 1, bottom),
            screen: rows.join("\n"),
          };
        });
        const first = draft.composer.findIndex((row) => row.includes("JS_SHIFT_"));
        const second = draft.composer.findIndex((row) => row.includes("ENTER_OK"));
        const label = draft.composer.findIndex((row) => row.replace(/\s/g, "").includes("日本語"));
        expect(first).toBeGreaterThanOrEqual(0);
        expect(second).toBe(first + 1);
        expect(label).toBe(second + 1);
        expect(draft.screen).not.toContain("[13;2u");
        expect(draft.screen).not.toContain("JS_SHIFT_ENTER_OK");
        await page.keyboard.press("Enter");
        await rendered(page, "JS_SHIFT_ENTER_OK", 60000);
        const { socketName, sessionName } = terminal.rmuxEndpoint();
        const capture = execFileSync(
          commandPath("rmux")!,
          ["-L", socketName, "capture-pane", "-p", "-S", "-200", "-t", sessionName],
          { encoding: "utf8" },
        );
        expect(capture).toContain("JS_SHIFT_ENTER_OK");
        console.log(
          "CLAUDE_SHIFT_ENTER_ACCEPTANCE",
          JSON.stringify({
            browser: useWebKit ? "webkit" : "chromium",
            version: draft.version,
            composerNewlines: 3,
            imeCommit: "日本語",
            response: "JS_SHIFT_ENTER_OK",
            scope:
              "Synthetic IME callbacks; real browser handlers, Ghostty WASM, WebSocket, rmux and Claude Code",
          }),
        );
      },
      terminalRuntimeEnv(undefined, "claude-code"),
    );
  },
  90_000,
);

test.skipIf(!canRun || process.env.AGENT_CANVAS_GHOSTTY_LIVE_CLAUDE !== "1")(
  "real Claude Code mascot preserves its emitted colors and has no block seams",
  async () => {
    await browserHarness(
      async (page, { output }) => {
        await page.locator("[data-terminal-input]").focus();
        await page.keyboard.insertText(liveClaudeCommand());
        await page.keyboard.press("Enter");
        await rendered(page, "Claude Code", 30000);
        expect(output()).toContain("\x1b[38;2;215;119;87m");
        const blocks = await page.evaluate(() =>
          window.terminalEvidence.snapshots
            .at(-1)!
            .rowData.flatMap((row) =>
              row.cells.filter((cell) => /[\u2580-\u259f]/u.test(cell.text)),
            ),
        );
        expect(blocks.length).toBeGreaterThan(10);
        for (const cell of blocks) expect(cell.foreground).toEqual({ r: 215, g: 119, b: 87 });
        const pixels = await fullBlockPixelEvidence(page);
        expect(pixels.cells).toBeGreaterThan(5);
        expect(pixels.mismatches).toBe(0);
        console.log("CLAUDE_MASCOT_PIXELS", JSON.stringify(pixels));
        if (process.env.AGENT_CANVAS_GHOSTTY_SCREENSHOT) {
          const canvas = await page.locator("canvas").boundingBox();
          await page.screenshot({
            path: process.env.AGENT_CANVAS_GHOSTTY_SCREENSHOT,
            ...(canvas ? { clip: { x: canvas.x, y: canvas.y, width: 600, height: 90 } } : {}),
          });
        }
      },
      terminalRuntimeEnv(undefined, "claude-code"),
      { deviceScaleFactor: 2 },
    );
  },
  60000,
);

test.skipIf(!canRun || process.env.AGENT_CANVAS_GHOSTTY_LIVE_CLAUDE !== "1")(
  "real Claude Code completes a long turn and a follow-up through Ghostty after resize and remount",
  async () => {
    await browserHarness(async (page, { terminal, resizes, output }) => {
      const command = liveClaudeCommand();
      await page.locator("[data-terminal-input]").focus();
      console.log("Live Claude: launching CLI");
      await page.keyboard.insertText(command);
      await page.keyboard.press("Enter");
      await rendered(page, "Claude Code", 30000);
      console.log("Live Claude: CLI ready");
      const narrow = await page.context().newPage();
      await narrow.setViewportSize({ width: 700, height: 500 });
      await narrow.goto(page.url());
      await rendered(narrow, "Claude Code", 30000);
      await useWindowFocus(page, narrow);
      await page.bringToFront();
      await page.locator("[data-terminal-input]").focus();
      await page.waitForTimeout(400);
      const wide = { ...resizes.at(-1)! };
      await page.keyboard.insertText(
        "Write 40 lines, each starting with RENDER_ROW_ followed by a two-digit line number, a colon, and: This is a terminal redraw check with enough text to wrap in a narrow window. Then on a separate line write the uppercase word GHOSTTY, an underscore, then LIVE_CLAUDE_OK.",
      );
      await page.waitForTimeout(200);
      await page.keyboard.press("Enter");
      // Resize while a real TUI is producing a multi-screen response, then grow
      // again before its settled-snapshot timer fires. Short hello-world turns
      // do not exercise the redraw/scrollback path involved in corruption.
      // The first row can scroll out between animation frames if the provider
      // flushes a large chunk. Trigger on real PTY output, then verify the
      // completed response in the renderer and the actual rmux history below.
      const responseDeadline = Date.now() + 60_000;
      while (!output().includes("RENDER_ROW_01") && Date.now() < responseDeadline) {
        await Bun.sleep(25);
      }
      expect(output()).toContain("RENDER_ROW_01");
      console.log("Live Claude: response streaming");
      await page.setViewportSize({ width: 850, height: 580 });
      await page.setViewportSize({ width: 1100, height: 720 });
      await page.setViewportSize({ width: 950, height: 620 });
      await page.waitForTimeout(400);
      expect(resizes.at(-1)!.cols).toBeLessThan(wide.cols);
      expect(resizes.at(-1)!.cols).toBeGreaterThan(90);
      if (process.env.AGENT_CANVAS_GHOSTTY_SCREENSHOT) {
        await page.waitForTimeout(2000);
        await page.screenshot({ path: process.env.AGENT_CANVAS_GHOSTTY_SCREENSHOT });
      }
      await rendered(page, "GHOSTTY_LIVE_CLAUDE_OK", 60000);
      console.log("Live Claude: response rendered");
      const { socketName, sessionName } = terminal.rmuxEndpoint();
      const capture = execFileSync(
        commandPath("rmux")!,
        ["-L", socketName, "capture-pane", "-p", "-S", "-200", "-t", sessionName],
        { encoding: "utf8" },
      );
      const responseRows = capture.split("\n").filter((line) => /RENDER_ROW_\d{2}:/.test(line));
      expect(responseRows.length).toBe(40);
      for (let index = 0; index < responseRows.length; index += 1) {
        // Check rmux's own scrollback too: a clean browser repaint alone cannot
        // prove that a resize avoided leaving old prompt fragments in history.
        expect(responseRows[index]!.trim()).toMatch(
          new RegExp(`^(?:⏺\\s*)?RENDER_ROW_${String(index + 1).padStart(2, "0")}:`),
        );
      }
      await narrow.bringToFront();
      await rendered(narrow, "GHOSTTY_LIVE_CLAUDE_OK", 60000);
      console.log("Live Claude: second viewer rendered");
      await narrow.close();
      await page.bringToFront();
      await page.getByRole("button", { name: "Second session", exact: true }).click();
      await page.waitForFunction(() => window.terminalEvidence.sockets.length === 2);
      await page.getByRole("button", { name: "First session", exact: true }).click();
      await rendered(page, "GHOSTTY_LIVE_CLAUDE_OK");
      await page.locator("[data-terminal-input]").focus();
      await page.keyboard.insertText(
        "Reply with the uppercase word GHOSTTY, an underscore, then FOLLOWUP_OK.",
      );
      await page.waitForTimeout(200);
      await page.keyboard.press("Enter");
      await rendered(page, "GHOSTTY_FOLLOWUP_OK", 60000);
      await page.waitForTimeout(700);
      const finalCapture = execFileSync(
        commandPath("rmux")!,
        ["-L", socketName, "capture-pane", "-p", "-t", sessionName],
        { encoding: "utf8" },
      );
      const finalScreen = await page.evaluate(() =>
        window.terminalEvidence.snapshots
          .at(-1)!
          .rowData.map((row) => row.text.trimEnd())
          .join("\n")
          .trimEnd(),
      );
      expect(finalScreen).toBe(
        finalCapture
          .split("\n")
          .map((line) => line.trimEnd())
          .join("\n")
          .trimEnd(),
      );
      expect(await page.evaluate(() => window.terminalEvidence.sockets.length)).toBe(3);
      if (process.env.AGENT_CANVAS_GHOSTTY_SCREENSHOT) {
        await page.screenshot({
          path: process.env.AGENT_CANVAS_GHOSTTY_SCREENSHOT,
          fullPage: true,
        });
      }
    });
  },
  150000,
);

async function useWindowFocus(...pages: Page[]) {
  // Playwright makes every page report hasFocus(), even after bringToFront.
  // Disable its emulation to exercise the browser's actual focus events.
  for (const page of pages) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
    // Keep the session until its page closes: detaching restores emulation.
  }
}

test.skipIf(!canRun || process.env.AGENT_CANVAS_GHOSTTY_LIVE_CLAUDE !== "1")(
  "real Claude fullscreen tables survive resize, scrolling, session switches and browser refresh",
  async () => {
    await browserHarness(
      async (page, { terminal, output }) => {
        const { socketName, sessionName } = terminal.rmuxEndpoint();
        const rmux = (command: string, ...args: string[]) =>
          execFileSync(
            commandPath("rmux")!,
            ["-L", socketName, command, "-t", sessionName, ...args],
            {
              encoding: "utf8",
            },
          ).trimEnd();
        await page.locator("[data-terminal-input]").focus();
        await page.keyboard.insertText(liveClaudeCommand());
        await page.keyboard.press("Enter");
        await rendered(page, "Claude Code", 30000);
        expect(rmux("display-message", "-p", "#{alternate_on}")).toBe("1");
        await page.keyboard.insertText(
          "Output only a markdown table with 12 rows and three columns Kind, Lasting value, Where it should live. First column TABLE_ followed by two digit row number from 01 to 12. In second column put: High because without them agents repeat settled questions and retry dead ends. In third column put: Short decisions in one place next to the code and updated whenever behavior changes. After the table write TABLE_DONE.",
        );
        await page.waitForTimeout(200);
        await page.keyboard.press("Enter");
        const deadline = Date.now() + 60_000;
        while (!output().includes("TABLE_01") && Date.now() < deadline) await Bun.sleep(25);
        expect(output()).toContain("TABLE_01");
        await page.setViewportSize({ width: 800, height: 550 });
        await page.waitForTimeout(200);
        await page.setViewportSize({ width: 1600, height: 1000 });
        await rendered(page, "TABLE_12", 60000);
        await page.waitForTimeout(700);

        const checkTable = async () => {
          const capture = rmux("capture-pane", "-p", "-S", "-5000");
          for (let row = 1; row <= 12; row++) {
            const marker = `TABLE_${String(row).padStart(2, "0")}`;
            expect(capture.split(marker).length - 1).toBe(1);
          }
          expect(rmux("display-message", "-p", "#{alternate_on}:#{history_size}")).toBe("1:0");
          // Native capture can finish resizing before the completed update has
          // reached the browser. Wait for that frame, not a fixed paint delay.
          const expected = capture
            .split("\n")
            .map((line) => line.trimEnd())
            .join("\n");
          await page.waitForFunction(
            (screen) =>
              window.terminalEvidence.snapshots
                .at(-1)!
                .rowData.map((row) => row.text.trimEnd())
                .join("\n")
                .trimEnd() === screen,
            expected,
            { timeout: 5000 },
          );
          const screen = await page.evaluate(() =>
            window.terminalEvidence.snapshots
              .at(-1)!
              .rowData.map((row) => row.text.trimEnd())
              .join("\n")
              .trimEnd(),
          );
          expect(screen).toBe(expected);
        };
        await checkTable();
        for (let visit = 0; visit < 3; visit++) {
          await page.setViewportSize({ width: 950, height: 600 });
          await page.waitForTimeout(250);
          await page.getByRole("button", { name: "Second session", exact: true }).click();
          await rendered(page, "GHOSTTY>");
          await page.getByRole("button", { name: "First session", exact: true }).click();
          await rendered(page, "TABLE_12");
          await page.setViewportSize({ width: 1600, height: 1000 });
          await page.waitForTimeout(600);
          await checkTable();
        }
        await page.setViewportSize({ width: 950, height: 600 });
        await page.waitForTimeout(400);
        await page.locator("[data-terminal-input]").focus();
        await page.mouse.move(450, 300);
        await page.mouse.wheel(0, -2000);
        await rendered(page, "TABLE_01");
        await page.waitForTimeout(500);
        for (let notch = 0; notch < 8; notch++) {
          await page.mouse.wheel(0, 120);
          await page.waitForTimeout(100);
        }
        await rendered(page, "TABLE_12");
        expect(output()).toContain("\x1b[?2026h");
        expect(output()).toContain("\x1b[?2026l");
        expect(await page.evaluate(() => window.terminalEvidence.synchronizedSnapshots)).toBe(0);
        await page.reload();
        await rendered(page, "TABLE_12");
        await page.setViewportSize({ width: 1600, height: 1000 });
        await page.waitForTimeout(600);
        await checkTable();
        expect(await page.evaluate(() => window.terminalEvidence.synchronizedSnapshots)).toBe(0);
        if (process.env.AGENT_CANVAS_GHOSTTY_SCREENSHOT)
          await page.screenshot({ path: process.env.AGENT_CANVAS_GHOSTTY_SCREENSHOT });
      },
      terminalRuntimeEnv(undefined, "claude-code"),
    );
  },
  150000,
);

test.skipIf(!canRun || process.env.AGENT_CANVAS_GHOSTTY_SCROLL_PROFILE !== "1")(
  "real Claude responds promptly to gentle scrolling in a large viewport",
  async () => {
    await browserHarness(
      async (page) => {
        await page.setViewportSize({ width: 2000, height: 1200 });
        await page.locator("[data-terminal-input]").focus();
        await page.keyboard.insertText(liveClaudeCommand());
        await page.keyboard.press("Enter");
        await rendered(page, "Claude Code", 30000);
        await page.keyboard.insertText(
          "Output exactly 80 lines, one per number from 01 to 80. Each line must say SCROLL_ROW_ followed by the two-digit number and then: This is a terminal scrolling latency check with enough text to fill a normal terminal row. Do not use tools. After the last line output SCROLL_DONE.",
        );
        await page.waitForTimeout(200);
        await page.keyboard.press("Enter");
        await rendered(page, "SCROLL_ROW_80", 90000);
        await page.waitForTimeout(1500);
        await page.mouse.move(450, 300);
        await page.waitForTimeout(100);
        const before = await page.evaluate(() => {
          window.terminalEvidence.timings.length = 0;
          window.terminalEvidence.measurePerformance = true;
          return window.terminalEvidence.snapshots
            .at(-1)!
            .rowData.map((row) => row.text)
            .join("\n");
        });
        // A gentle precision-trackpad gesture starts below one terminal row.
        for (let step = 0; step < 20; step++) {
          await page.mouse.wheel(0, -1);
          await page.waitForTimeout(16);
        }
        await page.waitForTimeout(500);
        for (let step = 0; step < 8; step++) {
          await page.mouse.wheel(0, -72);
          await page.waitForTimeout(300);
        }
        for (let step = 0; step < 8; step++) {
          await page.mouse.wheel(0, 72);
          await page.waitForTimeout(300);
        }
        await page.waitForTimeout(1500);
        const timings = await page.evaluate(() => window.terminalEvidence.timings);
        if (process.env.AGENT_CANVAS_GHOSTTY_SCROLL_TIMINGS) {
          const { writeFileSync } = await import("node:fs");
          writeFileSync(process.env.AGENT_CANVAS_GHOSTTY_SCROLL_TIMINGS, JSON.stringify(timings));
        }
        const firstWheel = timings.find((event) => event.kind === "wheel")!;
        const firstInput = timings.find(
          (event) => event.kind === "input" && event.at >= firstWheel.at,
        )!;
        const firstPaint = timings.find(
          (event) => event.kind === "paint" && event.at >= firstInput.at && event.text !== before,
        )!;
        expect(firstInput.at - firstWheel.at).toBeLessThan(100);
        expect(firstPaint.at + firstPaint.duration - firstWheel.at).toBeLessThan(500);
        const inputs = timings.filter((event) => event.kind === "input");
        expect(inputs).toHaveLength(18);
        expect(
          inputs.flatMap((event) => event.text!.match(/\x1b\[<6[45];\d+;\d+M/g) ?? []),
        ).toHaveLength(66);
        expect(timings.filter((event) => event.kind === "timeout")).toHaveLength(0);
        expect(await page.evaluate(() => window.terminalEvidence.synchronizedSnapshots)).toBe(0);
        const costs = timings
          .filter((event) => event.kind === "paint" && event.duration > 2)
          .map((event) => event.duration)
          .sort((a, b) => a - b);
        console.log(
          "Scroll timings",
          JSON.stringify({
            firstInputMs: firstInput.at - firstWheel.at,
            firstPaintMs: firstPaint.at + firstPaint.duration - firstWheel.at,
            medianPaintMs: costs[Math.floor(costs.length / 2)],
            p95PaintMs: costs[Math.floor(costs.length * 0.95)],
          }),
        );
      },
      terminalRuntimeEnv(undefined, "claude-code"),
    );
  },
  150000,
);

// Opt-in acceptance uses the installed Claude launcher and actual provider.
// Dense output matters: a sparse transcript hid the display wrapper's
// per-chunk parsing delay even at a large viewport.
test.skipIf(!canRun || process.env.AGENT_CANVAS_GHOSTTY_DENSE_SCROLL_PROFILE !== "1")(
  "real Claude completes dense fullscreen scroll redraws promptly",
  async () => {
    await browserHarness(
      async (page) => {
        await page.setViewportSize({ width: 2000, height: 1200 });
        await page.locator("[data-terminal-input]").focus();
        await page.keyboard.insertText(liveClaudeCommand());
        await page.keyboard.press("Enter");
        await rendered(page, "Claude Code", 30000);
        await page.keyboard.insertText(
          "Output exactly 90 numbered lines DENSE_ROW_01 through DENSE_ROW_90. After each label write this sentence THREE times on that same line: The terminal must preserve complete styled screen updates and respond promptly while scrolling through a long production conversation. Use no tools and no code fences. After all 90 lines output DENSE_DONE.",
        );
        await page.waitForTimeout(200);
        await page.keyboard.press("Enter");
        await rendered(page, "DENSE_ROW_90 The terminal", 120000);
        await page.waitForTimeout(2000);
        await page.mouse.move(450, 300);
        await page.waitForTimeout(100);
        const delays: number[] = [];
        for (const delta of [-72, -72, -72, -72, 72, 72, 72, 72]) {
          const before = await page.evaluate(() => {
            window.terminalEvidence.timings.length = 0;
            window.terminalEvidence.measurePerformance = true;
            return window.terminalEvidence.snapshots
              .at(-1)!
              .rowData.map((row) => row.text)
              .join("\n");
          });
          await page.mouse.wheel(0, delta);
          await page.waitForTimeout(800);
          const timings = await page.evaluate(() => window.terminalEvidence.timings);
          const wheel = timings.find((event) => event.kind === "wheel")!;
          const paint = timings.find(
            (event) => event.kind === "paint" && event.at >= wheel.at && event.text !== before,
          );
          expect(paint).toBeDefined();
          delays.push(paint!.at + paint!.duration - wheel.at);
          expect(timings.filter((event) => event.kind === "timeout")).toHaveLength(0);
        }
        console.log("Dense Claude scroll timings", JSON.stringify(delays));
        if (process.env.AGENT_CANVAS_GHOSTTY_SCROLL_TIMINGS) {
          const { writeFileSync } = await import("node:fs");
          writeFileSync(process.env.AGENT_CANVAS_GHOSTTY_SCROLL_TIMINGS, JSON.stringify(delays));
        }
        expect(Math.max(...delays)).toBeLessThan(300);
        expect(await page.evaluate(() => window.terminalEvidence.synchronizedSnapshots)).toBe(0);
      },
      terminalRuntimeEnv(undefined, "claude-code"),
    );
  },
  180000,
);

// Opt-in latency benchmark through the actual rmux -> daemon WebSocket -> WASM
// -> canvas path. The deterministic PTY workload is not provider acceptance.
test.skipIf(!canRun || process.env.AGENT_CANVAS_GHOSTTY_LATENCY_PROFILE !== "1")(
  "real rmux measures key-to-paint latency for echo and dense redraws",
  async () => {
    await browserHarness(async (page, { terminal }) => {
      await page.setViewportSize({ width: 2000, height: 1200 });
      const script = [
        "import os, tty",
        "tty.setraw(0)",
        "os.write(1, b'\\x1b[?1049h\\x1b[2J\\x1b[HLATENCY_READY')",
        "count = 0",
        "while True:",
        " for key in os.read(0, 4096):",
        "  count += 1",
        "  cols, rows = os.get_terminal_size()",
        "  frame = '\\x1b[?2026h\\x1b[H'",
        "  if key == 100:",
        "   for row in range(rows):",
        "    frame += '\\x1b[%d;1H' % (row + 1)",
        "    frame += ('\\x1b[36m%06d \\x1b[0mterminal responsiveness ' % count * cols)[:cols * 2]",
        "  frame += '\\x1b[H\\x1b[2KFRAME_%03d\\x1b[?2026l' % count",
        "  os.write(1, frame.encode())",
      ].join("\n");
      terminal.writeLine(shellCommand(["python3", "-c", script]));
      await rendered(page, "LATENCY_READY");
      await page.waitForTimeout(800);
      await page.locator("[data-terminal-input]").focus();
      const cdp = useWebKit ? undefined : await page.context().newCDPSession(page);
      await cdp?.send("Profiler.enable");
      await cdp?.send("Profiler.start");
      const results: Record<string, unknown>[] = [];
      let count = 0;
      for (const key of ["e", "d"]) {
        const samples: { keyToPaintMs: number; paintMs: number; fitCalls: number }[] = [];
        for (let index = 0; index < 30; index++) {
          const marker = `FRAME_${String(++count).padStart(3, "0")}`;
          await page.evaluate(() => {
            window.terminalEvidence.timings.length = 0;
            window.terminalEvidence.measurePerformance = true;
          });
          await page.keyboard.press(key);
          await rendered(page, marker);
          samples.push(
            await page.evaluate((needle) => {
              const timings = window.terminalEvidence.timings;
              const key = timings.find((event) => event.kind === "key")!;
              const paint = timings.find(
                (event) => event.kind === "paint" && event.text?.includes(needle),
              )!;
              return {
                keyToPaintMs: paint.at + paint.duration - key.at,
                paintMs: paint.duration,
                fitCalls: timings.filter((event) => event.kind === "fit").length,
              };
            }, marker),
          );
        }
        const percentile = (values: number[], fraction: number) =>
          values.sort((a, b) => a - b)[Math.floor(values.length * fraction)];
        results.push({
          workload: key === "e" ? "echo" : "dense",
          keyToPaintMedianMs: percentile(
            samples.map((sample) => sample.keyToPaintMs),
            0.5,
          ),
          keyToPaintP95Ms: percentile(
            samples.map((sample) => sample.keyToPaintMs),
            0.95,
          ),
          paintMedianMs: percentile(
            samples.map((sample) => sample.paintMs),
            0.5,
          ),
          fitCalls: samples.reduce((sum, sample) => sum + sample.fitCalls, 0),
          samples,
        });
      }
      const profile = (await cdp?.send("Profiler.stop"))?.profile;
      await cdp?.detach();
      console.log(
        "PTY_LATENCY",
        JSON.stringify({
          browser: useWebKit ? "webkit" : "chromium",
          results: results.map(({ samples: _, ...summary }) => summary),
        }),
      );
      if (process.env.AGENT_CANVAS_GHOSTTY_LATENCY_RESULT) {
        const { writeFileSync } = await import("node:fs");
        writeFileSync(
          process.env.AGENT_CANVAS_GHOSTTY_LATENCY_RESULT,
          JSON.stringify({ results, profile }),
        );
      }
      expect(await page.evaluate(() => window.terminalEvidence.synchronizedSnapshots)).toBe(0);
    });
  },
  60000,
);

function liveClaudeCommand() {
  const binary = process.env.AGENT_CANVAS_GHOSTTY_CLAUDE_BIN ?? commandPath("claude");
  if (!binary) throw new Error("Claude Code is required for live acceptance");
  return shellCommand([
    binary,
    "--permission-mode",
    "default",
    "--setting-sources",
    "",
    "--settings",
    '{"disableAllHooks":true}',
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--tools",
    "",
    "--disable-slash-commands",
    "--system-prompt",
    "You are testing terminal input and output. Reply only as requested. Do not use tools.",
  ]);
}
