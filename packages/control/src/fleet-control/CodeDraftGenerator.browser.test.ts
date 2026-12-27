import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { chromium } from "playwright-core";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "editable generated drafts preserve edits and fence uncertain delivery across session changes",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/CodeDraftGenerator.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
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
    let writes = 0,
      mode = "reject",
      submissionId = "",
      completed = false;
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url),
          asset = assets.get(url.pathname);
        if (asset) return new Response(asset.text, { headers: { "content-type": asset.type } });
        if (!url.pathname.startsWith("/api/"))
          return new Response(
            '<html><head><link rel="stylesheet" href="/CodeDraftGenerator.browser-fixture.css"></head><body><main id="root"></main><script type="module" src="/CodeDraftGenerator.browser-fixture.js"></script></body></html>',
            { headers: { "content-type": "text/html" } },
          );
        if (request.method === "POST") {
          writes++;
          submissionId = ((await request.json()) as { id: string }).id;
          return mode === "reject"
            ? Response.json({ error: "Not dispatched" }, { status: 409 })
            : Response.json({ error: "Response lost" }, { status: 503 });
        }
        if (url.pathname.includes("/submissions/"))
          return Response.json({
            submission: { id: submissionId, state: "sent", providerTurnId: "native" },
          });
        if (url.pathname.endsWith("/history"))
          return Response.json({
            protocolVersion: 1,
            hasMore: false,
            lastSequence: 1,
            events: completed
              ? [
                  {
                    sequence: 1,
                    firstSequence: 1,
                    event: {
                      type: "turn_finished",
                      sessionId: "session",
                      providerKind: "codex-cli",
                      providerInstanceId: "p",
                      turnId: "native",
                      stopReason: "completed",
                      assistantTextSnapshot: JSON.stringify({
                        title: "Generated",
                        body: "Generated body",
                      }),
                    },
                  },
                ]
              : [],
          });
        return Response.json({
          protocolVersion: 1,
          catalog: { capabilities: { structuredInput: true } },
          submissions:
            submissionId && mode !== "reject"
              ? [{ id: submissionId, state: "sent", providerTurnId: "native" }]
              : [],
        });
      },
    });
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${server.port}`);
      const generate = page.getByRole("button", { name: "Generate commit message", exact: true });
      await generate.click();
      await page.getByText("Not dispatched", { exact: true }).waitFor();
      expect(await generate.isEnabled()).toBe(true);
      expect(await page.getByLabel("Title", { exact: true }).inputValue()).toBe("Original");
      mode = "uncertain";
      await generate.click();
      await page.getByText("Response lost", { exact: true }).waitFor();
      expect(writes).toBe(2);
      await page.getByLabel("Title", { exact: true }).fill("Edited while waiting");
      completed = true;
      await page.getByRole("button", { name: "Check generation", exact: true }).click();
      await page.getByText(/Generated text is ready/).waitFor();
      expect(writes).toBe(2);
      expect(await page.getByLabel("Title", { exact: true }).inputValue()).toBe(
        "Edited while waiting",
      );
      expect(await page.getByLabel("Body", { exact: true }).inputValue()).toBe("Generated body");
      completed = false;
      await generate.click();
      await page.getByText("Response lost", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Switch session", exact: true }).click();
      await generate.waitFor();
      expect(
        await page.getByRole("button", { name: "Check generation", exact: true }).count(),
      ).toBe(0);
    } finally {
      await browser.close();
      server.stop(true);
    }
  },
);
