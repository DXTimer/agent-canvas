import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { buildBrowserFixture } from "./browser-fixture-build";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
declare global {
  interface Window {
    setConversationTestVisibility(visible: boolean): void;
    isTestWorkspaceVisible(): boolean;
  }
}
test.skipIf(!existsSync(chrome))(
  "unresolved remote identity issues no conversation request and preserves hydrated history and draft",
  async () => {
    const bundle = await buildBrowserFixture(
      `${import.meta.dir}/conversation-identity.browser-fixture.tsx`,
    );
    expect(bundle.length).toBeGreaterThan(0);
    const requests: string[] = [];
    let holdHistory = false;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/fixture.js")
          return new Response(bundle, {
            headers: { "content-type": "text/javascript" },
          });
        if (path.startsWith("/api/")) {
          requests.push(path);
          if (path.endsWith("/history")) {
            if (holdHistory) await gate;
            return Response.json({
              protocolVersion: 1,
              events: [
                {
                  sequence: 1,
                  firstSequence: 1,
                  event: {
                    type: "message_chunk",
                    sessionId: "remote-fixture",
                    providerKind: "codex-cli",
                    providerInstanceId: "codex",
                    timestamp: "2026-09-21T00:00:00Z",
                    role: "assistant",
                    text: "Saved native history",
                    itemId: "native-item",
                    threadId: "thread",
                    turnId: "turn",
                  },
                },
              ],
              lastSequence: 1,
              hasMore: false,
            });
          }
          return Response.json({
            protocolVersion: 1,
            operations: [],
            submissions: [],
            catalog: {
              models: [],
              commands: [],
              skills: [],
              configOptions: [],
              capabilities: { structuredInput: true },
            },
          });
        }
        return new Response(
          '<html><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      const page = await browser.newPage();
      await page.addInitScript(() => {
        let notify:
          | ((event: { payload: { visible: boolean; focused: boolean } }) => void)
          | undefined;
        Object.assign(window, {
          __TAURI__: {
            core: {
              invoke: async (command: string) =>
                command === "desktop_activity" ? { visible: true, focused: true } : undefined,
            },
            event: {
              listen: async (_name: string, handler: typeof notify) => {
                notify = handler;
                return () => {
                  notify = undefined;
                };
              },
            },
          },
        });
        window.setConversationTestVisibility = (visible) =>
          notify?.({ payload: { visible, focused: visible } });
      });
      await page.goto(`http://127.0.0.1:${server.port}`);
      await page.locator("output").waitFor({ state: "attached" });
      await page.waitForTimeout(100);
      expect(requests).toEqual([]);
      expect(await page.getByRole("textbox").count()).toBe(0);
      const select = (id: string) =>
        page.evaluate(
          (value) =>
            window.dispatchEvent(new CustomEvent("select-test-session", { detail: value })),
          id,
        );
      await select("remote-fixture");
      await page.getByText("Saved native history", { exact: true }).waitFor();
      // The inline empty live buffer must not turn the projection's setState
      // into a self-sustaining 20Hz render loop while the provider is idle.
      await page.waitForTimeout(120);
      const idleRenders = await page.locator("output").getAttribute("data-renders");
      await page.waitForTimeout(300);
      expect(await page.locator("output").getAttribute("data-renders")).toBe(idleRenders);
      const input = page.getByRole("textbox", { name: "Session follow-up", exact: true });
      await input.fill("Keep saved remote draft");
      await page.waitForFunction(() =>
        Object.values(localStorage).some((value) => value.includes("Keep saved remote draft")),
      );
      await page.evaluate(() => window.setConversationTestVisibility(false));
      await page.waitForFunction(() => !window.isTestWorkspaceVisible());
      const sleepingRequests = requests.length;
      await page.waitForTimeout(200);
      expect(requests.length).toBe(sleepingRequests);
      await page.evaluate(() => window.setConversationTestVisibility(true));
      await input.waitFor({ state: "visible" });
      expect(await input.textContent()).toBe("Keep saved remote draft");
      const before = requests.length;
      await select("   ");
      await page.waitForTimeout(100);
      expect(requests.length).toBe(before);
      expect(await page.getByRole("textbox").count()).toBe(0);
      holdHistory = true;
      await select("remote-fixture");
      await page.getByText("Saved native history", { exact: true }).waitFor();
      expect(await input.textContent()).toBe("Keep saved remote draft");
      expect(
        requests.some((path) => path === "/api/sessions/remote-fixture/conversation/history"),
      ).toBe(true);
      expect(requests.every((path) => path.startsWith("/api/sessions/remote-fixture/"))).toBe(true);
      release();
    } finally {
      release();
      await browser.close();
      server.stop(true);
    }
  },
  30000,
);
