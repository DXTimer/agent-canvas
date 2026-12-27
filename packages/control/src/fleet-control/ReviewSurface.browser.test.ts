import { expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
import type { ReviewSnapshot, StructuredTurnInput } from "@agent-canvas/shared";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "Pierre review selects exact revision lines, attaches comments and renders light/dark wide/narrow",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/review.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    if (!bundle.success) throw new Error(bundle.logs.join("\n"));
    const script = bundle.outputs.find((output) => output.path.endsWith(".js"))!;
    const css = bundle.outputs.filter((output) => output.path.endsWith(".css"));
    const snapshot: ReviewSnapshot = {
      id: "snapshot-a",
      sessionId: "review-fixture",
      scope: "working-tree",
      baseCommit: "abcdef123",
      headCommit: "fedcba456",
      worktreeTree: "tree-current",
      createdAt: "2026-09-20",
      truncated: false,
      files: [
        {
          path: "src/greet.ts",
          changeKind: "modified",
          binary: false,
          additions: 1,
          deletions: 1,
          hunks: [
            {
              header: "@@ -1,3 +1,3 @@",
              lines: [
                { kind: "context", text: "export function greet(name: string) {" },
                { kind: "del", text: '  return "Hello " + name;' },
                { kind: "add", text: "  return `Hello, ${name}!`;" },
                { kind: "context", text: "}" },
              ],
            },
          ],
        },
      ],
    };
    const comments: unknown[] = [];
    let diffMode: "changes" | "loading" | "empty" | "error" = "changes";
    const submissions: StructuredTurnInput[] = [];
    const unexpectedApiRequests: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/fixture.js")
          return new Response(script, { headers: { "content-type": "text/javascript" } });
        if (path === "/fixture.css")
          return new Response((await Promise.all(css.map((file) => file.text()))).join("\n"), {
            headers: { "content-type": "text/css" },
          });
        if (path.endsWith("/review/diff")) {
          if (diffMode === "loading") await Bun.sleep(1500);
          if (diffMode === "error")
            return Response.json({ error: "Owner is temporarily unavailable" }, { status: 503 });
          return Response.json({
            snapshot: diffMode === "empty" ? { ...snapshot, files: [] } : snapshot,
          });
        }
        if (path.endsWith("/review/checkpoints")) return Response.json({ checkpoints: [] });
        if (path.endsWith("/review/git/status"))
          return Response.json({
            headSha: "fedcba456",
            branch: "review-fixture",
            files: [{ path: "src/greet.ts", index: " ", worktree: "M" }],
          });
        if (path.endsWith("/review/git/staged-diff"))
          return Response.json({
            headSha: "fedcba456",
            indexTree: "fixture-index",
            patch: "",
            truncated: false,
          });
        if (path.endsWith("/conversation"))
          return Response.json({
            protocolVersion: 1,
            catalog: {
              models: [],
              commands: [],
              skills: [],
              configOptions: [],
              capabilities: { structuredInput: false },
            },
            submissions: [],
          });
        if (path.endsWith("/review/comments")) {
          if (request.method === "POST") {
            const body = await request.json();
            const comment = {
              id: "comment-one",
              sessionId: "review-fixture",
              createdAt: "today",
              ...body,
            };
            comments.push(comment);
            return Response.json({ comment });
          }
          return Response.json({ comments });
        }
        if (path === "/submitted") {
          submissions.push(await request.json());
          return Response.json({ ok: true });
        }
        if (path.startsWith("/api/")) {
          unexpectedApiRequests.push(path);
          return Response.json({ error: "Unhandled visual fixture request" }, { status: 404 });
        }
        return new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.port}`);
      await page.locator('[data-column-number="2"]').first().waitFor();
      await page.locator('[data-column-number="2"]').first().click();
      await page
        .getByRole("textbox", { name: "Review comment", exact: true })
        .fill("Preserve the greeting punctuation.");
      await page.getByRole("button", { name: "Add to message", exact: true }).click();
      await page.getByText("Review comment added to your message.", { exact: true }).waitFor();
      expect(comments[0]).toMatchObject({
        snapshotId: "snapshot-a",
        path: "src/greet.ts",
        line: 2,
        side: "old",
      });
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.waitForFunction(
        () =>
          document.querySelector('[role="textbox"][aria-label="Session follow-up"]')
            ?.textContent === "",
      );
      expect(submissions[0]?.contexts?.[0]).toMatchObject({
        kind: "review",
        revision: "snapshot-a",
        startLine: 2,
      });
      const out = "/tmp/agent-canvas-review-qa";
      mkdirSync(out, { recursive: true });
      for (const theme of ["light", "dark"])
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: 1000 });
          await page.goto(`http://127.0.0.1:${server.port}/?theme=${theme}`);
          await page.locator('[data-column-number="2"]').first().waitFor();
          expect(
            await page.getByRole("textbox", { name: "Commit title", exact: true }).isVisible(),
          ).toBe(false);
          await page.screenshot({
            path: `${out}/${theme}-${width}.png`,
            fullPage: true,
            animations: "disabled",
          });
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          ).toBe(true);
          expect(await page.locator("body").innerText()).not.toContain("Unexpected token");
          if (width < 1024) expect(await page.getByRole("dialog").count()).toBe(1);
          await page.locator('[data-column-number="2"]').last().click();
          await page
            .getByRole("textbox", { name: "Review comment", exact: true })
            .fill("Keep the greeting concise.");
          await page.screenshot({
            path: `${out}/${theme}-${width}-comment.png`,
            fullPage: true,
            animations: "disabled",
          });
          expect(
            await page.getByRole("button", { name: "Add to message", exact: true }).isVisible(),
          ).toBe(true);
          await page.getByRole("button", { name: "Cancel comment", exact: true }).click();
          await page.getByRole("button", { name: "Stage & commit", exact: true }).click();
          await page
            .getByRole("textbox", { name: "Commit title", exact: true })
            .fill("Keep this commit draft");
          await page.getByRole("button", { name: "Stage & commit", exact: true }).click();
          await page.getByRole("button", { name: "Stage & commit", exact: true }).click();
          expect(
            await page.getByRole("textbox", { name: "Commit title", exact: true }).inputValue(),
          ).toBe("Keep this commit draft");
        }
      for (const mode of ["loading", "empty", "error"] as const) {
        diffMode = mode;
        await page.goto(`http://127.0.0.1:${server.port}/?theme=dark`);
        if (mode === "loading")
          await page.getByRole("status", { name: "Loading changes" }).waitFor();
        if (mode === "empty")
          await page.getByText("No changes to review", { exact: true }).waitFor();
        if (mode === "error")
          await page.getByText("Review action failed", { exact: true }).waitFor();
        await page.screenshot({
          path: `${out}/dark-390-${mode}.png`,
          fullPage: true,
          animations: "disabled",
        });
      }
      expect(errors).toEqual([]);
      expect(unexpectedApiRequests).toEqual([]);
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  60000,
);
