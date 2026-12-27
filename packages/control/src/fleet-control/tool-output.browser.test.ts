import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "bulk tool output is lazy, paged and recoverable after errors",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/tool-output.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    expect(bundle.success).toBe(true);
    let requests = 0,
      fail = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/fixture.js")
          return new Response(bundle.outputs[0], {
            headers: { "Content-Type": "text/javascript" },
          });
        if (url.pathname.includes("/tool-output/")) {
          requests++;
          if (fail)
            return Response.json({ error: "Output was replaced. Refresh." }, { status: 404 });
          return Response.json(
            url.searchParams.has("afterChunk")
              ? { text: "SECOND PAGE", byteLength: 100000, format: "text" }
              : { text: "FIRST PAGE", byteLength: 100000, format: "text", afterChunk: 3 },
          );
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
      await page.goto(`http://127.0.0.1:${server.port}`);
      await page.getByRole("button", { name: "View full output" }).waitFor();
      expect(requests).toBe(0);
      await page.getByRole("button", { name: "View full output" }).click();
      await page.getByText("FIRST PAGE", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Next page" }).click();
      await page.getByText("SECOND PAGE", { exact: true }).waitFor();
      expect(await page.getByText("FIRST PAGE", { exact: true }).count()).toBe(0);
      await page.getByRole("button", { name: "Previous page" }).click();
      await page.getByText("FIRST PAGE", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Show preview" }).click();
      fail = true;
      await page.getByRole("button", { name: "View full output" }).click();
      await page.getByRole("alert").waitFor();
      fail = false;
      await page.getByRole("button", { name: "View full output" }).click();
      await page.getByText("FIRST PAGE", { exact: true }).waitFor();
      expect(requests).toBe(5);
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  30_000,
);
