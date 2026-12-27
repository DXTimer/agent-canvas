import { expect, test } from "bun:test";
import type { StructuredTurnInput } from "@agent-canvas/shared";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "preview clipboard copies its screenshot through validated owning-host download and destination upload with retry",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/coding-composer.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    expect(bundle.success).toBe(true);
    let uploads = 0,
      downloads = 0;
    const submitted: { input: StructuredTurnInput }[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/fixture.js")
          return new Response(bundle.outputs[0], {
            headers: { "content-type": "text/javascript" },
          });
        if (url.pathname === "/api/conversation/drafts/source/attachments/original") {
          downloads++;
          expect(url.searchParams.get("hostId")).toBe("remote-source");
          return new Response("screenshot-bytes", { headers: { "content-type": "image/png" } });
        }
        if (url.pathname.endsWith("/attachments")) {
          uploads++;
          expect(await request.text()).toBe("screenshot-bytes");
          if (uploads === 2)
            return Response.json({ error: "Copy upload interrupted" }, { status: 503 });
          return Response.json({
            attachment: {
              id: uploads === 1 ? "original" : "copied",
              type: "local_image",
              name: "preview.png",
              mimeType: "image/png",
              sizeBytes: 16,
              url:
                uploads === 1
                  ? "/api/conversation/drafts/source/attachments/original?hostId=remote-source"
                  : "/api/sessions/fixture/conversation/attachments/copied",
            },
          });
        }
        if (url.pathname.endsWith("/turns")) {
          submitted.push(await request.json());
          return Response.json({ ok: true });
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
      page.setDefaultTimeout(5000);
      await page.goto(`http://127.0.0.1:${server.port}`);
      await page.locator('input[type="file"][aria-label="Attach files"]').setInputFiles({
        name: "preview.png",
        mimeType: "image/png",
        buffer: Buffer.from("screenshot-bytes"),
      });
      await page.getByRole("button", { name: /^Remove preview.png/ }).waitFor();
      await page.getByRole("button", { name: "Attach", exact: true }).click();
      await page.getByRole("menuitem", { name: /^Context/ }).click();
      await page.getByRole("combobox", { name: "Context type", exact: true }).click();
      await page.getByRole("option", { name: "Preview annotation", exact: true }).click();
      await page
        .getByRole("textbox", { name: "Preview URL", exact: true })
        .fill("http://localhost:3000/example");
      await page
        .getByRole("textbox", { name: "Preview note", exact: true })
        .fill("Fix the spacing around this button.");
      expect(
        await page
          .getByRole("checkbox", { name: "Include preview.png with annotation", exact: true })
          .isChecked(),
      ).toBe(true);
      await page.getByRole("button", { name: "Add context", exact: true }).click();
      const input = page.getByRole("textbox", { name: "Session follow-up", exact: true });
      const html = await input.locator("mark").evaluate((element) => element.outerHTML);
      await page.getByRole("button", { name: /^Drafts/ }).click();
      await page.getByRole("button", { name: "Stash this draft", exact: true }).click();
      const paste = () =>
        input.evaluate((element, html) => {
          const clipboardData = new DataTransfer();
          clipboardData.setData("text/html", html);
          element.dispatchEvent(
            new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }),
          );
        }, html);
      await paste();
      await page.getByText(/Copy upload interrupted.*Paste again to retry/).waitFor();
      expect(await input.textContent()).toBe("");
      await paste();
      await input.locator("mark").waitFor();
      const payload = JSON.parse(
        (await input.locator("mark").getAttribute("data-composer-payload"))!,
      );
      expect(payload.attachments[0].id).toBe("copied");
      expect(payload.attachments[0].path).toBeUndefined();
      await page.getByRole("button", { name: "Queue message", exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector('[role="textbox"]')?.textContent === "",
      );
      expect(submitted[0].input.attachments?.[0].id).toBe("copied");
      expect(submitted[0].input.contexts?.[0].attachments?.[0].id).toBe("copied");
      expect(downloads).toBe(3); // Initial thumbnail plus both bounded transfer attempts.
    } finally {
      await browser.close();
      server.stop(true);
    }
  },
  30000,
);
