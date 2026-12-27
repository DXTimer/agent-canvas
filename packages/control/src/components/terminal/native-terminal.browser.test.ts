import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, webkit } from "playwright-core";
import type { PresentationEvidence } from "./native-terminal.browser-fixture";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const useWebKit = process.env.AGENT_CANVAS_GHOSTTY_BROWSER === "webkit";
test.skipIf(!existsSync(useWebKit ? webkit.executablePath() : chrome))(
  "native session selection switches viewers, keeps hover labels local, and hides on route cleanup",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/native-terminal.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production"), "import.meta.env": "{}" },
    });
    if (!bundle.success) throw new Error(bundle.logs.join("\n"));
    const script = bundle.outputs.find((item) => item.path.endsWith(".js"))!;
    const css = (
      await Promise.all(
        bundle.outputs.filter((item) => item.path.endsWith(".css")).map((item) => item.text()),
      )
    ).join("\n");
    const viewports: unknown[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, server) {
        const path = new URL(request.url).pathname;
        if (path.startsWith("/ws/")) {
          if (server.upgrade(request)) return;
          return new Response("Upgrade required", { status: 400 });
        }
        if (path === "/fixture.js")
          return new Response(script, { headers: { "content-type": "text/javascript" } });
        if (path === "/fixture.css")
          return new Response(css, { headers: { "content-type": "text/css" } });
        return new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
      websocket: {
        open(socket) {
          socket.send(JSON.stringify({ type: "native-ready" }));
        },
        message(_socket, message) {
          viewports.push(JSON.parse(String(message)));
        },
      },
    });
    const browser = useWebKit
      ? await webkit.launch({ headless: true })
      : await chromium.launch({ headless: true, executablePath: chrome });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
      page.setDefaultTimeout(5000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.port}`);
      const last = () => page.evaluate(() => window.nativePresentationEvidence.at(-1));
      await page.waitForFunction(() => !!window.nativePresentationEvidence.at(-1)?.bounds);
      const first = (await last()) as PresentationEvidence;
      expect(first.sessionId).toBe("session-one");
      await page.evaluate(() =>
        window.emitNativeTerminalGeometry({
          sessionId: "session-one",
          action: "geometry",
          cols: 140,
          rows: 44,
          visible: true,
          focused: true,
        }),
      );
      for (let i = 0; !viewports.length && i < 100; i++) await Bun.sleep(10);
      expect(viewports).toEqual([
        { type: "resize", outputGeometry: true, cols: 140, rows: 44, visible: true, focused: true },
      ]);
      expect(first.bounds!.x).toBeGreaterThan(200);
      expect(first.bounds!.y).toBeGreaterThanOrEqual(48);
      expect(first.bounds!.y).toBeLessThan(50);
      expect(first.appearance).toEqual({ colorScheme: "light", fontSize: 13 });
      expect(await page.getByText("Ghostty · Local session").count()).toBe(0);
      expect(first.bounds!.height).toBeGreaterThan(700);
      expect(first.bounds!.width).toBeGreaterThan(1000);
      const slot = await page.locator("[data-native-terminal-slot]").boundingBox();
      expect(Math.abs(first.bounds!.x - slot!.x)).toBeLessThan(1);
      expect(Math.abs(first.bounds!.width - slot!.width)).toBeLessThan(1);
      expect(first.bounds!.y + first.bounds!.height).toBeLessThanOrEqual(961);
      await page.getByRole("button", { name: "Toggle sidebar", exact: true }).click();
      await page.waitForFunction(
        (x) => (window.nativePresentationEvidence.at(-1)?.bounds?.x ?? x) < x,
        first.bounds!.x,
      );
      const collapsed = (await last())!.bounds!;
      expect(collapsed.width).toBeGreaterThan(first.bounds!.width);
      const hoverStart = await page.evaluate(() => window.nativePresentationEvidence.length);
      await page.getByRole("button", { name: "Sessions", exact: true }).hover();
      await page
        .locator(".astryx-tooltip")
        .filter({ hasText: "Sessions hint" })
        .waitFor({ state: "visible" });
      await page.waitForFunction(() => {
        const label = [...document.querySelectorAll(".astryx-tooltip")].find(
          (element) => element.textContent === "Sessions hint",
        );
        if (!label || label.getAnimations().some((animation) => animation.playState === "running"))
          return false;
        const box = label.getBoundingClientRect();
        return window.nativePresentationEvidence
          .at(-1)
          ?.exclusions.some(
            (hole) => Math.abs(hole.x - box.x) < 0.5 && Math.abs(hole.y - box.y) < 0.5,
          );
      });
      const hovered = (await last())!;
      expect(hovered.bounds).toEqual(collapsed);
      expect(hovered.focus).toBe(false);
      expect(
        await page.evaluate(
          (start) =>
            window.nativePresentationEvidence.slice(start).every((entry) => entry.bounds !== null),
          hoverStart,
        ),
      ).toBe(true);
      const tooltip = await page
        .locator(".astryx-tooltip")
        .filter({ hasText: "Sessions hint" })
        .boundingBox();
      const hole = hovered.exclusions[0]!;
      expect(Math.abs(hole.x - tooltip!.x)).toBeLessThan(1);
      expect(Math.abs(hole.y - tooltip!.y)).toBeLessThan(1);
      expect(Math.abs(hole.width - tooltip!.width)).toBeLessThan(1);
      expect(Math.abs(hole.height - tooltip!.height)).toBeLessThan(1);
      expect(hole.cornerRadius).toBeGreaterThan(0);
      const cssRadius = await page
        .locator(".astryx-tooltip")
        .filter({ hasText: "Sessions hint" })
        .evaluate((element) => parseFloat(getComputedStyle(element).borderTopLeftRadius));
      expect(hole.cornerRadius).toBe(Math.min(cssRadius, hole.width / 2, hole.height / 2));
      expect(hole.width * hole.height).toBeLessThan((collapsed.width * collapsed.height) / 20);
      await page.getByRole("button", { name: "Toggle sidebar", exact: true }).hover();
      await page
        .locator(".astryx-tooltip")
        .filter({ hasText: "Sidebar hint" })
        .waitFor({ state: "visible" });
      await page.waitForFunction(() => {
        const tooltip = [...document.querySelectorAll(".astryx-tooltip")].find(
          (element) => element.textContent === "Sidebar hint",
        );
        const box = tooltip?.getBoundingClientRect();
        return (
          !!box &&
          window.nativePresentationEvidence
            .at(-1)
            ?.exclusions.some(
              (hole) => Math.abs(hole.x - box.x) < 1 && Math.abs(hole.y - box.y) < 1,
            )
        );
      });
      expect((await last())!.bounds).toEqual(collapsed);
      await page.setViewportSize({ width: 1100, height: 720 });
      await page.waitForFunction(
        () => window.nativePresentationEvidence.at(-1)?.bounds?.viewportHeight === 720,
      );
      const resized = (await last())!.bounds!;
      expect(resized.y + resized.height).toBeLessThanOrEqual(721);
      await page.getByRole("button", { name: "Open dialog", exact: true }).click();
      await page.waitForFunction(() => window.nativePresentationEvidence.at(-1)?.bounds === null);
      await page.getByRole("button", { name: "Close dialog", exact: true }).click();
      await page.waitForFunction(() => !!window.nativePresentationEvidence.at(-1)?.bounds);
      const appearanceBounds = (await last())!.bounds;
      await page.getByRole("button", { name: "Toggle theme", exact: true }).click();
      try {
        await page.waitForFunction(
          () => window.nativePresentationEvidence.at(-1)?.appearance?.colorScheme === "dark",
          undefined,
          { timeout: 3000 },
        );
      } catch (error) {
        throw new Error(
          JSON.stringify({
            message: String(error),
            errors,
            evidence: await last(),
            theme: await page.locator("html").getAttribute("data-theme"),
          }),
          { cause: error },
        );
      }
      expect((await last())!.bounds).toEqual(appearanceBounds);
      expect((await last())!.focus).toBe(false);
      await page.getByRole("button", { name: "Zoom terminal", exact: true }).click();
      await page.waitForFunction(
        () => window.nativePresentationEvidence.at(-1)?.appearance?.fontSize === 15.6,
      );
      expect((await last())!.bounds).toEqual(appearanceBounds);
      const switchStart = await page.evaluate(() => window.nativePresentationEvidence.length);
      await page.getByRole("button", { name: "Next session", exact: true }).click();
      await page.waitForFunction(
        () =>
          window.nativePresentationEvidence.at(-1)?.sessionId === "session-two" &&
          !!window.nativePresentationEvidence.at(-1)?.bounds,
      );
      const switching = await page.evaluate(
        (start) => window.nativePresentationEvidence.slice(start),
        switchStart,
      );
      expect(
        switching.some(
          (entry) => entry.sessionId === "session-one" && entry.bounds === null && entry.release,
        ),
      ).toBe(true);
      expect(
        switching
          .filter((entry) => entry.bounds)
          .every((entry) => entry.sessionId === "session-two"),
      ).toBe(true);
      expect(await page.evaluate(() => window.nativePreparationEvidence)).toEqual([
        { sessionId: "session-one", hostId: "local-fixture" },
        { sessionId: "session-two", hostId: "local-fixture" },
      ]);
      await page.getByRole("button", { name: "Toggle terminal", exact: true }).click();
      await page.waitForFunction(() => window.nativePresentationEvidence.at(-1)?.bounds === null);
      expect(await page.locator("[data-native-terminal-slot]").count()).toBe(0);
      await page.getByRole("button", { name: "Toggle terminal", exact: true }).click();
      await page.waitForFunction(() => !!window.nativePresentationEvidence.at(-1)?.bounds);
      await page.evaluate(() => window.emitNativeTerminalEvent("session-one", "closed"));
      expect(await page.getByRole("button", { name: "Reattach terminal" }).count()).toBe(0);
      await page.evaluate(() => window.emitNativeTerminalEvent("session-two", "closed"));
      await page.getByRole("button", { name: "Reattach terminal" }).waitFor();
      await page.getByRole("button", { name: "Reattach terminal" }).click();
      await page.waitForFunction(() => !!window.nativePresentationEvidence.at(-1)?.bounds);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  30_000,
);
