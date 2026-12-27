import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { webkit } from "playwright-core";

const useWebKit = process.env.AGENT_CANVAS_REFRESH_BROWSER === "webkit";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test.skipIf(!existsSync(useWebKit ? webkit.executablePath() : chrome))(
  "workspace remounts restore the live route despite stale startup props",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/workspace-refresh.browser-fixture.tsx`],
      target: "browser",
      define: {
        "process.env.NODE_ENV": JSON.stringify("production"),
        "import.meta.env": JSON.stringify({ DEV: false }),
      },
    });
    if (!bundle.success) throw new Error(bundle.logs.join("\n"));
    const script = bundle.outputs.find((output) => output.path.endsWith(".js"))!;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname === "/fixture.js")
          return new Response(script, { headers: { "content-type": "text/javascript" } });
        return new Response(
          '<!doctype html><html><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    try {
      // Use Node for Playwright's browser subprocess lifecycle.
      const child = Bun.spawn(
        [
          "node",
          "--input-type=module",
          "-e",
          `
          import assert from "node:assert/strict";
          import { chromium, webkit } from "playwright-core";
          const browser = process.env.AGENT_CANVAS_REFRESH_BROWSER === "webkit"
            ? await webkit.launch({ headless: true })
            : await chromium.launch({ headless: true, executablePath: process.env.REFRESH_TEST_CHROME });
          try {
            for (const browserMode of [false, true]) {
              const page = await browser.newPage();
              const errors = [];
              page.on("pageerror", (error) => errors.push(error.message));
              const suffix = browserMode ? "&browserMode=1" : "";
              await page.goto(process.env.REFRESH_TEST_URL + "?view=sessions&sessionId=first" + suffix);
              await page.waitForFunction(() => window.workspaceProbe()?.workspaceMounted);
              const initial = await page.evaluate(() => window.workspaceProbe().props.startSessionId);
              for (const id of ["second", "first", "second"]) {
                await page.evaluate((id) => window.workspaceProbe().selectSession(id), id);
                await page.waitForFunction((id) => new URL(location.href).searchParams.get("sessionId") === id, id);
                await page.evaluate(() => {
                  window.previousProbe = window.workspaceProbe();
                  window.workspaceRefresh();
                });
                await page.waitForFunction(() => window.workspaceProbe() && window.workspaceProbe() !== window.previousProbe);
                const restored = await page.evaluate(() => ({
                  selectedId: window.workspaceProbe().state.selectedId,
                  urlSessionId: new URL(location.href).searchParams.get("sessionId"),
                  requestedId: window.workspaceInitialSessionIds.at(-1),
                  startupId: window.workspaceProbe().props.startSessionId,
                }));
                assert.equal(restored.selectedId, id, "remount restored stale session props");
                assert.equal(restored.urlSessionId, id);
                assert.equal(restored.requestedId, id);
                assert.equal(restored.startupId, initial, "fixture must retain the original startup props");
              }
              // Another window's saved route cannot override this window's URL.
              await page.evaluate(() => localStorage.setItem("agent-canvas.workspaceRoute.v1", JSON.stringify({ view: "sessions", sessionId: "first" })));
              await page.reload();
              await page.waitForFunction(() => window.workspaceProbe()?.workspaceMounted);
              assert.equal(await page.evaluate(() => window.workspaceProbe().state.selectedId), "second");
              if (!browserMode) {
                await page.evaluate(() => {
                  window.workspaceProbe().setState({ view: "projects", selectedProject: "current-project" });
                });
                await page.waitForFunction(() => new URL(location.href).searchParams.get("projectId") === "current-project");
                await page.evaluate(() => {
                  window.previousProbe = window.workspaceProbe();
                  window.workspaceRefresh();
                });
                await page.waitForFunction(() => window.workspaceProbe() && window.workspaceProbe() !== window.previousProbe);
                const state = await page.evaluate(() => window.workspaceProbe().state);
                assert.equal(state.view, "projects");
                assert.equal(state.selectedProject, "current-project");
                assert.equal(state.selectedId, "second");
              }
              assert.deepEqual(errors, []);
              await page.close();
            }
          } finally {
            await browser.close();
          }
          `,
        ],
        {
          env: {
            ...process.env,
            REFRESH_TEST_URL: server.url.href,
            REFRESH_TEST_CHROME: chrome,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (code !== 0) throw new Error(`Browser driver exited ${code}.\n${stdout}\n${stderr}`);
      expect(code).toBe(0);
    } finally {
      server.stop(true);
    }
  },
  45_000,
);
