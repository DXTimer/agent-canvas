import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "playwright-core";
import type { RuntimeEvent } from "@agent-canvas/shared";
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "large conversation and 24k diff retain responsive typing during 400 deltas per second",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/conversation-perf.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    if (!bundle.success) throw new Error(bundle.logs.join("\n"));
    const script = bundle.outputs.find((item) => item.path.endsWith(".js"))!;
    const css = (
      await Promise.all(
        bundle.outputs.filter((item) => item.path.endsWith(".css")).map((item) => item.text()),
      )
    ).join("\n");
    const base = {
      sessionId: "perf",
      providerInstanceId: "codex",
      providerKind: "codex-cli" as const,
      timestamp: "2026-09-20",
      threadId: "thread",
    };
    const events = Array.from({ length: 400 }, (_, i) => ({
      sequence: i + 1,
      firstSequence: i + 1,
      event: {
        ...base,
        type: "message_chunk",
        turnId: `turn-${i}`,
        itemId: `item-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        contentMode: "snapshot",
        text:
          `Message ${i}. ` +
          "A production conversation keeps detailed context and relevant implementation notes. ".repeat(
            16,
          ),
      } as RuntimeEvent,
    }));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/fixture.js")
          return new Response(script, { headers: { "content-type": "text/javascript" } });
        if (path === "/fixture.css")
          return new Response(css, { headers: { "content-type": "text/css" } });
        if (path.endsWith("/history"))
          return Response.json({ protocolVersion: 1, events, lastSequence: 400, hasMore: false });
        if (path.endsWith("/conversation"))
          return Response.json({
            protocolVersion: 1,
            catalog: { models: [], commands: [], skills: [], configOptions: [] },
            submissions: [],
          });
        return new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const start = performance.now();
      await page.goto(`http://127.0.0.1:${server.port}`);
      await page.locator('[data-column-number="1"]').first().waitFor();
      await page.getByText("Message 399.", { exact: false }).waitFor();
      const readyMs = performance.now() - start;
      const input = page.getByRole("textbox", { name: "Session follow-up", exact: true });
      await input.fill("Draft context. ".repeat(5000));
      await input.press("End");
      await page.evaluate(() => {
        const metrics = (
          window as unknown as {
            canvasPerf: {
              frames: number[];
              inputLatency: number[];
              streamLatency: number[];
              sentAt: number;
              sidebarRenders: number;
              timelineRenders: number;
            };
          }
        ).canvasPerf;
        metrics.frames = [];
        metrics.inputLatency = [];
        metrics.streamLatency = [];
        metrics.timelineRenders = 0;
        let sequence = 400;
        let batches = 0;
        const timer = setInterval(() => {
          if (!metrics.sentAt) metrics.sentAt = performance.now();
          const items = Array.from({ length: 4 }, () => ({
            sequence: ++sequence,
            event: {
              type: "message_chunk",
              sessionId: "perf",
              providerInstanceId: "codex",
              providerKind: "codex-cli",
              timestamp: "2026-09-20",
              threadId: "thread",
              turnId: "stream-turn",
              itemId: "stream-item",
              role: "assistant",
              text: "tick ",
              contentMode: "delta",
            },
          }));
          window.dispatchEvent(new CustomEvent("perf-stream", { detail: items }));
          if (++batches === 400) {
            clearInterval(timer);
            Object.assign(window, { streamFinished: true });
          }
        }, 10);
      });
      await input.pressSequentially(
        "Typing remains responsive while the provider streams repeated tokens into a long conversation.",
        { delay: 6 },
      );
      await page.waitForFunction(
        () => (window as unknown as { streamFinished: boolean }).streamFinished,
      );
      await page.waitForTimeout(150);
      const metrics = await page.evaluate(() => {
        const m = (
          window as unknown as {
            canvasPerf: {
              frames: number[];
              inputLatency: number[];
              streamLatency: number[];
              sidebarRenders: number;
              timelineRenders: number;
            };
          }
        ).canvasPerf;
        const p95 = (values: number[]) =>
          [...values].sort((a, b) => a - b)[Math.floor(values.length * 0.95)] ?? 0;
        return {
          frameP95Ms: p95(m.frames),
          frameMaxMs: Math.max(...m.frames),
          inputP95Ms: p95(m.inputLatency),
          inputMaxMs: Math.max(...m.inputLatency),
          streamP95Ms: p95(m.streamLatency),
          sidebarRenders: m.sidebarRenders,
          timelineRenders: m.timelineRenders,
          frames: m.frames.length,
          inputEvents: m.inputLatency.length,
        };
      });
      const out = "/tmp/agent-canvas-review-qa";
      mkdirSync(out, { recursive: true });
      writeFileSync(
        `${out}/performance.json`,
        JSON.stringify(
          {
            readyMs,
            ...metrics,
            workload: {
              historyMessages: 400,
              historyCharacters: events.reduce(
                (sum, item) =>
                  sum + (item.event.type === "message_chunk" ? item.event.text.length : 0),
                0,
              ),
              diffLines: 24000,
              draftCharacters: 75000,
              streamDeltas: 1600,
              streamRatePerSecond: 400,
            },
            budgets: {
              readyMs: 10000,
              frameP95Ms: 50,
              inputP95Ms: 75,
              streamP95Ms: 150,
              sidebarRenders: 1,
            },
          },
          null,
          2,
        ),
      );
      await page.screenshot({ path: `${out}/performance.png`, animations: "disabled" });
      expect(errors).toEqual([]);
      expect(readyMs).toBeLessThan(10000);
      expect(metrics.frameP95Ms).toBeLessThan(50);
      expect(metrics.inputP95Ms).toBeLessThan(75);
      expect(metrics.streamP95Ms).toBeLessThan(150);
      expect(metrics.sidebarRenders).toBe(1);
      expect(await input.textContent()).toContain("Typing remains responsive");
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  60000,
);
