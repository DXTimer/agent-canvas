import { expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

async function arrowPoints(page: Page, id: string) {
  return page.locator(`[data-shape-id="shape:workflow-edge-${id}"]`).evaluate((element) => {
    // Ignore the (longer) rectangular clipping path in <defs>.
    const path = [...element.querySelectorAll<SVGPathElement>("svg > g path")]
      .filter((item) => item.getTotalLength() > 0)
      .sort((a, b) => b.getTotalLength() - a.getTotalLength())[0];
    if (!path) throw new Error("Missing rendered arrow path");
    const transform = path.getScreenCTM()!;
    return Array.from({ length: 51 }, (_, index) => {
      const point = path
        .getPointAtLength((path.getTotalLength() * index) / 50)
        .matrixTransform(transform);
      return { x: point.x, y: point.y };
    });
  });
}

test.skipIf(!existsSync(chrome))(
  "workflow diagram keeps labels bounded, routes around steps, and preserves individual connection selection",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/workflow-graph.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    if (!bundle.success) throw new Error(bundle.logs.join("\n"));
    const javascript = await bundle.outputs.find((output) => output.path.endsWith(".js"))!.text();
    const css = await bundle.outputs.find((output) => output.path.endsWith(".css"))!.text();
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/fixture.js")
          return new Response(javascript, { headers: { "content-type": "text/javascript" } });
        if (path === "/fixture.css")
          return new Response(css, { headers: { "content-type": "text/css" } });
        return new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1320, height: 560 } });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.port}`);
      const steps = page.locator("[data-workflow-step]");
      await steps.nth(2).waitFor();
      await page.getByRole("button", { name: "Fit graph", exact: true }).click();
      expect(await steps.count()).toBe(3);
      expect((await steps.allTextContents()).join("\n")).not.toContain("00000000");
      expect(await page.locator(".tl-arrow-label").count()).toBe(0);
      const boxes = await steps.evaluateAll((elements) =>
        elements.map((element) => {
          const box = element.getBoundingClientRect();
          return { x: box.x, y: box.y, width: box.width, height: box.height };
        }),
      );
      expect(new Set(boxes.map((box) => Math.round(box.height))).size).toBe(1);
      expect(boxes[0].height).toBeLessThanOrEqual(104);
      // The skip connection must never run through the middle step, as it did in the report.
      const skipPoints = await arrowPoints(page, "worktree");
      const middle = page.locator('[id="shape:workflow-node-fold"]');
      const middleBox = (await middle.boundingBox())!;
      expect(
        skipPoints.some(
          (point) =>
            point.x > middleBox.x &&
            point.x < middleBox.x + middleBox.width &&
            point.y > middleBox.y &&
            point.y < middleBox.y + middleBox.height,
        ),
      ).toBe(false);
      const midpoints = [];
      for (const id of ["approvedReleaseTag", "releaseTag", "commitSha"]) {
        const point = (await arrowPoints(page, id))[25];
        midpoints.push(point);
        await page.mouse.click(point.x, point.y);
        await page
          .getByLabel("Workflow graph details")
          .getByText(`Data binding · ${id} → ${id}`, { exact: true })
          .waitFor();
      }
      expect(new Set(midpoints.map((point) => Math.round(point.y))).size).toBe(3);
      const prepareBox = (await page.locator('[id="shape:workflow-node-prepare"]').boundingBox())!;
      await page.mouse.click(
        prepareBox.x + prepareBox.width / 2,
        prepareBox.y + prepareBox.height / 2,
      );
      await page
        .getByLabel("Workflow graph details")
        .getByText(/00000000.*prepare-release-config/)
        .waitFor();
      // Dragging still emits a controlled position update and reroutes the skip connection.
      const before = await middle.boundingBox();
      await page.mouse.move(before!.x + before!.width / 2, before!.y + before!.height / 2);
      await page.mouse.down();
      await page.mouse.move(before!.x + before!.width / 2, before!.y + before!.height / 2 + 45, {
        steps: 10,
      });
      await page.mouse.up();
      const after = await middle.boundingBox();
      expect(after!.y).toBeGreaterThan(before!.y + 30);
      expect(errors).toEqual([]);
      const screenshots = process.env.WORKFLOW_GRAPH_SCREENSHOT_DIR;
      if (screenshots) mkdirSync(screenshots, { recursive: true });
      for (const theme of ["dark", "light"]) {
        await page.goto(`http://127.0.0.1:${server.port}/${theme === "light" ? "?light" : ""}`);
        await steps.nth(2).waitFor();
        await page.getByRole("button", { name: "Fit graph", exact: true }).click();
        if (screenshots)
          await page.screenshot({ path: join(screenshots, `workflow-graph-${theme}.png`) });
      }
      await page.setViewportSize({ width: 600, height: 500 });
      await page.getByRole("button", { name: "Fit graph", exact: true }).click();
      await page.waitForFunction(
        () =>
          [...document.querySelectorAll("[data-workflow-step]")].every((element) => {
            const rect = element.getBoundingClientRect();
            return rect.left >= 0 && rect.right <= innerWidth;
          }),
        undefined,
        { timeout: 5000 },
      );
      const narrowBoxes = await steps.evaluateAll((elements) =>
        elements.map((element) => {
          const rect = element.getBoundingClientRect();
          return { left: rect.left, right: rect.right };
        }),
      );
      expect(narrowBoxes.every((box) => box.left >= 0 && box.right <= 600)).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  30_000,
);
