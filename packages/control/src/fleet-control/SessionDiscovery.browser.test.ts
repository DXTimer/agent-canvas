import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import type { ClaudeSessionDiscoverySnapshot, DiscoveredClaudeSession } from "@agent-canvas/shared";
import { buildBrowserFixtureAssets } from "./browser-fixture-build";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test.skipIf(!existsSync(chrome))(
  "discovery UI opens exact managed sessions and only adopts available fresh sessions",
  async () => {
    // This fixture verifies UI contracts only. Provider acceptance lives in the
    // daemon's separate, opt-in tests against actual installed Claude Code.
    const assets = await buildBrowserFixtureAssets(
      `${import.meta.dir}/session-discovery.browser-fixture.tsx`,
    );
    const base: DiscoveredClaudeSession = {
      id: "background-proof",
      hostId: "local",
      providerKind: "claude-code",
      configDir: "/tmp/proof",
      processVerified: true,
      stale: false,
      status: "busy",
      adoption: { available: true },
    };
    const snapshot: ClaudeSessionDiscoverySnapshot = {
      hostId: "local",
      observedAt: new Date().toISOString(),
      sources: [],
      sessions: [
        {
          ...base,
          name: "Background proof",
          cwd: "/tmp/background-proof",
          backgroundId: "abcd1234",
        },
        {
          ...base,
          id: "interactive-proof",
          name: "Interactive proof",
          adoption: {
            available: false,
            reason:
              "Move this session to the background from its original terminal to bring it into Canvas.",
          },
        },
        {
          ...base,
          id: "managed-proof",
          name: "Managed proof",
          managedSessionId: "existing-canvas-session",
        },
        { ...base, id: "stale-proof", name: "Stale proof", stale: true },
      ],
    };
    const adoptions: string[] = [];
    let refreshes = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/fixture.js")
          return new Response(assets.script, { headers: { "content-type": "text/javascript" } });
        if (path === "/fixture.css")
          return new Response(assets.css, { headers: { "content-type": "text/css" } });
        if (path === "/api/session-discovery/refresh") {
          refreshes += 1;
          return Response.json(snapshot);
        }
        if (path === "/api/session-discovery") return Response.json(snapshot);
        if (path.endsWith("/adopt")) {
          adoptions.push(path);
          return Response.json({ session: { id: "adopted-canvas-session" } });
        }
        return new Response(
          '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
      await page.goto(`http://127.0.0.1:${server.port}`);
      await page.getByRole("button", { name: "Discover sessions", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByText("Background proof", { exact: true }).waitFor();
      const row = (name: string) => dialog.getByRole("listitem").filter({ hasText: name });
      expect(await row("Interactive proof").getByRole("button").isDisabled()).toBe(true);
      expect(await row("Stale proof").getByRole("button").isDisabled()).toBe(true);
      expect(await row("Stale proof").innerText()).toContain("Status unavailable");
      await page.screenshot({ path: "/tmp/agent-canvas-discovery-desktop.png" });
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      await page.screenshot({ path: "/tmp/agent-canvas-discovery-mobile.png" });
      await row("Background proof").getByRole("button", { name: "Bring into Canvas" }).click();
      await dialog.waitFor({ state: "hidden" });
      expect(await page.getByTestId("selected-session").innerText()).toBe("adopted-canvas-session");
      expect(adoptions).toEqual(["/api/session-discovery/background-proof/adopt"]);
      await page.getByRole("button", { name: "Discover sessions", exact: true }).click();
      await dialog.getByText("Managed proof", { exact: true }).waitFor();
      await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
      await row("Managed proof").getByRole("button", { name: "Open in Canvas" }).click();
      await dialog.waitFor({ state: "hidden" });
      expect(await page.getByTestId("selected-session").innerText()).toBe(
        "existing-canvas-session",
      );
      expect(adoptions).toHaveLength(1);
      expect(refreshes).toBe(1);
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  30_000,
);
