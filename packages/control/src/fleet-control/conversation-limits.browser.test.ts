import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "usage shows observation time and hides unavailable or late prior-session account data",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/conversation-operations.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    expect(bundle.success).toBe(true);
    const current = {
      unavailable: false,
      observedAt: "2026-09-20T00:00:00Z",
      account: { email: "old@example.test" },
      limits: { usedPercent: 10, windowDurationMins: 300 },
    };
    let hold = false;
    let release: (() => void) | undefined;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/fixture.js")
          return new Response(bundle.outputs[0], {
            headers: { "Content-Type": "text/javascript" },
          });
        if (path.endsWith("/conversation/limits")) {
          if (path.includes("/first/")) {
            if (hold)
              await new Promise<void>((resolve) => {
                release = resolve;
              });
            return Response.json(current);
          }
          // Even if an older server supplied stale values with the failure flag,
          // the UI must never render them as current account information.
          return Response.json({
            ...current,
            unavailable: true,
            observedAt: null,
            reason: "Native connection closed",
          });
        }
        return new Response(
          '<!doctype html><html><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "Content-Type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${server.port}/limits`);
      await page.getByText("old@example.test", { exact: true }).waitFor();
      expect(await page.getByText("90% remaining", { exact: true }).count()).toBe(1);
      expect(await page.getByText(/^Observed /).count()).toBe(1);
      await page.getByRole("button", { name: "Switch usage session" }).click();
      await page
        .getByText("Account usage unavailable. Native connection closed", { exact: true })
        .waitFor();
      expect(await page.getByText("old@example.test", { exact: true }).count()).toBe(0);
      expect(await page.getByText("90% remaining", { exact: true }).count()).toBe(0);
      hold = true;
      await page.reload();
      await page.getByText("Loading account usage…", { exact: true }).waitFor();
      while (!release) await Bun.sleep(10);
      await page.getByRole("button", { name: "Switch usage session" }).click();
      await page
        .getByText("Account usage unavailable. Native connection closed", { exact: true })
        .waitFor();
      release();
      await page.waitForTimeout(100);
      expect(await page.getByText("old@example.test", { exact: true }).count()).toBe(0);
      expect(
        await page
          .getByText("Account usage unavailable. Native connection closed", { exact: true })
          .count(),
      ).toBe(1);
    } finally {
      release?.();
      await browser.close();
      await server.stop(true);
    }
  },
  30_000,
);
