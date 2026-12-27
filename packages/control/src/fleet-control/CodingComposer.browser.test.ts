import { expect, test } from "bun:test";
import type { StructuredTurnInput } from "@agent-canvas/shared";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test.skipIf(!existsSync(chrome))(
  "rich editor restores drafts, resolves typed context, retries uploads and queues structured input",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/coding-composer.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    expect(bundle.success).toBe(true);
    const submissions: { id: string; delivery: string; input: StructuredTurnInput }[] = [];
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
        if (url.pathname.endsWith("/paths"))
          return Response.json({
            contexts: [
              { id: "file:src/app.ts", kind: "file", label: "@src/app.ts", path: "src/app.ts" },
            ],
          });
        if (url.pathname.endsWith("/attachments")) {
          uploads += 1;
          if (uploads === 1) return Response.json({ error: "Upload interrupted" }, { status: 503 });
          expect(await request.text()).toBe("fixture attachment");
          return Response.json({
            attachment: {
              id: "attachment",
              type: "resource",
              name: url.searchParams.get("name"),
              mimeType: "text/plain",
            },
          });
        }
        if (url.pathname.endsWith("/turns")) {
          const input = await request.json();
          submissions.push(input);
          return Response.json({ submission: { ...input, state: "queued" } });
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
      await input.fill("Remember this draft");
      await page.reload();
      await input.waitFor();
      expect(await input.textContent()).toBe("Remember this draft");
      await page.getByRole("button", { name: /^Drafts/ }).click();
      await page.getByRole("button", { name: "Stash this draft", exact: true }).click();
      expect(await input.textContent()).toBe("");
      await input.fill("Keep the current draft too");
      await page.getByRole("button", { name: "Drafts (1)", exact: true }).click();
      await page
        .getByRole("button", { name: "Restore stash: Remember this draft", exact: true })
        .click();
      expect(await input.textContent()).toBe("Remember this draft");
      await page.getByRole("button", { name: "Drafts (1)", exact: true }).click();
      expect(
        await page
          .getByRole("button", { name: "Restore stash: Keep the current draft too", exact: true })
          .isVisible(),
      ).toBe(true);
      await page.getByRole("button", { name: "Drafts (1)", exact: true }).click();
      await input.fill("Use @src");
      await page.getByRole("button", { name: "@src/app.ts", exact: true }).click();
      expect(await input.locator("mark[data-composer-context]").count()).toBe(1);
      await input.press("End");
      await input.pressSequentially("$test");
      await page.getByRole("button", { name: "$testing", exact: true }).click();
      expect(await input.locator("mark[data-composer-context]").count()).toBe(2);
      await page.getByRole("button", { name: "Attach", exact: true }).click();
      await page.getByRole("menuitem", { name: /^Context/ }).click();
      await page.getByRole("textbox", { name: /^Terminal label/ }).fill("Build output");
      await page
        .getByRole("textbox", { name: "Terminal excerpt", exact: true })
        .fill("error TS1234: example\nsecond line");
      await page.getByRole("button", { name: "Add context", exact: true }).click();
      await page.getByRole("button", { name: "Attach", exact: true }).click();
      await page.getByRole("menuitem", { name: /^Context/ }).click();
      await page.getByRole("combobox", { name: "Context type", exact: true }).click();
      await page.getByRole("option", { name: "Preview annotation", exact: true }).click();
      await page
        .getByRole("textbox", { name: "Preview URL", exact: true })
        .fill("javascript:alert(1)");
      await page
        .getByRole("textbox", { name: "Preview note", exact: true })
        .fill("Align this button with its label.");
      expect(await page.getByRole("button", { name: "Add context", exact: true }).isEnabled()).toBe(
        false,
      );
      await page
        .getByRole("textbox", { name: "Preview URL", exact: true })
        .fill("http://localhost:5418/preview");
      await page.getByRole("textbox", { name: /^Element or selector/ }).fill("button.primary");
      expect(
        await page.getByRole("button", { name: "Attach screenshot", exact: true }).isVisible(),
      ).toBe(true);
      await page.getByRole("button", { name: "Add context", exact: true }).click();
      await page.reload();
      await input.waitFor();
      expect(await input.locator("mark[data-composer-context]").count()).toBe(4);
      await page.locator('input[type="file"][aria-label="Attach files"]').setInputFiles({
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("fixture attachment"),
      });
      await page.getByRole("button", { name: "Retry upload", exact: true }).click();
      await page.getByRole("button", { name: "Remove notes.txt", exact: true }).waitFor();
      await page.getByRole("button", { name: "Queue message", exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector('[role="textbox"]')?.textContent === "",
      );
      expect(submissions).toHaveLength(1);
      expect(submissions[0]).toMatchObject({
        delivery: "queue",
        input: {
          attachments: [{ id: "attachment" }],
          contexts: [
            { id: "file:src/app.ts" },
            { id: "skill:/skills/testing" },
            { kind: "terminal", label: "Build output", text: "error TS1234: example\nsecond line" },
            {
              kind: "preview",
              url: "http://localhost:5418/preview",
              text: "Element: button.primary\n\nAlign this button with its label.",
            },
          ],
          skills: [{ name: "testing", path: "/skills/testing" }],
        },
      });
      expect(uploads).toBe(2);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  30000,
);
