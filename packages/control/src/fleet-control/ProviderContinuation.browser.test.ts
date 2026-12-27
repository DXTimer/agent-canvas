import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "profile continuation gates incompatible targets, fences identity and preserves draft on failure",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/conversation-operations.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    expect(bundle.success).toBe(true);
    const requests: unknown[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/fixture.js")
          return new Response(bundle.outputs[0], {
            headers: { "content-type": "text/javascript" },
          });
        if (url.pathname.endsWith("/provider-continuation")) {
          if (request.method === "POST") {
            requests.push(await request.json());
            return Response.json(
              { error: "Provider binding changed. Refresh and try again." },
              { status: 409 },
            );
          }
          return Response.json({
            protocolVersion: 1,
            available: true,
            activeProviderInstanceId: "current",
            targets: [
              {
                id: "current",
                label: "Current profile",
                kind: "codex",
                transport: "codex-app-server",
                active: true,
                compatible: true,
              },
              {
                id: "target",
                label: "Second profile",
                kind: "codex",
                transport: "codex-app-server",
                active: false,
                compatible: true,
              },
              {
                id: "foreign",
                label: "Different history",
                kind: "codex",
                transport: "codex-app-server",
                active: false,
                compatible: false,
                reason: "Uses another native history location",
              },
            ],
          });
        }
        return new Response(
          '<!doctype html><html><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${server.port}/continuation`);
      const input = page.getByRole("textbox", { name: "Session follow-up", exact: true });
      await input.fill("Preserve this draft");
      const submit = page.getByRole("button", { name: "Continue with profile", exact: true });
      await page.getByRole("combobox", { name: "Provider profile", exact: true }).waitFor();
      expect(await submit.isEnabled()).toBe(false);
      expect(requests).toHaveLength(0);
      await page.getByRole("combobox", { name: "Provider profile", exact: true }).click();
      expect(
        await page.getByRole("option", { name: /Different history/ }).getAttribute("aria-disabled"),
      ).toBe("true");
      await page.getByRole("option", { name: "Second profile", exact: true }).click();
      await submit.click();
      await page.getByRole("alert").waitFor();
      expect(requests).toEqual([
        {
          providerInstanceId: "target",
          expectedProviderInstanceId: "current",
          expectedAdapterSessionId: "native-thread",
        },
      ]);
      expect(await input.textContent()).toBe("Preserve this draft");
    } finally {
      await browser.close();
      server.stop(true);
    }
  },
);
