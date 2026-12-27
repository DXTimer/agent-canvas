import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import type { StructuredTurnInput } from "@agent-canvas/shared";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test.skipIf(!existsSync(chrome))(
  "rich editor handles IME, keyboard suggestions, multiline, rich clipboard and paste limits",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/coding-composer.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    expect(bundle.success).toBe(true);
    const submissions: { input: StructuredTurnInput }[] = [];
    const uploads: { name: string; bytes: number }[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/fixture.js")
          return new Response(bundle.outputs[0], {
            headers: { "content-type": "text/javascript" },
          });
        if (url.pathname.endsWith("/paths"))
          return Response.json({
            contexts: [
              { id: "first", kind: "file", label: "@first.ts", path: "first.ts" },
              { id: "second", kind: "file", label: "@second.ts", path: "second.ts" },
            ],
          });
        if (url.pathname.endsWith("/attachments")) {
          uploads.push({
            name: url.searchParams.get("name") ?? "",
            bytes: (await request.arrayBuffer()).byteLength,
          });
          return Response.json({
            attachment: { id: "paste-file", type: "resource", name: "pasted-text.txt" },
          });
        }
        if (url.pathname.endsWith("/turns")) {
          const body = await request.json();
          submissions.push(body);
          return Response.json({ submission: { ...body, state: "queued" } });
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
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.port}`);
      const input = page.getByRole("textbox", { name: "Session follow-up", exact: true });
      await input.fill("日本語");
      await input.evaluate((element) => {
        element.dispatchEvent(
          new CompositionEvent("compositionstart", { bubbles: true, data: "日" }),
        );
        element.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            code: "Enter",
            isComposing: true,
            bubbles: true,
            cancelable: true,
          }),
        );
        element.dispatchEvent(
          new CompositionEvent("compositionend", { bubbles: true, data: "日本語" }),
        );
      });
      expect(submissions).toHaveLength(0);
      expect(await input.textContent()).toBe("日本語");
      await input.fill("@");
      await page.getByRole("button", { name: "@first.ts", exact: true }).waitFor();
      await input.press("ArrowDown");
      await input.press("ArrowUp");
      await input.press("ArrowDown");
      await input.press("Enter");
      expect(await input.locator('mark[data-composer-context="second"]').count()).toBe(1);
      expect(submissions).toHaveLength(0);
      await input.fill("@");
      await page.getByRole("listbox", { name: "Composer suggestions" }).waitFor();
      await input.press("Escape");
      expect(await page.getByRole("listbox", { name: "Composer suggestions" }).count()).toBe(0);
      expect(await input.textContent()).toBe("@");
      await input.fill("first line");
      await input.press("Shift+Enter");
      await input.pressSequentially("second line");
      expect(submissions).toHaveLength(0);
      await input.press("Enter");
      await page.waitForFunction(
        () => document.querySelector('[role="textbox"]')?.textContent === "",
      );
      expect(submissions[0]?.input.text).toBe("first line\nsecond line");
      await input.fill("@");
      await page.getByRole("button", { name: "@first.ts", exact: true }).waitFor();
      await input.press("Tab");
      const mark = await input.locator("mark").evaluate((element) => element.outerHTML);
      await input.press("ControlOrMeta+A");
      await input.press("Backspace");
      expect(await input.locator("mark").count()).toBe(0);
      await input.evaluate((element, html) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/html", `<p><strong>Bold</strong> ${html} tail</p>`);
        clipboardData.setData("text/plain", "Bold @first.ts tail");
        element.dispatchEvent(
          new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }),
        );
      }, mark);
      expect(await input.locator("strong").count()).toBe(1);
      expect(await input.locator("mark").count()).toBe(1);
      await input.press("Enter");
      await page.waitForFunction(
        () => document.querySelector('[role="textbox"]')?.textContent === "",
      );
      expect(submissions[1]?.input.contexts).toMatchObject([{ id: "first", path: "first.ts" }]);
      await input.evaluate((element) => {
        const clipboardData = new DataTransfer();
        const payload = JSON.stringify({
          id: "bad",
          kind: "file",
          label: { broken: true },
          path: "/tmp/unsafe",
        }).replaceAll('"', "&quot;");
        clipboardData.setData(
          "text/html",
          `<p><mark data-composer-context="bad" data-composer-payload="${payload}">Visible pasted text</mark><mark data-composer-context="invalid" data-composer-payload="not-json"> fallback</mark></p>`,
        );
        element.dispatchEvent(
          new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }),
        );
      });
      expect(await input.locator("mark[data-composer-context]").count()).toBe(0);
      expect(await input.textContent()).toBe("Visible pasted text fallback");
      await input.fill("");
      const paste = async (text: string) =>
        input.evaluate((element, text) => {
          const clipboardData = new DataTransfer();
          clipboardData.setData("text/plain", text);
          element.dispatchEvent(
            new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }),
          );
        }, text);
      await paste("x".repeat(32 * 1024 - 1));
      expect((await input.textContent())?.length).toBe(32 * 1024 - 1);
      expect(uploads).toHaveLength(0);
      await input.fill("");
      await paste("x".repeat(32 * 1024 + 1));
      await page.getByRole("button", { name: "Remove pasted-text.txt", exact: true }).waitFor();
      expect(uploads).toEqual([{ name: "pasted-text.txt", bytes: 32 * 1024 + 1 }]);
      expect(await input.textContent()).toBe("");
      await page.getByRole("button", { name: "Queue message", exact: true }).click();
      await page
        .getByRole("button", { name: "Remove pasted-text.txt", exact: true })
        .waitFor({ state: "detached" });
      await input.fill("x".repeat(120001));
      await input.press("Enter");
      await page.getByText("Message exceeds 120,000 characters.", { exact: true }).waitFor();
      expect(submissions).toHaveLength(3);
      await input.fill("");
      await page.locator('input[type="file"][aria-label="Attach files"]').setInputFiles(
        Array.from({ length: 9 }, (_, index) => ({
          name: `file-${index}.txt`,
          mimeType: "text/plain",
          buffer: Buffer.from("x"),
        })),
      );
      await page.getByText("Use at most 8 attachments.", { exact: true }).waitFor();
      expect(uploads).toHaveLength(1);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      server.stop(true);
    }
  },
  30000,
);
