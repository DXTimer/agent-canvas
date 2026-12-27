import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "follow-up sends once, clears only its submitted draft, and retains failed/new-session drafts",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/session-composer.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    expect(bundle.success).toBe(true);
    const calls: { path: string; body: unknown }[] = [];
    let release: ((fail?: boolean) => void) | undefined;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/fixture.js")
          return new Response(bundle.outputs[0], {
            headers: { "Content-Type": "text/javascript" },
          });
        if (request.method === "POST") {
          calls.push({ path, body: await request.json() });
          const fail = await new Promise<boolean>((resolve) => {
            release = (fail = false) => resolve(fail);
          });
          return fail
            ? Response.json({ error: "Follow-up refused" }, { status: 503 })
            : Response.json({ session: {}, event: {} });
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
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.port}`);
      const input = page.getByRole("textbox", { name: "Session follow-up", exact: true });
      const send = async (value: string) => {
        await input.fill(value);
        await input.press("Enter");
        await page.getByText("Sending…", { exact: true }).waitFor();
        await page.waitForTimeout(50);
      };
      const settled = () =>
        page.getByText("Sending…", { exact: true }).waitFor({ state: "hidden" });
      await send("First message");
      await input.press("Enter");
      expect(calls).toHaveLength(1);
      expect(await input.textContent()).toBe("First message");
      release?.();
      await settled();
      expect(await input.textContent()).toBe("");
      await input.press("Enter");
      expect(calls).toHaveLength(1);

      await send("Keep on failure");
      release?.(true);
      await page.getByText("Follow-up refused", { exact: true }).waitFor();
      expect(await input.textContent()).toBe("Keep on failure");
      expect(calls).toHaveLength(2);
      await input.press("Enter");
      await page.getByText("Sending…", { exact: true }).waitFor();
      await page.waitForTimeout(50);
      release?.();
      await settled();
      expect(await input.textContent()).toBe("");
      expect(await page.getByText("Follow-up refused", { exact: true }).count()).toBe(0);

      await send("Sent draft");
      await input.fill("Next draft");
      release?.();
      await settled();
      expect(await input.textContent()).toBe("Next draft");
      await send("Same text");
      await input.fill("Different text");
      await input.fill("Same text");
      release?.();
      await settled();
      expect(await input.textContent()).toBe("Same text");

      await send("Old session message");
      await page
        .getByRole("button", { name: "Fixture select second session", exact: true })
        .click();
      expect(await input.textContent()).toBe("");
      await input.fill("Second session draft");
      release?.();
      await page.waitForTimeout(100);
      expect(await input.textContent()).toBe("Second session draft");
      expect(calls).toHaveLength(6);
      expect(calls.map((call) => call.body)).toEqual(
        [
          "First message",
          "Keep on failure",
          "Keep on failure",
          "Sent draft",
          "Same text",
          "Old session message",
        ].map((text) => ({ text })),
      );
      expect(calls.every((call) => call.path.includes("session-one"))).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      release?.();
      await browser.close();
      await server.stop(true);
    }
  },
  30000,
);
