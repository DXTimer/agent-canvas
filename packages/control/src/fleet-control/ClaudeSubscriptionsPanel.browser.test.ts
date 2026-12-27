import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import type { ClaudeSubscriptionsAction, ClaudeSubscriptionsState } from "@agent-canvas/shared";
import { buildBrowserFixtureAssets } from "./browser-fixture-build";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "subscription settings keep mutations host-scoped and handle capped accounts",
  async () => {
    const { script, css } = await buildBrowserFixtureAssets(
      `${import.meta.dir}/claude-subscriptions.browser-fixture.tsx`,
    );
    const state = (hostId: string): ClaudeSubscriptionsState => ({
      protocolVersion: 1,
      hostId,
      automatic: false,
      threshold: 100,
      phase: "waiting_for_reset",
      message:
        "All saved accounts are at a usage limit. Keeping the current login and waiting for a reset.",
      nextResetAt: "2026-10-01T02:10:00+07:00",
      accounts: ["a", "b"].map((id, i) => ({
        id: id.repeat(32),
        email: `${hostId}-${id}@example.test`,
        label: `${hostId}-${id}@example.test`,
        organizationId: id.repeat(32),
        subscriptionType: "max",
        enabled: true,
        active: i === 0,
        status: "limited",
        checkedAt: new Date().toISOString(),
        windows: [
          {
            id: "five_hour",
            label: "Five hours",
            usedPercent: i ? 23 : 100,
            resetsAt: "2026-10-01T02:10:00+07:00",
          },
          {
            id: "seven_day",
            label: "Weekly",
            usedPercent: i ? 100 : 41,
            resetsAt: "2026-10-01T19:00:00+07:00",
          },
        ],
      })),
    });
    const states = { mini: state("mini"), local: state("local") };
    const mutations: { host: string; action: ClaudeSubscriptionsAction }[] = [];
    let release: (() => void) | undefined;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/fixture.js")
          return new Response(script, { headers: { "content-type": "text/javascript" } });
        if (url.pathname === "/fixture.css")
          return new Response(css, { headers: { "content-type": "text/css" } });
        if (url.pathname === "/api/claude-subscriptions") {
          const host = url.searchParams.get("hostId") as keyof typeof states;
          expect(host in states).toBe(true);
          const value = states[host];
          if (request.method === "POST") {
            const action = (await request.json()) as ClaudeSubscriptionsAction;
            mutations.push({ host, action });
            if (action.action === "configure") {
              value.automatic = action.automatic;
              value.threshold = action.threshold;
            }
            if (action.action === "remove")
              value.accounts = value.accounts.filter((a) => a.id !== action.accountId);
            if (action.action === "refresh")
              await new Promise<void>((resolve) => {
                release = resolve;
              });
          }
          return Response.json(value);
        }
        return new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      const page = await browser.newPage({ viewport: { width: 1100, height: 1200 } });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${server.port}`);
      await page.getByText("Waiting for subscription quota", { exact: true }).waitFor();
      expect(mutations).toHaveLength(0);
      expect(
        await page
          .getByRole("button", { name: "Use mini-b@example.test", exact: true })
          .isDisabled(),
      ).toBe(true);
      await page
        .getByRole("switch", { name: "Switch accounts automatically", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Save current login", exact: true })
        .waitFor({ state: "visible" });
      expect(mutations[0]).toEqual({
        host: "mini",
        action: { action: "configure", automatic: true, threshold: 100 },
      });
      await page
        .getByRole("switch", { name: "Switch accounts automatically", exact: true, checked: true })
        .waitFor();
      await page.screenshot({ path: "/tmp/agent-canvas-claude-subscriptions.png", fullPage: true });
      await page.getByRole("button", { name: "Remove mini-b@example.test", exact: true }).click();
      expect(mutations).toHaveLength(1);
      await page.getByRole("button", { name: "Keep login", exact: true }).click();
      const pendingRefresh = page.waitForRequest(
        (r) => r.method() === "POST" && r.postData()?.includes('"refresh"') === true,
      );
      await page.getByRole("button", { name: "Refresh usage", exact: true }).click();
      await pendingRefresh;
      await page.getByRole("combobox", { name: "Subscription host", exact: true }).click();
      await page.getByRole("option", { name: "MacBook Pro", exact: true }).click();
      await page.getByText("local-a@example.test", { exact: true }).waitFor();
      release?.();
      await page.waitForTimeout(100);
      expect(await page.getByText("mini-a@example.test", { exact: true }).count()).toBe(0);
      await page.getByRole("button", { name: "Save current login", exact: true }).click();
      await page.waitForTimeout(100);
      expect(mutations.at(-1)).toEqual({
        host: "local",
        action: { action: "capture", source: "native" },
      });
      await page.getByRole("combobox", { name: "Subscription host", exact: true }).click();
      await page.getByRole("option", { name: "Old host", exact: true }).click();
      await page.getByText("Host update required", { exact: true }).waitFor();
      expect(
        await page.getByRole("button", { name: "Save current login", exact: true }).count(),
      ).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      release?.();
      await browser.close();
      server.stop(true);
    }
  },
  30_000,
);
