import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import type { StructuredTurnInput } from "@agent-canvas/shared";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test.skipIf(!existsSync(chrome))(
  "Built-in commands preserve prompt text, gate provider commands by document position, and persist slash skills preference",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/coding-composer.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    expect(bundle.success).toBe(true);
    const styles = (
      await Promise.all(
        ["@astryxdesign/core/reset.css", "@astryxdesign/core/astryx.css"].map((path) =>
          Bun.file(new URL(import.meta.resolve(path))).text(),
        ),
      )
    ).join("\n");
    const submissions: { input: StructuredTurnInput }[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/fixture.js")
          return new Response(bundle.outputs[0], {
            headers: { "Content-Type": "text/javascript" },
          });
        if (url.pathname === "/styles.css")
          return new Response(styles, { headers: { "Content-Type": "text/css" } });
        if (url.pathname.endsWith("/turns")) {
          const value = await request.json();
          submissions.push(value);
          return Response.json({ submission: { ...value, state: "queued" } });
        }
        return new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="/styles.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "Content-Type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
      page.setDefaultTimeout(5000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(server.url.href);
      const input = page.getByRole("textbox", { name: "Session follow-up", exact: true });
      await input.fill("/review");
      await page.getByRole("button", { name: "/review", exact: true }).waitFor();
      await input.fill("Keep this text /review");
      expect(await page.getByRole("button", { name: "/review", exact: true }).count()).toBe(0);
      await input.fill("First paragraph\n/review");
      expect(await page.getByRole("button", { name: "/review", exact: true }).count()).toBe(0);
      await input.fill("Keep this text\n/plan");
      await page.getByRole("button", { name: "/plan", exact: true }).click();
      expect(await input.innerText()).toContain("Keep this text");
      expect(await input.innerText()).not.toContain("/plan");
      expect(
        await page
          .getByRole("button", { name: "Plan first", exact: true })
          .getAttribute("aria-pressed"),
      ).toBe("true");
      await input.fill("Keep this text /default");
      await input.press("Tab");
      expect(
        await page
          .getByRole("button", { name: "Plan first", exact: true })
          .getAttribute("aria-pressed"),
      ).toBe("false");
      await input.fill("Keep this text /model");
      await input.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Model options" });
      await dialog.waitFor();
      await dialog.getByRole("combobox", { name: "Model", exact: true }).click();
      await page.getByRole("option", { name: "Test model", exact: true }).waitFor();
      await page.screenshot({
        path: "/tmp/agent-canvas-composer-model-picker.png",
        animations: "disabled",
      });
      await page.setViewportSize({ width: 390, height: 900 });
      const bounds = await dialog.boundingBox();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
      await page.screenshot({
        path: "/tmp/agent-canvas-composer-model-picker-narrow.png",
        animations: "disabled",
      });
      await page.getByRole("option", { name: "Test model", exact: true }).click();
      await page.mouse.click(2, 2);
      await dialog.waitFor({ state: "hidden" });
      expect(await input.innerText()).toContain("Keep this text");
      expect(submissions).toHaveLength(0);
      await input.fill("/skill:test");
      await page.getByRole("button", { name: "/skill:testing", exact: true }).click();
      expect(await input.locator("mark[data-composer-context]").count()).toBe(1);
      // Settings → Composer owns this preference; open composers follow it live.
      await page.evaluate(() => {
        localStorage.setItem("agent-canvas:composer:slash-skills", "false");
        window.dispatchEvent(new Event("agent-canvas:composer-preferences"));
      });
      await input.fill("/skill:test");
      expect(await page.getByRole("button", { name: "/skill:testing", exact: true }).count()).toBe(
        0,
      );
      await page.reload();
      await input.waitFor();
      await input.fill("/skill:test");
      expect(await page.getByRole("button", { name: "/skill:testing", exact: true }).count()).toBe(
        0,
      );
      await input.fill("$test");
      await page.getByRole("button", { name: "$testing", exact: true }).click();
      await page.getByRole("button", { name: "Queue message", exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector('[role="textbox"]')?.textContent === "",
      );
      expect(submissions).toHaveLength(1);
      expect(submissions[0]?.input).toMatchObject({
        model: "model",
        mode: "default",
        skills: [{ name: "testing", path: "/skills/testing" }],
      });
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  30_000,
);
