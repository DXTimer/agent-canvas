import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildBrowserFixtureAssets } from "../fleet-control/browser-fixture-build";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test.skipIf(!existsSync(chrome))(
  "Maestro drops older history after archive, return, and Fresh Chat selection changes",
  async () => {
    const assets = await buildBrowserFixtureAssets(
      `${import.meta.dir}/maestro-history.browser-fixture.tsx`,
    );
    let active = "chat-a";
    let started = () => {};
    let release = () => {};
    let requestStarted = Promise.resolve();
    let held = Promise.resolve();
    let stale = "";
    let deliveries = 0;
    const holdPage = (text: string) => {
      stale = text;
      requestStarted = new Promise<void>((resolve) => (started = resolve));
      held = new Promise<void>((resolve) => (release = resolve));
    };
    const conversation = (id: string, state: string) => ({
      sessionId: id,
      state,
      providerKind: "codex-cli",
      createdAt: "2026-10-05T00:00:00Z",
      configuration: { providerInstanceId: "codex-app-server", model: "gpt-6.1-sol" },
    });
    const history = (id: string, text: string, older = false) => ({
      protocolVersion: 1,
      events: [
        {
          sequence: older ? 1 : 10,
          firstSequence: older ? 1 : 10,
          event: {
            type: "message_chunk",
            sessionId: id,
            providerKind: "codex-cli",
            timestamp: "2026-10-05T00:00:00Z",
            turnId: `${id}-${older ? "older" : "current"}`,
            itemId: `${id}-${older ? "older" : "current"}`,
            role: "assistant",
            contentMode: "snapshot",
            text,
          },
        },
      ],
      lastSequence: 10,
      beforeSequence: older ? 1 : 10,
      hasMore: !older,
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/test/hold") {
          holdPage(url.searchParams.get("text")!);
          return Response.json({});
        }
        if (url.pathname === "/test/started") {
          await requestStarted;
          return Response.json({});
        }
        if (url.pathname === "/test/release") {
          release();
          return Response.json({});
        }
        if (url.pathname === "/test/valid") {
          stale = "";
          return Response.json({});
        }
        if (url.pathname === "/test/status") return Response.json({ deliveries });
        if (url.pathname === "/fixture.js")
          return new Response(assets.script, { headers: { "Content-Type": "text/javascript" } });
        if (url.pathname === "/fixture.css")
          return new Response(assets.css, { headers: { "Content-Type": "text/css" } });
        if (url.pathname === "/api/maestro/chat") {
          active = "chat-c";
          return Response.json(conversation(active, "active"));
        }
        if (url.pathname === "/api/maestro")
          return Response.json({
            conversation: conversation(active, "active"),
            archives: [conversation("chat-b", "archived")],
            objectives: [],
            operations: [],
          });
        const match = url.pathname.match(/^\/api\/sessions\/([^/]+)\/conversation\/history$/);
        if (match) {
          if (url.searchParams.has("beforeSequence")) {
            const text = stale || "VALID OLDER chat-c";
            const wait = held;
            started?.();
            if (wait) await wait;
            deliveries++;
            return Response.json(history(match[1]!, text, true));
          }
          return Response.json(history(match[1]!, `CURRENT ${match[1]}`));
        }
        if (url.pathname.endsWith("/provider-requests")) return Response.json({ requests: [] });
        if (url.pathname.endsWith("/conversation"))
          return Response.json({
            protocolVersion: 1,
            catalog: { models: [], commands: [], skills: [], configOptions: [], capabilities: {} },
            submissions: [],
            operations: [],
          });
        if (url.pathname.startsWith("/api/"))
          return Response.json({
            events: [],
            entries: [],
            requests: [],
            instances: [],
            lastSequence: 0,
            hasMore: false,
          });
        return new Response(
          '<html><head><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "Content-Type": "text/html" } },
        );
      },
    });
    const driverRoot = mkdtempSync(join(tmpdir(), "maestro-history-"));
    const driverReport = join(driverRoot, "report.json");
    // Run Playwright under Node; Bun only serves the isolated API fixture.
    try {
      await promisify(execFile)(
        "node",
        [
          "--input-type=module",
          "--eval",
          `
          import { chromium } from "playwright-core";
          import { strict as assert } from "node:assert";
          import { writeFileSync } from "node:fs";
          const report = value => writeFileSync(process.env.CANVAS_TEST_REPORT, JSON.stringify(value));
          process.once("uncaughtException", error => { report({error:String(error), stack:error.stack}); process.exit(1); });
          process.once("unhandledRejection", error => { report({error:String(error), stack:error.stack}); process.exit(1); });
          const origin = process.env.CANVAS_TEST_ORIGIN;
          const browser = await chromium.launch({
            headless: true, timeout: 10_000,
            executablePath: process.env.CANVAS_TEST_CHROME,
          });
          process.once("SIGTERM", async () => { await browser.close(); process.exit(1); });
          const errors = [];
          const page = await browser.newPage();
          try {
            page.setDefaultTimeout(10_000);
            page.on("pageerror", error => errors.push(error.message));
            page.on("console", message => { if(message.type() === "error") errors.push(message.text()); });
            await page.addInitScript(() => {
              const original = window.fetch;
              window.fetch = (input, init) => {
                const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
                return original(url.pathname.startsWith("/api/") ? location.origin + url.pathname + url.search : input, init);
              };
            });
            const control = path => fetch(origin + path).then(response => response.json());
            const loadOlder = () => page.getByRole("button", {name:"Load earlier messages", exact:true}).click();
            const settled = async count => {
              for (let i=0; i<100; i++) {
                if ((await control("/test/status")).deliveries === count) break;
                await page.waitForTimeout(10);
              }
              assert.equal((await control("/test/status")).deliveries, count);
              await page.waitForTimeout(100);
            };
            await page.goto(origin);
            await page.getByText("CURRENT chat-a", {exact:true}).waitFor();
            await control("/test/hold?text=STALE%20ARCHIVE%20PAGE");
            await loadOlder();
            await control("/test/started");
            await page.getByRole("button", {name:/^Archived/}).click();
            await page.getByText("CURRENT chat-b", {exact:true}).waitFor();
            await control("/test/release");
            await settled(1);
            assert.equal(await page.getByText("STALE ARCHIVE PAGE", {exact:true}).count(),0);
            await page.getByRole("button", {name:"Active chat", exact:true}).click();
            await page.getByText("CURRENT chat-a", {exact:true}).waitFor();
            await control("/test/hold?text=STALE%20RETURN%20PAGE");
            await loadOlder();
            await control("/test/started");
            await page.getByRole("button", {name:/^Archived/}).click();
            await page.getByText("CURRENT chat-b", {exact:true}).waitFor();
            await page.getByRole("button", {name:"Active chat", exact:true}).click();
            await page.getByText("CURRENT chat-a", {exact:true}).waitFor();
            await control("/test/release");
            await settled(2);
            assert.equal(await page.getByText("STALE RETURN PAGE", {exact:true}).count(),0);
            await control("/test/hold?text=STALE%20FRESH%20CHAT%20PAGE");
            await loadOlder();
            await control("/test/started");
            await page.getByRole("button", {name:"Fresh Chat", exact:true}).click();
            await page.getByText("CURRENT chat-c", {exact:true}).waitFor();
            await control("/test/release");
            await settled(3);
            assert.equal(await page.getByText("STALE FRESH CHAT PAGE", {exact:true}).count(),0);
            await control("/test/valid");
            await loadOlder();
            await page.getByText("VALID OLDER chat-c", {exact:true}).waitFor();
            report({success:true, browser:browser.version()});
          } catch(error) {
            report({error:String(error), errors, body:await page.locator("body").innerText()});
            process.exitCode=1;
          } finally { await browser.close(); }
        `,
        ],
        {
          env: {
            ...process.env,
            CANVAS_TEST_CHROME: chrome,
            CANVAS_TEST_REPORT: driverReport,
            CANVAS_TEST_ORIGIN: `http://127.0.0.1:${server.port}`,
          },
          timeout: 45_000,
        },
      );
      const report = JSON.parse(readFileSync(driverReport, "utf8"));
      expect(report.success).toBe(true);
      console.log(`History regression passed in Chrome ${report.browser}`);
    } catch (error) {
      if (existsSync(driverReport))
        throw new Error(readFileSync(driverReport, "utf8"), { cause: error });
      throw error;
    } finally {
      rmSync(driverRoot, { recursive: true, force: true });
      release();
      server.stop(true);
    }
  },
  60_000,
);
