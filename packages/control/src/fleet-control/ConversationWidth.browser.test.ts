import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test.skipIf(!existsSync(chrome))(
  "conversation and reusable composer share a centered 768px responsive column in both themes",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/conversation-width.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: {
        "process.env.NODE_ENV": JSON.stringify("production"),
        "import.meta.env": JSON.stringify({ DEV: false }),
      },
    });
    if (!bundle.success) throw new Error(bundle.logs.join("\n"));
    const script = bundle.outputs.find((item) => item.path.endsWith(".js"))!;
    const css = (
      await Promise.all(
        bundle.outputs.filter((item) => item.path.endsWith(".css")).map((item) => item.text()),
      )
    ).join("\n");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/fixture.js")
          return new Response(script, { headers: { "content-type": "text/javascript" } });
        if (path === "/fixture.css")
          return new Response(css, { headers: { "content-type": "text/css" } });
        return new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      for (const theme of ["light", "dark"])
        for (const width of [1440, 390]) {
          const page = await browser.newPage({ viewport: { width, height: 1000 } });
          const errors: string[] = [];
          page.on("pageerror", (error) => errors.push(error.message));
          await page.goto(`http://127.0.0.1:${server.port}/?theme=${theme}`);
          const input = page.getByRole("textbox", { name: "Session follow-up", exact: true });
          await input.fill("Review this layout without changing my draft.");
          const columns = page.locator(".coding-conversation-column");
          expect(await columns.count()).toBe(2);
          const geometry = await columns.evaluateAll((elements) =>
            elements.map((element) => {
              const box = element.getBoundingClientRect(),
                parent = element.parentElement!.getBoundingClientRect();
              return {
                width: box.width,
                offset: Math.abs((box.left + box.right) / 2 - (parent.left + parent.right) / 2),
                available: parent.width,
              };
            }),
          );
          for (const column of geometry) {
            expect(column.width).toBeLessThanOrEqual(768.5);
            expect(Math.abs(column.width - Math.min(768, column.available))).toBeLessThan(1);
            expect(column.offset).toBeLessThan(1);
          }
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          ).toBe(true);
          expect(await input.innerText()).toBe("Review this layout without changing my draft.");
          await page.screenshot({
            path: `/tmp/agent-canvas-width-${theme}-${width}.png`,
            fullPage: true,
          });
          await page.goto(`http://127.0.0.1:${server.port}/?theme=${theme}&initial=1`);
          await page.getByRole("button", { name: "Start task", exact: true }).waitFor();
          const initial = await page.locator(".coding-conversation-column").last().boundingBox();
          expect(initial!.width).toBeLessThanOrEqual(768.5);
          expect(initial!.width).toBeGreaterThan(width < 768 ? width - 50 : 767);
          expect(errors).toEqual([]);
          await page.close();
        }
      for (const collapsed of [false, true]) {
        const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
        await page.goto(
          `http://127.0.0.1:${server.port}/?sessions=1${collapsed ? "&collapsed=1" : ""}`,
        );
        const input = page.getByRole("textbox", { name: "Session follow-up", exact: true });
        const panel = page.getByRole("complementary", { name: "Session sidepanel" });
        const expand = page.getByRole("button", { name: "Expand session sidepanel", exact: true });
        await input.fill("Retain this draft across navigation.");
        const originalEditor = await input.elementHandle();
        expect(await panel.count()).toBe(collapsed ? 0 : 1);
        await page.setViewportSize({ width: 390, height: 1000 });
        await expand.waitFor();
        await panel.waitFor({ state: "detached" });
        await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        expect(
          await page.getByRole("button", { name: "Search and commands", exact: true }).isVisible(),
        ).toBe(true);
        expect(
          await page.getByRole("button", { name: "Start a new session", exact: true }).isVisible(),
        ).toBe(true);
        expect((await input.boundingBox())!.width).toBeGreaterThan(300);
        await input.press("/");
        expect(await panel.count()).toBe(0);
        expect(await input.innerText()).toBe("Retain this draft across navigation./");
        // The custom desktop title bar must still let AppShell render its mobile drawer.
        await page.getByRole("button", { name: "Open navigation", exact: true }).click();
        await page.getByRole("button", { name: "All sessions", exact: true }).waitFor();
        await page.getByRole("button", { name: "Close navigation", exact: true }).click();
        // A non-editing slash opens and focuses the list even if it already
        // owns the keyboard region. IME and modifier combinations are ignored.
        await page.locator("body").click({ position: { x: 2, y: 2 } });
        await page.keyboard.press("/");
        const filter = page.getByRole("textbox", { name: "Filter sessions", exact: true });
        await filter.waitFor();
        expect((await panel.boundingBox())!.width).toBeGreaterThan(389);
        expect(await input.isVisible()).toBe(false);
        expect(await originalEditor!.evaluate((node) => node.isConnected)).toBe(true);
        await page.waitForFunction(() =>
          document.activeElement?.hasAttribute("data-session-filter"),
        );
        expect(await filter.evaluate((node) => document.activeElement === node)).toBe(true);
        await page.getByRole("button", { name: "Collapse session sidepanel", exact: true }).click();
        await page.locator("body").click({ position: { x: 2, y: 2 } });
        await page.locator("body").dispatchEvent("keydown", { key: "/", isComposing: true });
        await page.locator("body").dispatchEvent("keydown", { key: "/", ctrlKey: true });
        expect(await panel.count()).toBe(0);
        await page.keyboard.press("/");
        await filter.waitFor();
        await page.waitForFunction(() =>
          document.activeElement?.hasAttribute("data-session-filter"),
        );
        expect(await filter.evaluate((node) => document.activeElement === node)).toBe(true);
        await page.getByText("Another conversation", { exact: true }).click();
        await expand.waitFor();
        expect(await input.innerText()).toBe("Retain this draft across navigation./");
        expect(await originalEditor!.evaluate((node) => node.isConnected)).toBe(true);
        await page.getByRole("button", { name: "Back to sessions", exact: true }).click();
        await panel.waitFor();
        await page.waitForFunction(() => document.activeElement?.id === "sessions-listbox");
        expect(
          await page
            .locator("#sessions-listbox")
            .evaluate((node) => document.activeElement === node),
        ).toBe(true);
        await page.getByRole("button", { name: "New", exact: true }).click();
        await expand.waitFor();
        await page.setViewportSize({ width: 1440, height: 1000 });
        if (collapsed) await expand.waitFor();
        else await panel.waitFor();
        expect(await panel.count()).toBe(collapsed ? 0 : 1);
        await page.setViewportSize({ width: 320, height: 1000 });
        await expand.waitFor();
        await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
        await page.screenshot({ path: "/tmp/agent-canvas-width-shell-320.png", fullPage: true });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        await page.close();
      }
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  60000,
);
