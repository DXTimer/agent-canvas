import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "rewind preserves draft, feedback opts out of logs, answer upload retries, launch carries attachments",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/conversation-operations.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    expect(bundle.success).toBe(true);
    const requests: { path: string; body: unknown }[] = [];
    let uploads = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/fixture.js")
          return new Response(bundle.outputs[0], {
            headers: { "Content-Type": "text/javascript" },
          });
        if (url.pathname.endsWith("conversation-catalog"))
          return Response.json({
            models: [],
            commands: [],
            skills: [],
            configOptions: [],
            capabilities: { attachments: true, structuredInput: true },
          });
        if (url.pathname.includes("/drafts/") && url.pathname.endsWith("/paths"))
          return Response.json({
            contexts: [
              { id: "launch-file", kind: "file", label: "@src/app.ts", path: "src/app.ts" },
            ],
          });
        if (url.pathname.includes("/drafts/") && url.pathname.endsWith("/pull-requests"))
          return Response.json({
            contexts: [
              {
                id: "launch-pr",
                kind: "pull_request",
                label: "#42",
                url: "https://github.com/example/repo/pull/42",
              },
            ],
          });
        if (url.pathname.endsWith("/attachments")) {
          uploads++;
          if (uploads === 1) return Response.json({ error: "Retry upload" }, { status: 503 });
          return Response.json({
            attachment: {
              id: `attachment-${uploads}`,
              type: "resource",
              name: url.searchParams.get("name"),
              mimeType: "text/plain",
            },
          });
        }
        if (url.pathname.endsWith("/copy")) {
          const body = await request.json();
          expect(body.sourceScope).toMatch(/^draft:/);
          return Response.json({
            attachment: {
              id: "copied-attachment",
              type: "resource",
              name: "initial.txt",
              mimeType: "text/plain",
              url: `/api/conversation/drafts/${url.pathname.split("/")[4]}/attachments/copied-attachment`,
            },
          });
        }
        if (request.method === "POST") {
          requests.push({ path: url.pathname, body: await request.json() });
          return Response.json({ ok: true });
        }
        return new Response(
          '<!doctype html><html><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "Content-Type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.port}`);
      const input = page.getByRole("textbox", { name: "Session follow-up", exact: true });
      await input.fill("Keep current draft");
      await page.getByRole("button", { name: "Edit prompt", exact: true }).click();
      expect(requests).toHaveLength(0);
      await page.getByRole("button", { name: "Rewind and edit", exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector('[role="textbox"]')?.textContent === "Earlier prompt",
      );
      expect(requests[0]).toMatchObject({
        path: "/api/sessions/fixture/conversation/rewind",
        body: { turns: 2, expectedTurnId: "latest-turn" },
      });
      await page.getByRole("button", { name: "Drafts (1)", exact: true }).click();
      await page
        .getByRole("button", { name: "Restore stash: Keep current draft", exact: true })
        .click();
      expect(await input.textContent()).toBe("Keep current draft");
      await page.getByRole("textbox", { name: "Details", exact: true }).fill("Rendering issue");
      await page.getByRole("button", { name: "Send feedback", exact: true }).click();
      await page.waitForTimeout(50);
      expect(requests[1]).toMatchObject({
        body: { classification: "bug", reason: "Rendering issue", includeLogs: false },
      });
      await page.getByLabel("Attach files for question", { exact: true }).setInputFiles({
        name: "answer.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("answer"),
      });
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector("output")?.textContent === "attachment-2",
      );
      await page.goto(`http://127.0.0.1:${server.port}/launch`);
      await page.getByRole("button", { name: "Attach", exact: true }).click();
      await page.getByRole("menuitem", { name: /^Files/ }).waitFor();
      await page.keyboard.press("Escape");
      await page.locator('input[type="file"][aria-label="Attach files"]').setInputFiles({
        name: "initial.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("initial"),
      });
      await page.getByRole("button", { name: "Remove initial.txt", exact: true }).waitFor();
      await page.getByRole("button", { name: "Start", exact: true }).click();
      await page.waitForTimeout(100);
      expect(requests.at(-1)).toMatchObject({
        path: "/launch-capture",
        body: { input: { text: "", attachments: [{ id: "copied-attachment" }] } },
      });
      expect((requests.at(-1)?.body as { draftId: string }).draftId).toMatch(/^[0-9a-f-]{36}$/);
      await input.fill("Review @src");
      await page.getByRole("button", { name: "@src/app.ts", exact: true }).click();
      await input.press("End");
      await input.pressSequentially(" #42");
      await page.getByRole("button", { name: "#42", exact: true }).click();
      await page.getByRole("button", { name: "Start", exact: true }).click();
      await page.waitForTimeout(100);
      expect(requests.at(-1)).toMatchObject({
        path: "/launch-capture",
        body: { input: { contexts: [{ id: "launch-file" }, { id: "launch-pr" }] } },
      });
      await page.goto(`http://127.0.0.1:${server.port}`);
      expect(await page.getByRole("button", { name: "Approve", exact: true }).count()).toBe(0);
      await page.getByRole("button", { name: "Allow this session", exact: true }).click();
      await page.waitForTimeout(50);
      expect(requests.at(-1)).toMatchObject({
        path: "/approval-capture",
        body: {
          requestId: "request",
          decision: "allow",
          approvalId: "approval",
          bindingId: "binding",
          choiceId: "session-choice",
        },
      });
      await page.goto(`http://127.0.0.1:${server.port}/rpc`);
      await page.getByRole("heading", { name: "Plan", exact: true }).waitFor();
      expect(
        await page.getByRole("button", { name: "Dismiss question", exact: true }).count(),
      ).toBe(0);
      await page.goto(`http://127.0.0.1:${server.port}/async`);
      await page.getByRole("button", { name: "Dismiss question", exact: true }).click();
      await page.getByRole("heading", { name: "Plan", exact: true }).waitFor({ state: "hidden" });
      expect(requests.at(-1)).toMatchObject({
        path: "/api/sessions/fixture/conversation/questions/dismiss",
        body: { requestId: "question" },
      });
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  30000,
);
