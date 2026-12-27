import { test, expect } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright-core";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "timeline hierarchy stays compact, aligned and actionable in both themes",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/timeline-polish.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: {
        "process.env.NODE_ENV": '"production"',
        "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "production" }),
      },
    });
    if (!bundle.success) throw new Error(bundle.logs.join("\n"));
    const js = await bundle.outputs.find((output) => output.path.endsWith(".js"))!.text();
    const css = await bundle.outputs.find((output) => output.path.endsWith(".css"))!.text();
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/fixture.js")
          return new Response(js, { headers: { "Content-Type": "text/javascript" } });
        if (url.pathname === "/fixture.css")
          return new Response(css, { headers: { "Content-Type": "text/css" } });
        return new Response(
          '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "Content-Type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    const baseline = process.env.TIMELINE_POLISH_BASELINE === "1";
    const directory = `/tmp/canvas-timeline-polish-${baseline ? "before" : "after"}`;
    await mkdir(directory, { recursive: true });
    try {
      for (const theme of ["light", "dark"])
        for (const width of [1440, 390]) {
          const page = await browser.newPage({
            viewport: { width, height: 1000 },
            reducedMotion: "reduce",
          });
          const errors: string[] = [];
          page.on("pageerror", (error) => errors.push(error.message));
          await page.goto(`${server.url}?theme=${theme}`);
          await page.getByRole("button", { name: "Allow once", exact: true }).waitFor();
          await page.screenshot({ path: `${directory}/${theme}-${width}.png`, fullPage: true });
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          ).toBe(true);
          expect(await page.getByText("8 tests passed.").count()).toBe(0);
          if (!baseline) {
            const usage = page.getByRole("button", { name: /Usage · 22k tokens/ });
            await usage.click();
            expect(await page.getByText("21,800 input", { exact: true }).isVisible()).toBe(true);
            await usage.click();
            expect(await page.getByText("21,800 input", { exact: true }).isVisible()).toBe(false);
            const columns = await page.locator(".coding-conversation-column").evaluateAll((nodes) =>
              nodes.map((node) => ({
                x: node.getBoundingClientRect().x,
                width: node.getBoundingClientRect().width,
              })),
            );
            expect(columns.length).toBe(2);
            expect(Math.abs(columns[0]!.x - columns[1]!.x)).toBeLessThan(1);
            expect(Math.abs(columns[0]!.width - columns[1]!.width)).toBeLessThan(1);
          }
          await page.getByRole("button", { name: /src\/auth\/session.ts/ }).click();
          expect(await page.getByRole("button", { name: /Read/ }).count()).toBeGreaterThan(0);
          await page.getByRole("button", { name: "Allow once", exact: true }).click();
          await page.getByText("Decision: allow").waitFor();
          await page.goto(`${server.url}?theme=${theme}&question=1`);
          await page.getByRole("button", { name: "Both", exact: true }).click();
          expect(await page.getByRole("button", { name: "Send", exact: true }).isEnabled()).toBe(
            true,
          );
          await page.screenshot({
            path: `${directory}/${theme}-${width}-question.png`,
            fullPage: true,
          });
          await page.goto(`${server.url}?theme=${theme}&minimal=1`);
          await page.getByText("Hello!", { exact: true }).waitFor();
          await page.screenshot({
            path: `${directory}/${theme}-${width}-minimal.png`,
            fullPage: true,
          });
          expect(await page.getByRole("log").getAttribute("aria-busy")).toBe("true");
          expect(errors).toEqual([]);
          await page.close();
        }
    } finally {
      await browser.close();
      server.stop(true);
    }
  },
  90_000,
);
