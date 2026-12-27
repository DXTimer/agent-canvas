import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, webkit } from "playwright-core";

const chrome = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?? chromium.executablePath();
const useWebKit = process.env.AGENT_CANVAS_RECOVERY_BROWSER === "webkit";

test.skipIf(!existsSync(useWebKit ? webkit.executablePath() : chrome))(
  "real React rendering and effect failures show recovery and can retry",
  async () => {
    const build = await Bun.build({
      entrypoints: [
        new URL("./WorkspaceErrorBoundary.browser-fixture.tsx", import.meta.url).pathname,
      ],
      target: "browser",
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const startup = await Bun.build({
      entrypoints: [new URL("../../desktop/bootstrap/main.tsx", import.meta.url).pathname],
      target: "browser",
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    if (!startup.success) throw new Error(startup.logs.join("\n"));
    const startupScript = await startup.outputs
      .find((output) => output.path.endsWith(".js"))!
      .text();
    const startupCss = (
      await Promise.all(
        startup.outputs
          .filter((output) => output.path.endsWith(".css"))
          .map((output) => output.text()),
      )
    ).join("\n");
    const script = await build.outputs.find((output) => output.path.endsWith(".js"))!.text();
    const css = (
      await Promise.all(
        build.outputs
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
          return new Response(script, { headers: { "Content-Type": "text/javascript" } });
        if (path === "/fixture.css")
          return new Response(css, { headers: { "Content-Type": "text/css" } });
        if (path === "/startup.js")
          return new Response(startupScript, { headers: { "Content-Type": "text/javascript" } });
        if (path === "/startup.css")
          return new Response(startupCss, { headers: { "Content-Type": "text/css" } });
        const asset = startup.outputs.find((output) =>
          path.endsWith(output.path.replace(/^\.\//, "")),
        );
        if (asset) return new Response(asset);
        const entry = path === "/startup" ? "startup" : "fixture";
        return new Response(
          `<!doctype html><html><head><link rel="stylesheet" href="/${entry}.css"></head><body><main id="root"></main><script type="module" src="/${entry}.js"></script></body></html>`,
          { headers: { "Content-Type": "text/html" } },
        );
      },
    });
    try {
      // Playwright's browser subprocess lifecycle requires Node on this Bun
      // version. Keep the test server/build in Bun and drive actual browsers in Node.
      const child = Bun.spawn(
        [
          "node",
          "--input-type=module",
          "-e",
          `
        import assert from "node:assert/strict";
        import { chromium, webkit } from "playwright-core";
        const browser = process.env.AGENT_CANVAS_RECOVERY_BROWSER === "webkit"
          ? await webkit.launch({ headless: true })
          : await chromium.launch({ headless: true, executablePath: process.env.RECOVERY_TEST_CHROME });
        try {
          const page = await browser.newPage();
          const uncaught = [];
          page.on("pageerror", (error) => uncaught.push(error.message));
          await page.goto(process.env.RECOVERY_TEST_URL);
          for (const kind of ["render", "effect"]) {
            await page.getByRole("button", { name: "Fail " + kind }).click();
            await page.getByRole("heading", { name: "Workspace display interrupted" }).waitFor();
            const diagnostic = await page.evaluate(() => JSON.parse(localStorage.getItem("agent-canvas:display-error:v1")));
            assert.match(diagnostic.error, new RegExp("Fixture " + (kind === "effect" ? "layout effect" : "render") + " failed"));
            assert.match(diagnostic.componentStack, /Workspace/);
            await page.getByRole("button", { name: "Retry workspace" }).click();
            await page.getByText("Workspace is running").waitFor();
          }
          // A quota/security failure must not turn reporting into another crash.
          await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error("storage unavailable"); }; });
          await page.getByRole("button", { name: "Fail render" }).click();
          await page.getByRole("heading", { name: "Workspace display interrupted" }).waitFor();
          await page.getByRole("button", { name: "Retry workspace" }).click();
          await page.getByText("Workspace is running").waitFor();
          // Exercise the real startup UI with an IPC test double: a ready daemon
          // must not automatically reopen a repeatedly crashing renderer.
          await page.addInitScript(() => {
            window.recoveryCommands = [];
            window.__TAURI__ = {
              core: { invoke: async (command) => {
                window.recoveryCommands.push(command);
                if (command === "desktop_status") return {
                  development: true, phase: "ready", message: "Ready", canInitialize: false,
                  controlUrl: "http://localhost", appVersion: "test", runtimeVersion: "test", updatesAvailable: false,
                };
              } },
              event: { listen: async () => () => {} },
            };
          });
          await page.goto(process.env.RECOVERY_TEST_URL + "startup?displayRecovery=1");
          await page.getByText(/The workspace display stopped repeatedly/).waitFor();
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await page.waitForTimeout(2_100);
          assert.equal(await page.evaluate(() => window.recoveryCommands.filter((command) => command === "desktop_open_control").length), 0);
          await page.getByRole("button", { name: "Retry connection" }).click();
          await page.waitForFunction(() => window.recoveryCommands.includes("desktop_open_control"));
          assert.deepEqual(uncaught, []);
        } finally { await browser.close(); }
      `,
        ],
        {
          env: { ...process.env, RECOVERY_TEST_URL: server.url.href, RECOVERY_TEST_CHROME: chrome },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      if (code !== 0) throw new Error(stderr);
      expect(code).toBe(0);
    } finally {
      server.stop(true);
    }
  },
  30_000,
);
