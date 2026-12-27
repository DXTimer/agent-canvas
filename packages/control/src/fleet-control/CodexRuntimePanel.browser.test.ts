import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import type { CodexRuntimeAction, CodexRuntimeState } from "@agent-canvas/shared";
import { buildBrowserFixtureAssets } from "./browser-fixture-build";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "Codex host rows handle setup, device login, failures, versions and older daemons",
  async () => {
    const { script, css } = await buildBrowserFixtureAssets(
      `${import.meta.dir}/codex-runtime.browser-fixture.tsx`,
    );
    const state = (id: string): CodexRuntimeState => ({
      hostId: id,
      installations: [],
      settings: { automaticUpdates: true },
      running: [],
      jobs: [],
      account: "signed_out",
    });
    const states = { local: state("local"), mini: state("mini") };
    const actions: { host: string; action: CodexRuntimeAction }[] = [];
    let failSetup = true;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/fixture.js")
          return new Response(script, { headers: { "content-type": "text/javascript" } });
        if (url.pathname === "/fixture.css")
          return new Response(css, { headers: { "content-type": "text/css" } });
        if (url.pathname === "/api/codex-runtime") {
          const host = url.searchParams.get("hostId") as keyof typeof states;
          if (!states[host]) throw new Error("Unsupported host was queried.");
          const value = states[host];
          if (request.method === "POST") {
            const action = (await request.json()) as CodexRuntimeAction;
            actions.push({ host, action });
            const at = new Date().toISOString();
            if (action.action === "setup") {
              if (failSetup) {
                failSetup = false;
                value.jobs = [
                  {
                    id: "setup-failure",
                    action: "setup",
                    state: "failed",
                    stage: "Could not install",
                    error: "Integrity check failed; retry.",
                    createdAt: at,
                    updatedAt: at,
                  },
                ];
              } else {
                value.selected = {
                  id: "a".repeat(24),
                  source: "managed",
                  executable: "/daemon/provider-runtimes/codex/releases/0.160.0/bin/codex",
                  version: "0.160.0",
                  fingerprint: "new",
                  generation: "new",
                };
                value.installations = [{ ...value.selected, usable: true }];
                value.running = [
                  {
                    id: "old-process",
                    sessionId: "existing-chat",
                    startedAt: at,
                    runtime: { ...value.selected, version: "0.159.0", generation: "old" },
                  },
                ];
                value.jobs = [];
              }
            }
            if (action.action === "login")
              value.jobs = [
                {
                  id: "login",
                  action: "login",
                  state: "running",
                  stage: "Finish signing in with Codex",
                  createdAt: at,
                  updatedAt: at,
                  login: {
                    url: "https://auth.openai.com/device",
                    code: action.deviceCode ? "TEST-CODE" : undefined,
                  },
                },
              ];
            if (action.action === "cancel") value.jobs = [];
            if (action.action === "configure" && action.automaticUpdates !== undefined)
              value.settings.automaticUpdates = action.automaticUpdates;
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
      const page = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.port}`);
      await page.getByRole("button", { name: "Set up Codex", exact: true }).first().waitFor();
      expect(
        await page
          .getByText("Update Agent Canvas on Old host to set up and manage Codex here.")
          .count(),
      ).toBe(1);
      expect(actions).toHaveLength(0);
      await page.getByRole("button", { name: "Set up Codex", exact: true }).first().click();
      await page.getByText("Integrity check failed; retry.").waitFor();
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await page
        .getByText("Installed 0.160.0 · Managed by Agent Canvas · Running 0.159.0", { exact: true })
        .waitFor();
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.getByRole("button", { name: "Continue sign-in", exact: true }).waitFor();
      expect(actions.at(-1)).toEqual({
        host: "local",
        action: { action: "login", deviceCode: false },
      });
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await page.getByRole("button", { name: "Set up Codex", exact: true }).click();
      await page.getByRole("button", { name: "Sign in", exact: true }).nth(1).waitFor();
      await page.getByRole("button", { name: "Sign in", exact: true }).last().click();
      await page.getByText("Device code: TEST-CODE", { exact: true }).waitFor();
      expect(actions.at(-1)).toEqual({
        host: "mini",
        action: { action: "login", deviceCode: true },
      });
      await page.getByRole("button", { name: "Advanced", exact: true }).first().click();
      await page.getByRole("switch", { name: "Update Codex automatically", exact: true }).click();
      expect(actions.at(-1)).toEqual({
        host: "local",
        action: { action: "configure", automaticUpdates: false },
      });
      expect(errors).toEqual([]);
      await page.screenshot({
        path: "/tmp/agent-canvas-codex-runtime-settings.png",
        fullPage: true,
      });
    } finally {
      await browser.close();
      server.stop(true);
    }
  },
  60000,
);
