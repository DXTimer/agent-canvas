import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";

const chrome = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
const browserEndpoint = process.env.PLAYWRIGHT_BROWSER_WS_ENDPOINT;
if (!chrome && !browserEndpoint)
  throw new Error("Set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH to a Chromium binary.");

const directory = mkdtempSync(join(tmpdir(), "status-center-browser-"));
const scriptPath = join(directory, "fixture.js");
execFileSync(
  "bun",
  [
    "--eval",
    `
      const result = await Bun.build({
        entrypoints: [process.env.STATUS_FIXTURE_ENTRY], target: "browser", minify: true,
        define: { "process.env.NODE_ENV": JSON.stringify("production"), "import.meta.env": JSON.stringify({DEV:false,PROD:true,MODE:"test"}) },
      });
      if (!result.success) throw new Error(result.logs.join("\\n"));
      await Bun.write(process.env.STATUS_FIXTURE_OUTPUT, result.outputs.find(output => output.path.endsWith(".js")));
      const css = await Promise.all(result.outputs.filter(output => output.path.endsWith(".css")).map(output => output.text()));
      await Bun.write(process.env.STATUS_FIXTURE_OUTPUT + ".css", css.join("\\n"));
    `,
  ],
  {
    env: {
      ...process.env,
      STATUS_FIXTURE_ENTRY: resolve(
        "packages/control/src/status/status-center.browser-fixture.tsx",
      ),
      STATUS_FIXTURE_OUTPUT: scriptPath,
    },
  },
);
const assets = {
  script: readFileSync(scriptPath, "utf8"),
  css: readFileSync(scriptPath + ".css", "utf8"),
};
let disconnected = false;
const respond = (path) => {
  if (path === "/health") return new Response("health", { status: disconnected ? 503 : 200 });
  if (path === "/fixture.js")
    return new Response(assets.script, { headers: { "Content-Type": "text/javascript" } });
  if (path === "/fixture.css")
    return new Response(assets.css, { headers: { "Content-Type": "text/css" } });
  return new Response(
    '<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"><style>html,body,#root{height:100%;margin:0}</style></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
    { headers: { "Content-Type": "text/html" } },
  );
};
const server = createServer(async (request, response) => {
  const result = respond(new URL(request.url, "http://localhost").pathname);
  response.writeHead(result.status, Object.fromEntries(result.headers));
  response.end(await result.text());
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const browser = browserEndpoint
  ? await chromium.connect(browserEndpoint)
  : await chromium.launch({ headless: true, executablePath: chrome });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${port}`);
  const content = page.locator("[data-workspace-content]");
  const status = page.locator("[data-status-center-control]");
  await content.waitFor();
  const before = await content.boundingBox();
  const navBefore = await status.boundingBox();
  await page.getByRole("button", { name: "Toggle partial result", exact: true }).click();
  await page.getByRole("button", { name: "Toggle duplicate", exact: true }).click();
  await page.waitForFunction(() =>
    document
      .querySelector("[data-status-center-control]")
      ?.getAttribute("aria-label")
      ?.includes("2 active"),
  );
  assert.deepEqual(await content.boundingBox(), before);
  assert.deepEqual(await status.boundingBox(), navBefore);
  assert.equal(await page.locator(".astryx-banner").count(), 0);
  await page.getByRole("button", { name: "Update action", exact: true }).click();
  await status.click();
  const dialog = page.getByRole("dialog", { name: "Workspace status" });
  await dialog.waitFor();
  if (process.env.STATUS_CENTER_SCREENSHOT_PATH)
    await page.screenshot({
      path: process.env.STATUS_CENTER_SCREENSHOT_PATH,
      animations: "disabled",
    });
  assert.equal(await dialog.getByText("Retryable issue", { exact: true }).count(), 1);
  await dialog.getByRole("button", { name: "Retry issue", exact: true }).click();
  assert.equal(await page.locator("[data-receipt]").textContent(), "2");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(
    await status.evaluate((element) => element === document.activeElement),
    true,
    "Focus returns to Status",
  );

  await page.getByRole("button", { name: "Toggle partial result", exact: true }).click();
  await status.click();
  await dialog.getByText("Recent", { exact: true }).waitFor();
  assert.equal(
    await dialog.getByText("One host is temporarily unreachable.", { exact: true }).count(),
    1,
  );
  assert.equal(await dialog.getByRole("button", { name: "Retry issue", exact: true }).count(), 0);
  await dialog.getByRole("button", { name: "Clear recent", exact: true }).click();
  await dialog.getByText("No notices.", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  assert.deepEqual(await content.boundingBox(), before);

  await page.getByRole("button", { name: "Toggle completion", exact: true }).click();
  assert.deepEqual(await content.boundingBox(), before);
  await status.click();
  await dialog.getByText("Session action completed", { exact: true }).waitFor();
  await dialog
    .getByRole("button", { name: "Dismiss Session action completed", exact: true })
    .click();
  await dialog.getByText("No notices.", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Toggle completion", exact: true }).click();
  await status.click();
  await dialog.getByText("Session action completed", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Toggle completion", exact: true }).click();
  await status.click();
  await dialog.getByText("Recent", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Clear recent", exact: true }).click();
  await page.keyboard.press("Escape");
  assert.deepEqual(await content.boundingBox(), before);

  // The shared composer retains a failed draft while publishing the asynchronous error.
  const input = page.getByRole("textbox", { name: "Status test message" });
  await input.fill("Keep this draft");
  const draftGeometry = await content.boundingBox();
  await input.press("Enter");
  await page.waitForFunction(() =>
    document
      .querySelector("[data-status-center-control]")
      ?.getAttribute("aria-label")
      ?.includes("1 active"),
  );
  assert.deepEqual(await content.boundingBox(), draftGeometry);
  assert.equal(await input.textContent(), "Keep this draft");
  await status.click();
  await dialog.getByText("Network interrupted. Your draft is kept.", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Dismiss Composer action failed", exact: true }).click();
  await page.keyboard.press("Escape");

  // Drive the real connection monitor through its HTTP boundary.
  disconnected = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() =>
    document
      .querySelector("[data-status-center-control]")
      ?.getAttribute("aria-label")
      ?.includes("1 active"),
  );
  assert.deepEqual(await content.boundingBox(), draftGeometry);
  disconnected = false;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() =>
    document
      .querySelector("[data-status-center-control]")
      ?.getAttribute("aria-label")
      ?.includes("0 active"),
  );
  assert.deepEqual(await content.boundingBox(), draftGeometry);
  await status.click();
  await dialog.getByText("Workspace status", { exact: true }).first().waitFor();
  assert.equal(
    await dialog.getByText("The local workspace is disconnected.", { exact: false }).count(),
    1,
  );
  await page.keyboard.press("Escape");

  await page.setViewportSize({ width: 390, height: 844 });
  await status.waitFor();
  assert.equal(await status.isVisible(), true);
  if (process.env.STATUS_CENTER_SCREENSHOT_PATH)
    await page.screenshot({
      path: process.env.STATUS_CENTER_SCREENSHOT_PATH.replace(".png", "-mobile.png"),
      animations: "disabled",
    });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
    "Mobile has no horizontal overflow",
  );
  await status.click();
  await dialog.waitFor();
  const bounds = await dialog.boundingBox();
  assert.ok(bounds.x >= 0);
  assert.ok(bounds.x + bounds.width <= 390);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  rmSync(directory, { recursive: true, force: true });
}
console.log(
  "Status center: layout, history, deduplication, actions, draft retention, connection monitoring, and mobile checks passed.",
);
