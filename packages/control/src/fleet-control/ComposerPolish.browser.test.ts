import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { buildBrowserFixtureAssets } from "./browser-fixture-build";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "composer keeps every control visible, preserves drafts through popovers, and wraps in both production themes",
  async () => {
    const assets = await buildBrowserFixtureAssets(
      `${import.meta.dir}/composer-polish.browser-fixture.tsx`,
    );
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/fixture.js")
          return new Response(assets.script, { headers: { "content-type": "text/javascript" } });
        if (path === "/fixture.css")
          return new Response(assets.css, { headers: { "content-type": "text/css" } });
        return new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      for (const theme of ["light", "dark"])
        for (const width of [1440, 390, 320]) {
          const page = await browser.newPage({ viewport: { width, height: 900 } });
          page.setDefaultTimeout(5000);
          const errors: string[] = [];
          page.on("pageerror", (error) => errors.push(error.message));
          await page.goto(`http://127.0.0.1:${server.port}/?theme=${theme}&suggestions`);
          const input = page.getByRole("textbox", { name: "Session follow-up", exact: true });
          await input.fill("Keep this draft while I adjust the agent options.");
          // Every per-message and per-task control is on the toolbar; nothing
          // hides behind an overflow menu or a settings dialog.
          expect(
            await page.getByRole("button", { name: "More composer controls", exact: true }).count(),
          ).toBe(0);
          const worktree = page.getByRole("button", { name: "Worktree", exact: true });
          const chromeToggle = page.getByRole("button", { name: "Chrome", exact: true });
          const plan = page.getByRole("button", { name: "Plan first", exact: true });
          for (const control of [worktree, chromeToggle, plan])
            expect(await control.isVisible()).toBe(true);
          expect(await worktree.getAttribute("aria-pressed")).toBe("false");
          await worktree.click();
          expect(await worktree.getAttribute("aria-pressed")).toBe("true");
          await plan.click();
          expect(await plan.getAttribute("aria-pressed")).toBe("true");

          // Reasoning and service tier live in the model chip's popover.
          const model = page.getByRole("button", { name: "GPT-6 Astra", exact: true });
          await model.click();
          const options = page.getByRole("dialog", { name: "Model options" });
          const search = options.getByRole("textbox", { name: "Search models", exact: true });
          // Re-entering search after interacting elsewhere in the inline
          // picker must never hand focus to the composer's editor.
          for (let attempt = 0; attempt < 2; attempt++) {
            await options.getByRole("button", { name: "Favorite models", exact: true }).click();
            await search.click();
            expect(await search.evaluate((element) => element === document.activeElement)).toBe(
              true,
            );
            await search.fill("Astra");
            expect(await input.textContent()).toBe(
              "Keep this draft while I adjust the agent options.",
            );
            await search.fill("");
            await options.getByRole("button", { name: "Current provider", exact: true }).click();
          }
          await options.getByRole("combobox", { name: "Reasoning effort", exact: true }).click();
          await page.getByRole("option", { name: "high", exact: true }).click();
          await search.click();
          expect(await search.evaluate((element) => element === document.activeElement)).toBe(true);
          const box = await options.boundingBox();
          expect(box!.x).toBeGreaterThanOrEqual(0);
          expect(box!.x + box!.width).toBeLessThanOrEqual(width);
          await page.screenshot({
            path: `/tmp/agent-canvas-composer-model-${theme}-${width}.png`,
          });
          // Light dismiss still works after searching and changing options.
          await page.mouse.click(2, 2);
          await options.waitFor({ state: "hidden" });
          await page.getByRole("button", { name: "GPT-6 Astra · high", exact: true }).waitFor();
          expect(await input.textContent()).toBe(
            "Keep this draft while I adjust the agent options.",
          );

          const chooser = page.waitForEvent("filechooser");
          await page.getByRole("button", { name: "Attach", exact: true }).click();
          await page.getByRole("menuitem", { name: /^Files/ }).click();
          await (
            await chooser
          ).setFiles({
            name: "context.txt",
            mimeType: "text/plain",
            buffer: Buffer.from("Visual fixture"),
          });
          await page.getByText("context.txt", { exact: true }).waitFor();
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          ).toBe(true);
          await page.screenshot({
            path: `/tmp/agent-canvas-composer-controls-${theme}-${width}.png`,
          });
          await page.reload();
          await input.waitFor();
          expect(await input.textContent()).toBe(
            "Keep this draft while I adjust the agent options.",
          );
          await page.getByText("context.txt", { exact: true }).waitFor();
          const composerBounds = await input.boundingBox();
          await input.fill("/");
          const commands = page.getByRole("listbox", { name: "Commands", exact: true });
          await commands.waitFor();
          expect(await commands.getByRole("option").count()).toBeGreaterThan(8);
          // Editing the query keeps focus and suggestions; the overlay never
          // pushes the editor down as the catalog grows.
          await input.click();
          expect(await commands.isVisible()).toBe(true);
          expect((await input.boundingBox())!.y).toBe(composerBounds!.y);
          await input.press("End");
          const selected = commands.locator('[aria-selected="true"]');
          expect(await selected.getAttribute("aria-label")).toBe("/skill:testing");
          expect(
            await selected.evaluate((row) => {
              const bounds = row.parentElement!.getBoundingClientRect();
              const rect = row.getBoundingClientRect();
              return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
            }),
          ).toBe(true);
          await input.fill("/changes");
          await page.getByRole("option", { name: "/review", exact: true }).click();
          expect(await input.textContent()).toBe("/review ");
          expect(await input.evaluate((element) => element === document.activeElement)).toBe(true);
          // A hard break ends the current query; the next line starts a new one.
          await input.fill("/");
          await input.press("Shift+Enter");
          await commands.waitFor({ state: "hidden" });
          await input.pressSequentially("@session");
          await page.getByRole("option", { name: "session.ts", exact: true }).waitFor();
          await input.press("Escape");
          await page
            .getByRole("listbox", { name: "Files", exact: true })
            .waitFor({ state: "hidden" });
          expect(await input.textContent()).toContain("@session");
          expect(errors).toEqual([]);
          await page.close();
        }
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  30000,
);
