import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { chromium } from "playwright-core";
import { sourceControlCapabilities } from "../../../daemon/src/source-control/service";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test.skipIf(!existsSync(chrome))(
  "source control UI browser contract: narrow layout, diffs, viewed, review revision, retry identity and composer context",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/SourceControlPanel.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production"), "import.meta.env": "{}" },
    });
    expect(bundle.success).toBe(true);
    const assets = new Map<string, { text: string; type: string }>(
      await Promise.all(
        bundle.outputs.map(
          async (output) =>
            [
              `/${basename(output.path)}`,
              { text: await output.text(), type: output.type },
            ] as const,
        ),
      ),
    );
    const repository = { kind: "github" as const, host: "github.com", repository: "owner/repo" },
      sha = "a".repeat(40);
    const pr = {
      repository,
      number: 7,
      title: "Fix request handling",
      body: "Validate structured payloads.",
      state: "open",
      draft: false,
      headRef: "topic",
      baseRef: "main",
      headSha: sha,
      updatedAt: new Date().toISOString(),
      url: "https://github.com/owner/repo/pull/7",
    };
    const capabilities = sourceControlCapabilities("github");
    const writes: Array<{ path: string; body: Record<string, unknown>; id: string | null }> = [];
    let failReview = true,
      protocolVersion = 0,
      resolved = false,
      commentBody = "Check this line";
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url),
          asset = assets.get(url.pathname);
        if (asset) return new Response(asset.text, { headers: { "Content-Type": asset.type } });
        if (!url.pathname.startsWith("/api/"))
          return new Response(
            '<!doctype html><html><head><link rel="stylesheet" href="/SourceControlPanel.browser-fixture.css"></head><body><main id="root" style="height:100vh"></main><script type="module" src="/SourceControlPanel.browser-fixture.js"></script></body></html>',
            { headers: { "Content-Type": "text/html" } },
          );
        if (request.method !== "GET") {
          const body = (await request.json()) as Record<string, unknown>;
          writes.push({
            path: url.pathname,
            body,
            id: request.headers.get("x-agent-canvas-operation-id"),
          });
          if (url.pathname.endsWith("/resolution")) {
            resolved = Boolean(body.resolved);
            return Response.json({ updated: true });
          }
          if (url.pathname.endsWith("/edit-comment")) {
            commentBody = String(body.body);
            return Response.json({ updated: true });
          }
          if (url.pathname.endsWith("/reaction")) return Response.json({ updated: true });
          if (url.pathname.endsWith("/stack"))
            return Response.json({
              status: "updated",
              stack: {
                number: 9,
                url: pr.url,
                base: "main",
                layers: [
                  {
                    number: 7,
                    title: pr.title,
                    headRef: "topic",
                    headSha: sha,
                    state: "open",
                    draft: false,
                  },
                ],
              },
            });
          if (url.pathname.endsWith("/viewed"))
            return Response.json({ paths: body.viewed ? [body.path] : [] });
          if (url.pathname.endsWith("/review"))
            return failReview
              ? Response.json({ error: "Outcome unavailable" }, { status: 503 })
              : Response.json({ submitted: true });
          return Response.json({ pullRequest: pr, capabilities });
        }
        if (url.pathname.endsWith("/repository"))
          return Response.json({
            protocolVersion,
            repository,
            name: "owner/repo",
            defaultBranch: "main",
            capabilities,
          });
        if (url.pathname.endsWith("/git/status"))
          return Response.json({ headSha: sha, branch: "topic", files: [] });
        if (url.pathname.endsWith("/git/staged-diff"))
          return Response.json({ headSha: sha, indexTree: sha, patch: "", truncated: false });
        if (url.pathname.endsWith("/conversation"))
          return Response.json({
            protocolVersion: 1,
            catalog: { capabilities: { structuredInput: false } },
            submissions: [],
          });
        if (url.pathname.endsWith("/operations")) return Response.json({ operations: [] });
        if (url.pathname.endsWith("/pull-requests")) return Response.json({ items: [pr] });
        if (url.pathname.endsWith("/diff"))
          return Response.json({
            patch:
              "diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-before\n+after\n",
            truncated: false,
            headSha: sha,
          });
        if (url.pathname.endsWith("/viewed")) return Response.json({ paths: [] });
        if (url.pathname.endsWith("/checks"))
          return Response.json({ items: [{ name: "Tests", state: "success" }] });
        if (url.pathname.endsWith("/comments"))
          return Response.json({
            items: [
              {
                id: "12",
                body: commentBody,
                author: "Reviewer",
                replyParentId: "12",
                threadId: "thread",
                resolved,
                reactionSubjectId: "comment-node",
                editId: "review:12",
                commentKind: "review",
              },
            ],
          });
        if (url.pathname.endsWith("/reactions"))
          return Response.json({
            items: [{ content: "heart", count: 2, viewerHasReacted: false }],
          });
        if (url.pathname.endsWith("/stack"))
          return Response.json({
            stack: {
              number: 9,
              url: pr.url,
              base: "main",
              layers: [
                {
                  number: 7,
                  title: pr.title,
                  headRef: "topic",
                  headSha: sha,
                  state: "open",
                  draft: false,
                },
              ],
            },
          });
        return Response.json({ pullRequest: pr, capabilities });
      },
    });
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(server.url.href);
      await page
        .getByText(
          "This owning daemon does not support review protocol v1. Update it to use source control.",
          { exact: true },
        )
        .waitFor();
      expect(await page.getByRole("button", { name: "#7 Fix request handling" }).count()).toBe(0);
      protocolVersion = 1;
      await page.reload();
      await page.getByRole("button", { name: "#7 Fix request handling" }).click();
      await page.getByRole("button", { name: "Attach to conversation" }).click();
      expect(await page.evaluate(() => window.sourceControlContexts[0]?.revision)).toBe(sha);
      await page.getByRole("combobox", { name: "Pull request section" }).click();
      await page.getByRole("option", { name: "Code", exact: true }).click();
      await page.getByRole("button", { name: "Mark viewed", exact: true }).click();
      await page.getByRole("button", { name: "Mark unviewed", exact: true }).waitFor();
      await page
        .getByRole("textbox", { name: "Review comment", exact: true })
        .fill("Review this revision");
      await page.getByRole("button", { name: "Post comment", exact: true }).click();
      await page.getByText("Outcome unavailable", { exact: true }).waitFor();
      const first = writes.find((write) => write.path.endsWith("/review"))!;
      expect(first.body.expectedHeadSha).toBe(sha);
      expect(first.id).toMatch(/^[a-f0-9-]{36}$/);
      failReview = false;
      await page.getByRole("button", { name: "Post comment", exact: true }).click();
      await page.getByText("Comment posted on the reviewed revision.", { exact: true }).waitFor();
      expect(writes.filter((write) => write.path.endsWith("/review"))[1]?.id).toBe(first.id);
      await page.getByRole("button", { name: "Link to session", exact: true }).click();
      await page.getByText("Pull request linked to this session.", { exact: true }).waitFor();
      await page.getByRole("combobox", { name: "Pull request section" }).click();
      await page.getByRole("option", { name: "Discussion", exact: true }).click();
      await page.getByRole("button", { name: "Resolve thread", exact: true }).click();
      await page.getByRole("button", { name: "Reopen thread", exact: true }).waitFor();
      await page.getByRole("button", { name: "Edit comment", exact: true }).click();
      await page.getByRole("textbox", { name: "Edit comment", exact: true }).fill("Updated review");
      await page.getByRole("button", { name: "Save comment", exact: true }).click();
      await page.getByText("Comment updated.", { exact: true }).waitFor();
      await page.getByRole("button", { name: "React to pull request", exact: true }).click();
      await page.getByText("heart 2", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Add my reaction", exact: true }).click();
      await page.getByText("Reaction added.", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Load GitHub stack", exact: true }).click();
      await page.getByRole("button", { name: "Rebase stack", exact: true }).click();
      await page.getByText("Stack updated.", { exact: true }).waitFor();
      expect(writes.find((write) => write.path.endsWith("/resolution"))?.body).toMatchObject({
        threadId: "thread",
        expectedHeadSha: sha,
        resolved: true,
      });
      expect(
        writes.find((write) => write.path.endsWith("/stack"))?.body.expectedStackHeads,
      ).toEqual([{ number: 7, headSha: sha }]);
      expect(writes.find((write) => write.path.endsWith("/reaction"))?.body).toMatchObject({
        content: "+1",
        reacted: true,
        expectedHeadSha: sha,
      });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      expect(errors).toEqual([]);
      await page.screenshot({
        path: "/tmp/agent-canvas-source-control-browser.png",
        fullPage: true,
      });
      console.log(`Source-control UI contract browser: ${await browser.version()}`);
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  60_000,
);
