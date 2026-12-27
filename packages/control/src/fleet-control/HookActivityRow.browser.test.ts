import { expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "conversation displays native hook waiting separately from the assistant answer",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/hook-activity.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    expect(bundle.success).toBe(true);
    const script = bundle.outputs.find((output) => output.path.endsWith(".js"))!;
    const css = (
      await Promise.all(
        bundle.outputs
          .filter((output) => output.path.endsWith(".css"))
          .map((output) => output.text()),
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
          '<html><head><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
      await page.goto(`http://127.0.0.1:${server.port}`);
      await page.getByText("Waiting for the provider hook to finish.", { exact: true }).waitFor();
      expect(await page.getByText("The assistant answer is ready.", { exact: true }).count()).toBe(
        1,
      );
      expect(await page.getByLabel("Stop hook running", { exact: true }).count()).toBe(1);
      mkdirSync("/tmp/agent-canvas-review-qa", { recursive: true });
      await page.screenshot({
        path: "/tmp/agent-canvas-review-qa/hook-running.png",
        animations: "disabled",
      });
      await page.getByRole("button", { name: "Receive native hook response", exact: true }).click();
      await page.getByLabel("Stop hook failed", { exact: true }).waitFor();
      expect(
        await page.getByText("Waiting for the provider hook to finish.", { exact: true }).count(),
      ).toBe(0);
      expect(await page.getByLabel("Stop hook running", { exact: true }).count()).toBe(0);
      expect(await page.getByText("Stop hook failed (exit 1)", { exact: true }).count()).toBe(1);
    } finally {
      await browser.close();
      server.stop(true);
    }
  },
  30000,
);
