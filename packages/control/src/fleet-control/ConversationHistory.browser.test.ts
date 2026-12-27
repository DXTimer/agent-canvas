import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { buildBrowserFixture } from "./browser-fixture-build";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "history never flashes rewound audit messages before baseline and only falls back for legacy hosts",
  async () => {
    const bundle = await buildBrowserFixture(
      `${import.meta.dir}/conversation-history.browser-fixture.tsx`,
    );
    expect(bundle.length).toBeGreaterThan(0);
    let release: () => void = () => {};
    const baseline = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/fixture.js")
          return new Response(bundle, {
            headers: { "Content-Type": "text/javascript" },
          });
        if (url.pathname.includes("/api/")) {
          if (url.pathname.includes("/legacy/"))
            return Response.json({ error: "Unsupported" }, { status: 404 });
          if (url.pathname.includes("/failed/"))
            return Response.json({ error: "Disconnected" }, { status: 503 });
          const receipt = {
            prompt: "Choose a plan",
            answeredAt: "2026-09-20T00:00:00Z",
            questions: [
              {
                id: "choice",
                header: "Plan",
                question: "Which plan should we use?",
                answers: ["Custom answer"],
                attachments: [
                  {
                    id: "file",
                    type: "resource",
                    name: "answer.txt",
                    url: "/api/sessions/receipt/conversation/attachments/file",
                  },
                ],
              },
            ],
          };
          if (url.pathname.endsWith("/answers/question"))
            return Response.json({
              response: {
                ...receipt,
                questions: [{ ...receipt.questions[0], answers: ["COMPLETE SAVED ANSWER"] }],
              },
            });
          if (url.pathname.endsWith("/history")) {
            await baseline;
            return Response.json({
              protocolVersion: 1,
              events: url.pathname.includes("/receipt/")
                ? [
                    {
                      sequence: 10,
                      firstSequence: 10,
                      event: {
                        type: "user_input_resolved",
                        sessionId: "receipt",
                        providerKind: "codex-cli",
                        providerInstanceId: "codex",
                        timestamp: receipt.answeredAt,
                        requestId: "question",
                        response: { ...receipt, truncated: true },
                      },
                    },
                  ]
                : [],
              lastSequence: 10,
              hasMore: false,
            });
          }
          return Response.json({
            protocolVersion: 1,
            catalog: { models: [], commands: [], skills: [], configOptions: [], capabilities: {} },
            submissions: [],
          });
        }
        return new Response(
          '<html><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "Content-Type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${server.port}/current`);
      await page.locator("output").waitFor({ state: "attached" });
      expect(await page.locator("output").textContent()).toBe("");
      release();
      await page.waitForTimeout(100);
      expect(await page.locator("output").textContent()).toBe("");
      await page.goto(`http://127.0.0.1:${server.port}/receipt`);
      await page.getByText("Custom answer", { exact: true }).waitFor();
      expect(
        await page.getByRole("link", { name: "answer.txt", exact: true }).getAttribute("href"),
      ).toBe("/api/sessions/receipt/conversation/attachments/file");
      await page.reload();
      await page.getByText("Custom answer", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Show complete answer", exact: true }).click();
      await page.getByText("COMPLETE SAVED ANSWER", { exact: true }).waitFor();
      expect(
        await page.getByRole("button", { name: "Show complete answer", exact: true }).count(),
      ).toBe(0);
      await page.goto(`http://127.0.0.1:${server.port}/legacy`);
      await page.getByText("REWOUND AUDIT MESSAGE", { exact: true }).waitFor();
      await page.goto(`http://127.0.0.1:${server.port}/failed`);
      await page.locator("output").waitFor({ state: "attached" });
      await page.waitForTimeout(100);
      expect(await page.locator("output").textContent()).toBe("");
    } finally {
      release();
      await browser.close();
      server.stop(true);
    }
  },
  30000,
);
