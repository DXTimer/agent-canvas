import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test.skipIf(!existsSync(chrome))(
  "paste folding honors exact byte and replacement limits, plain-text shortcuts, files and unsupported providers",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/rich-composer-paste.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    expect(bundle.success).toBe(true);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname === "/fixture.js")
          return new Response(bundle.outputs[0], {
            headers: { "Content-Type": "text/javascript" },
          });
        return new Response(
          '<!doctype html><html><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "Content-Type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const input = page.getByRole("textbox", { name: "Session follow-up" });
      const reset = async (unsupported = false) => {
        await page.goto(`http://127.0.0.1:${server.port}/${unsupported ? "?unsupported=1" : ""}`);
        await input.waitFor();
        await input.focus();
      };
      const paste = async (text: string, modifier?: "meta" | "ctrl", html?: string) => {
        await input.evaluate(
          (element, args) => {
            if (args.modifier)
              element.dispatchEvent(
                new KeyboardEvent("keydown", {
                  key: "v",
                  shiftKey: true,
                  metaKey: args.modifier === "meta",
                  ctrlKey: args.modifier === "ctrl",
                  bubbles: true,
                  cancelable: true,
                }),
              );
            const data = new DataTransfer();
            data.setData("text/plain", args.text);
            if (args.html) data.setData("text/html", args.html);
            element.dispatchEvent(
              new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
            );
          },
          { text, modifier, html },
        );
      };
      const files = async () => JSON.parse((await page.locator("output").textContent()) ?? "[]");
      await reset();
      await paste("x".repeat(32767));
      expect((await input.textContent())?.length).toBe(32767);
      expect(await files()).toEqual([]);
      await reset();
      await paste("x".repeat(32768));
      expect(await files()).toEqual([{ name: "pasted-text.txt", bytes: 32768 }]);
      expect(await input.textContent()).toBe("");
      await reset();
      await paste("é".repeat(16384));
      expect(await files()).toEqual([{ name: "pasted-text.txt", bytes: 32768 }]);
      await reset();
      await input.fill("x".repeat(119999));
      await input.press("End");
      await paste("ab");
      expect(await files()).toEqual([{ name: "pasted-text.txt", bytes: 2 }]);
      expect((await input.textContent())?.length).toBe(119999);
      await reset();
      await input.fill("x".repeat(119999));
      await input.press("End");
      await paste("y");
      expect((await input.textContent())?.length).toBe(120000);
      expect(await files()).toEqual([]);
      await input.press("ControlOrMeta+A");
      await paste("replacement");
      expect(await input.textContent()).toBe("replacement");
      expect(await files()).toEqual([]);
      for (const modifier of ["meta", "ctrl"] as const) {
        await reset();
        await paste("x".repeat(32768), modifier, "<strong>rich text should not win</strong>");
        expect((await input.textContent())?.length).toBe(32768);
        expect(await files()).toEqual([]);
        await paste("x".repeat(32768));
        expect(await files()).toHaveLength(1);
      }
      await reset();
      await input.evaluate((element) => {
        const data = new DataTransfer();
        data.items.add(new File(["file"], "clipboard.txt", { type: "text/plain" }));
        element.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
        );
      });
      expect(await files()).toEqual([{ name: "clipboard.txt", bytes: 4 }]);
      await reset(true);
      await paste("x".repeat(32768));
      expect((await input.textContent())?.length).toBe(32768);
      expect(await files()).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  30_000,
);
