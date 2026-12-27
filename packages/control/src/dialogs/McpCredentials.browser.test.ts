import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";
import type { LibraryMcpDefinitionRequest } from "@agent-canvas/shared";
import { validateMcpDefinitionRequest } from "../../../daemon/src/library/mcp-definition-requests";
import { materializeMcpDefinition } from "../../../daemon/src/library/mcp-definitions";

// Real browser contracts with fixture metadata. Provider/harness acceptance is a separate live script.
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "MCP credential search binds before saving, preserves Bearer, and works in a narrow catalog",
  async () => {
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, "mcp-credentials.browser-fixture.tsx")],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": '"production"' },
    });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const script = build.outputs.find((item) => item.path.endsWith(".js"))!;
    const css = (
      await Promise.all(
        build.outputs.filter((item) => item.path.endsWith(".css")).map((item) => item.text()),
      )
    ).join("\n");
    const scope = {
      connection: "default",
      projectId: "tools-project",
      environment: "prod",
      path: "/",
    };
    const reference = { ...scope, key: "LINEAR_API_KEY" };
    const otherScope = {
      connection: "team",
      projectId: "another-project",
      environment: "dev",
      path: "/tools",
    };
    let deny = false;
    let savedDefinition: LibraryMcpDefinitionRequest | undefined;
    let materializedHeaders: Record<string, string> | undefined;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/fixture.js")
          return new Response(script, { headers: { "content-type": "text/javascript" } });
        if (url.pathname === "/fixture.css")
          return new Response(css, { headers: { "content-type": "text/css" } });
        if (url.pathname === "/api/secrets/access/catalog")
          return Response.json({ scopes: [scope, otherScope], references: [] });
        if (url.pathname === "/api/secrets/access/keys")
          return deny
            ? new Response(null, { status: 403 })
            : Response.json(
                url.searchParams.get("projectId") === otherScope.projectId
                  ? [{ ...otherScope, key: "SLACK_API_KEY" }]
                  : [reference, { ...scope, key: "GITHUB_TOKEN" }],
              );
        if (
          url.pathname === "/api/library/mcp-definitions/linear-server" &&
          request.method === "PATCH"
        ) {
          savedDefinition = (await request.json()) as LibraryMcpDefinitionRequest;
          const definition = validateMcpDefinitionRequest(savedDefinition);
          const config = await materializeMcpDefinition(definition, "claude", async (ref) => {
            expect(ref).toEqual(reference);
            return "synthetic-linear-key";
          });
          materializedHeaders = config.headers;
          return Response.json({ library: { mcps: [{ id: definition.id, definition }] } });
        }
        return new Response(
          '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 600, height: 1100 } });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.port}`);
      const picker = page.getByRole("combobox", { name: "Linear API key", exact: true });
      await picker.fill("SLACK");
      await page.getByRole("option", { name: "SLACK_API_KEY", exact: true }).waitFor();
      await picker.fill("LINEAR");
      await page.getByRole("option", { name: "LINEAR_API_KEY", exact: true }).click();
      await page.getByRole("button", { name: "Save MCP", exact: true }).click();
      const request = JSON.parse(
        (await page.getByTestId("mcp-fixture").getAttribute("data-saved-request"))!,
      );
      expect(request.headers.Authorization).toBe(
        "Bearer {{agent-canvas-secret:header%3AAuthorization}}",
      );
      expect(request.secretReferences).toEqual({ "header:Authorization": reference });
      const screenshotDir = process.env.AGENT_CANVAS_MCP_SCREENSHOT_DIR;
      if (screenshotDir) {
        await mkdir(screenshotDir, { recursive: true });
        await page.screenshot({ path: join(screenshotDir, "mcp-editor.png"), fullPage: true });
        await page.setViewportSize({ width: 360, height: 900 });
        await page.screenshot({
          path: join(screenshotDir, "mcp-editor-narrow.png"),
          fullPage: true,
        });
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        ).toBe(true);
      }
      expect(await page.getByRole("textbox", { name: "Headers name 1", exact: true }).count()).toBe(
        0,
      );
      expect(
        await page
          .getByRole("textbox", { name: "Authorization value prefix", exact: true })
          .count(),
      ).toBe(0);
      expect(await page.getByRole("combobox", { name: /location/ }).count()).toBe(0);
      await page.getByRole("button", { name: "Show credential catalog", exact: true }).click();
      await page.getByRole("textbox", { name: "Search saved keys", exact: true }).fill("LINEAR");
      await page.getByRole("listitem").filter({ hasText: "LINEAR_API_KEY" }).waitFor();
      expect(await page.getByRole("listitem").count()).toBe(1);
      await page.setViewportSize({ width: 360, height: 900 });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      if (screenshotDir)
        await page.screenshot({
          path: join(screenshotDir, "credential-catalog-narrow.png"),
          fullPage: true,
        });
      deny = true;
      await page.getByRole("button", { name: "Refresh keys", exact: true }).click();
      await page.getByRole("alert").filter({ hasText: "Saved keys could not be loaded" }).waitFor();
      expect(await page.getByText("No keys were found in this location.").count()).toBe(0);
      deny = false;
      await page.goto(`http://127.0.0.1:${server.port}/?detail`);
      const useInSession = page.getByRole("button", { name: "Use in session", exact: true });
      expect(await useInSession.isDisabled()).toBe(true);
      expect(await page.getByRole("button", { name: "Needs", exact: true }).count()).toBe(0);
      expect(await page.getByRole("combobox", { name: "Set a secret", exact: true }).count()).toBe(
        0,
      );
      await page.getByRole("combobox", { name: "Linear API key", exact: true }).fill("LINEAR");
      await page.getByRole("option", { name: "LINEAR_API_KEY", exact: true }).click();
      await page.getByRole("button", { name: "Save authentication", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "Saved for new sessions." }).waitFor();
      expect(await useInSession.isDisabled()).toBe(false);
      expect(savedDefinition?.secretReferences).toEqual({
        "header:Authorization": reference,
        "claude:env:LINEAR_API_KEY": reference,
      });
      expect(materializedHeaders?.Authorization).toBe("Bearer synthetic-linear-key");
      expect(
        await page
          .getByRole("textbox", { name: /project ID|value prefix|connection|folder/ })
          .count(),
      ).toBe(0);
      if (screenshotDir)
        await page.screenshot({
          path: join(screenshotDir, "linear-authentication-saved.png"),
          fullPage: true,
        });
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      server.stop(true);
    }
  },
  30_000,
);
