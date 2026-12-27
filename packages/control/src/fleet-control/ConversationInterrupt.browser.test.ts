import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { buildBrowserFixture } from "./browser-fixture-build";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
let fixtureBundle: Promise<string> | undefined;
for (const recovering of [false, true])
  test.skipIf(!existsSync(chrome))(
    recovering
      ? "composer explicitly stops an unconfirmed recovered session and preserves queued/current drafts"
      : "composer interrupts the exact native turn and restores cancelled queue without losing current draft",
    async () => {
      const bundle = await (fixtureBundle ??= buildBrowserFixture(
        `${import.meta.dir}/conversation-operations.browser-fixture.tsx`,
      ));
      expect(bundle.length).toBeGreaterThan(0);
      let cancelled = false;
      const requests: { path: string; body: unknown }[] = [];
      const submission = () => ({
        id: "queued",
        sessionId: "fixture",
        input: {
          text: "Queued prompt @src/app.ts",
          contexts: [{ id: "file:app", kind: "file", label: "@src/app.ts", path: "src/app.ts" }],
        },
        state: cancelled ? "cancelled" : "queued",
        createdAt: "now",
        updatedAt: "now",
      });
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const path = new URL(request.url).pathname;
          if (path === "/fixture.js")
            return new Response(bundle, {
              headers: { "content-type": "text/javascript" },
            });
          if (path.endsWith("/conversation"))
            return Response.json({
              protocolVersion: 1,
              activeTurnId: cancelled ? undefined : "active-turn",
              recovery:
                recovering && !cancelled
                  ? {
                      turnId: "active-turn",
                      state: "unknown",
                      message: "Queued messages remain paused. Stop the session before resuming.",
                    }
                  : undefined,
              catalog: {
                models: [],
                commands: [],
                skills: [],
                configOptions: [],
                capabilities: { structuredInput: true },
              },
              submissions: [submission()],
            });
          if (request.method === "POST" && path.endsWith("/interrupt")) {
            requests.push({ path, body: await request.json() });
            cancelled = true;
            return Response.json({ ok: true, cancelledSubmissions: [submission()] });
          }
          if (request.method === "POST" && path === "/session-stop-capture") {
            requests.push({ path, body: null });
            cancelled = true;
            return Response.json({ ok: true });
          }
          if (request.method === "DELETE") return Response.json({ submission: submission() });
          return new Response(
            '<html><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
            { headers: { "content-type": "text/html" } },
          );
        },
      });
      const browser = await chromium.launch({ headless: true, executablePath: chrome });
      try {
        const page = await browser.newPage();
        await page.goto(`http://127.0.0.1:${server.port}/${recovering ? "recovery" : "interrupt"}`);
        const input = page.getByRole("textbox", { name: "Session follow-up", exact: true });
        await input.fill("Current draft");
        if (recovering) {
          await page.getByText("Native turn status is unconfirmed", { exact: true }).waitFor();
          expect(
            await page.getByRole("button", { name: "Queue message", exact: true }).isDisabled(),
          ).toBe(true);
        }
        await page.getByRole("button", { name: "Stop", exact: true }).click();
        await page.getByRole("button", { name: "Return to draft", exact: true }).waitFor();
        expect(requests).toEqual(
          recovering
            ? [{ path: "/session-stop-capture", body: null }]
            : [
                {
                  path: "/api/sessions/fixture/conversation/interrupt",
                  body: { expectedTurnId: "active-turn" },
                },
              ],
        );
        expect(await input.textContent()).toBe("Current draft");
        expect(
          await page.getByText("Native turn status is unconfirmed", { exact: true }).count(),
        ).toBe(0);
        await page.getByRole("button", { name: "Return to draft", exact: true }).click();
        await page.waitForFunction(
          () =>
            document.querySelector('[role="textbox"]')?.textContent === "Queued prompt @src/app.ts",
        );
        expect(await input.locator("mark[data-composer-context]").count()).toBe(1);
        await input.press("End");
        await input.pressSequentially(" and keep this context");
        expect(await input.locator("mark[data-composer-context]").count()).toBe(1);
        await page.getByRole("button", { name: "Drafts (1)", exact: true }).click();
        await page
          .getByRole("button", { name: "Restore stash: Current draft", exact: true })
          .click();
        expect(await input.textContent()).toBe("Current draft");
      } finally {
        await browser.close();
        server.stop(true);
      }
    },
  );
