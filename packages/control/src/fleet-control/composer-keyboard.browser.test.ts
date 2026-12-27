import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Locator } from "playwright-core";
import type { ComposerDraft } from "./composer-state";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test.skipIf(!existsSync(chrome))(
  "composer history follows visual edges; stash, queue and steering shortcuts preserve drafts and interaction fences",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/composer-keyboard.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    expect(bundle.success).toBe(true);
    const styles = (
      await Promise.all(
        ["@astryxdesign/core/reset.css", "@astryxdesign/core/astryx.css"].map((path) =>
          Bun.file(new URL(import.meta.resolve(path))).text(),
        ),
      )
    ).join("\n");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/fixture.js")
          return new Response(bundle.outputs[0], {
            headers: { "Content-Type": "text/javascript" },
          });
        if (path === "/styles.css")
          return new Response(styles, { headers: { "Content-Type": "text/css" } });
        return new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="/styles.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "Content-Type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 1200 } });
      page.setDefaultTimeout(5000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const input = page.getByRole("textbox", { name: "Session follow-up", exact: true });
      const wrapped = "Latest prompt with wrapped visual lines. ".repeat(8);
      const history = [
        { text: wrapped, attachments: [{ id: "old", type: "resource", name: "old.txt" }] },
        { text: "Older prompt" },
      ];
      const reset = async (draft: ComposerDraft = { text: "" }, stash: ComposerDraft[] = []) => {
        await page.goto(server.url.href);
        await page.evaluate(
          ({ draft, stash, history }) => {
            localStorage.clear();
            localStorage.setItem(
              "agent-canvas:composer:v1:keyboard",
              JSON.stringify({ draft, stash, history }),
            );
          },
          { draft, stash, history },
        );
        await page.reload();
        await input.waitFor();
        await input.focus();
      };
      const memory = () =>
        page.evaluate(() => JSON.parse(localStorage.getItem("agent-canvas:composer:v1:keyboard")!));
      const events = async () => JSON.parse(await page.locator("output").innerText());
      const caret = async (target: Locator, edge: "start" | "end", selection = false) => {
        await target.evaluate(
          (element, { edge, selection }) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            if (!selection) range.collapse(edge === "start");
            const current = window.getSelection()!;
            current.removeAllRanges();
            current.addRange(range);
            document.dispatchEvent(new Event("selectionchange"));
          },
          { edge, selection },
        );
        await page.evaluate(
          () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
        );
      };
      await reset();
      await input.press("ArrowUp");
      expect(await input.textContent()).toBe(wrapped);
      expect((await memory()).draft.attachments).toBeUndefined();
      const visualLines = await input.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return new Set([...range.getClientRects()].map((rect) => rect.top)).size;
      });
      expect(visualLines).toBeGreaterThan(2);
      await input.press("ArrowUp");
      expect(await input.textContent()).toBe(wrapped); // End is not first wrapped line.
      await caret(input, "start");
      await input.press("ArrowDown");
      expect(await input.textContent()).toBe(wrapped); // Start is not final wrapped line.
      await caret(input, "start", true);
      await input.press("ArrowUp");
      expect(await input.textContent()).toBe(wrapped);
      await caret(input, "start");
      await input.press("Shift+ArrowUp");
      expect(await input.textContent()).toBe(wrapped);
      await caret(input, "start");
      const compositionIgnored = await input.evaluate((element) =>
        element.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "ArrowUp",
            isComposing: true,
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      expect(compositionIgnored).toBe(true);
      expect(await input.textContent()).toBe(wrapped);
      await input.press("ArrowUp");
      expect(await input.textContent()).toBe("Older prompt");
      await input.press("ArrowDown");
      expect(await input.textContent()).toBe(wrapped);
      await input.press("ArrowDown");
      expect(await input.textContent()).toBe("");
      await input.press("ArrowUp");
      await input.press("x");
      await input.press("Backspace");
      await caret(input, "start");
      await input.press("ArrowUp");
      expect(await input.textContent()).toBe(wrapped); // Any edit exits recall, even reverted text.
      await input.fill("A typed draft");
      await caret(input, "start");
      await input.press("ArrowUp");
      expect(await input.textContent()).toBe("A typed draft");
      for (const draft of [
        {
          text: "",
          attachments: [
            {
              id: "new",
              type: "resource" as const,
              name: "new.txt",
              url: "/api/sessions/fixture/conversation/attachments/new",
            },
          ],
        },
        {
          text: "",
          contexts: [
            { id: "terminal", kind: "terminal" as const, label: "Terminal", text: "data" },
          ],
        },
        { text: "", skills: [{ name: "testing", path: "/skills/testing" }] },
      ]) {
        await reset(draft);
        await input.press("ArrowUp");
        expect(await input.textContent()).toBe("");
      }
      await reset();
      await page.goto(`${server.url.href}?loaded=1`);
      await input.waitFor();
      await input.press("ArrowUp");
      expect(await input.textContent()).toBe("Loaded native newest");
      await page.getByRole("button", { name: "Toggle steering", exact: true }).click();
      await input.press("ArrowUp");
      expect(await input.textContent()).toBe("Loaded native older"); // A new prop array with the same prompts preserves recall.
      await reset({ text: "Stash me" });
      const composingStash = await input.evaluate((element) =>
        element.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "s",
            metaKey: true,
            isComposing: true,
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      expect(composingStash).toBe(true);
      expect(await input.textContent()).toBe("Stash me");
      await input.press("Meta+s");
      expect(await input.textContent()).toBe("");
      expect((await memory()).stash[0].text).toBe("Stash me");
      await input.press("Control+s");
      expect(await input.textContent()).toBe("Stash me");
      expect((await memory()).stash).toHaveLength(0);
      await reset({ text: "" }, [{ text: "One" }, { text: "Two" }]);
      await input.press("Control+s");
      expect(
        await page.getByRole("button", { name: "Restore stash: One", exact: true }).isVisible(),
      ).toBe(true);
      expect(await input.textContent()).toBe("");
      await page.getByRole("button", { name: "Restore stash: Two", exact: true }).click();
      expect(await input.textContent()).toBe("Two");
      await reset({ text: "Uploading draft" });
      await page
        .locator('input[type="file"][aria-label="Attach files"]')
        .setInputFiles({ name: "proof.txt", mimeType: "text/plain", buffer: Buffer.from("proof") });
      await page.getByText("proof.txt · uploading", { exact: true }).waitFor();
      await input.press("Meta+s");
      expect(await input.textContent()).toBe("Uploading draft");
      expect((await memory()).stash).toHaveLength(0);
      await page.getByRole("button", { name: "Finish upload", exact: true }).click();
      await page.getByText("proof.txt · uploading", { exact: true }).waitFor({ state: "detached" });
      await input.press("Control+s");
      expect(await input.textContent()).toBe("");
      expect((await memory()).stash[0].attachments[0].id).toBe("upload");
      await input.press("Meta+s");
      expect((await memory()).draft.attachments[0].id).toBe("upload");
      await reset({ text: "Draft stays" });
      await input.press("Control+Shift+Enter");
      expect(await events()).toEqual([{ queued: "older" }]);
      expect(await input.textContent()).toBe("Draft stays");
      await page.getByRole("button", { name: "Toggle interactions", exact: true }).click();
      await input.press("Meta+Shift+Enter");
      expect(await events()).toHaveLength(1);
      expect(await input.textContent()).toBe("Draft stays");
      for (const button of await page.getByRole("button", { name: "Send now", exact: true }).all())
        expect(await button.isDisabled()).toBe(true);
      await input.fill("");
      await input.press("ArrowUp");
      expect(await input.textContent()).toBe(wrapped);
      expect(await events()).toHaveLength(1);
      await input.fill("Draft stays");
      // Settings → Composer owns follow-up behavior; open composers follow it live.
      await page.evaluate(() => {
        localStorage.setItem("agent-canvas:composer:follow-up", "steer");
        window.dispatchEvent(new Event("agent-canvas:composer-preferences"));
      });
      expect(
        await page.getByRole("button", { name: "Steer message", exact: true }).isDisabled(),
      ).toBe(true);
      await input.press("Enter");
      expect(await events()).toHaveLength(1);
      expect(await input.textContent()).toBe("Draft stays");
      await page.getByRole("button", { name: "Toggle interactions", exact: true }).click();
      await input.press("Enter");
      expect((await events())[1].delivery).toBe("steer");
      await page.reload();
      await input.waitFor();
      await input.fill("Preference survived");
      expect(await page.getByRole("button", { name: "Steer message", exact: true }).count()).toBe(
        1,
      );
      await page.getByRole("button", { name: "Toggle steering", exact: true }).click();
      await input.press("Enter");
      expect((await events())[0].delivery).toBe("queue");
      await reset({
        text: "Keep selected settings",
        model: "chosen-model",
        mode: "plan",
        reasoningEffort: "high",
      });
      await input.press("Meta+s");
      expect((await memory()).draft).toMatchObject({
        text: "",
        model: "chosen-model",
        mode: "plan",
        reasoningEffort: "high",
      });
      await input.press("Meta+s");
      expect((await memory()).draft).toMatchObject({
        text: "Keep selected settings",
        model: "chosen-model",
        mode: "plan",
        reasoningEffort: "high",
      });
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  30_000,
);
