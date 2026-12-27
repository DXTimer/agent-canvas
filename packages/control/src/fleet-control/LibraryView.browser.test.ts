import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { seedSkills } from "../data/library-skill-seeds";
import { mergeSkillCatalog } from "../../../daemon/src/library/skill-catalog";

type LibraryWindow = Window & {
  libraryHarness: { skills: ReturnType<typeof seedSkills>; bump: () => void };
};

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test.skipIf(!existsSync(chrome))(
  "Library tabs and items survive a reload, and items open as pages that lead to a session",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/library.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: {
        "process.env.NODE_ENV": JSON.stringify("production"),
        "import.meta.env": JSON.stringify({ DEV: false }),
      },
    });
    expect(bundle.success).toBe(true);
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/fixture.js" || url.pathname === "/fixture.css")
          return new Response(
            bundle.outputs.find((output) =>
              output.path.endsWith(url.pathname.endsWith("js") ? ".js" : ".css"),
            ),
            {
              headers: {
                "content-type": url.pathname.endsWith("js") ? "text/javascript" : "text/css",
              },
            },
          );
        if (url.pathname.startsWith("/api/"))
          return Response.json({ error: "Unexpected request" }, { status: 404 });
        return new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      page.setDefaultTimeout(5000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.port}/?view=library`);

      // Three tabs; Setups and Plugins remain behind More.
      // Astryx tabs are a labelled navigation of buttons, the current one aria-current.
      const tabs = page.getByRole("navigation", { name: "Library sections" });
      await tabs.getByRole("button", { name: /Skills/ }).waitFor();
      expect(await tabs.getByRole("button").count()).toBe(3);
      expect(await tabs.getByRole("button", { name: /Bundles|Setups|Plugins/ }).count()).toBe(0);
      expect(await page.getByRole("button", { name: "Refresh inventory" }).count()).toBe(0);

      const base = seedSkills()[0];
      const copies = ["main", "worktree-a", "worktree-b"].map((project) => ({
        ...base,
        catalogId: `placement:${project}`,
        nodes: { "mac-mini-01": { state: "synced" as const, ver: base.version } },
        variants: [
          {
            ...base.variants[0],
            id: `variant:${project}`,
            hostId: "mac-mini-01",
            scope: "project" as const,
            contextId: project,
            path: `/work/${project}/.claude/skills/code-review`,
          },
        ],
      }));
      const canonical = mergeSkillCatalog(copies);
      await page.evaluate((skills) => {
        const h = (window as unknown as LibraryWindow).libraryHarness;
        h.skills = skills;
        h.bump();
      }, canonical);
      await page
        .getByText("Claude · 3 projects · Studio Mac · 3 locations", { exact: true })
        .waitFor();
      expect(await page.getByText("code-review", { exact: true }).count()).toBe(1);
      await page.getByText("code-review", { exact: true }).click();
      const skillPage = page.locator('[data-library-skill-page="code-review"]');
      await skillPage.waitFor();
      expect(await skillPage.innerText()).toContain("Where it's available (3 places)");
      for (const copy of copies) {
        expect(await skillPage.innerText()).toContain(copy.variants[0].path);
        expect(await skillPage.innerText()).toContain(`${copy.variants[0].contextId} · Studio Mac`);
      }
      const translationRequest = page.waitForRequest((request) =>
        request.url().endsWith("/api/library/skills/code-review/translate"),
      );
      await skillPage.getByRole("button", { name: "More", exact: true }).click();
      await page.getByRole("menuitem", { name: "Translate for Codex" }).click();
      expect((await translationRequest).postDataJSON()).toMatchObject({
        harness: "codex",
        sourceVariantId: canonical[0].variants[0].id,
      });
      // The fixture rejects writes; the selected skill stays available to retry.
      await page.getByText("Something in the Library didn't work", { exact: true }).waitFor();
      expect(await skillPage.innerText()).toContain("Where it's available (3 places)");
      const selectedSkill = new URL(page.url()).searchParams.get("libraryItem");
      await page.evaluate(
        (skills) => {
          const h = (window as unknown as LibraryWindow).libraryHarness;
          h.skills = skills;
          h.bump();
        },
        mergeSkillCatalog(copies.slice(1)),
      );
      await skillPage.getByText("Where it's available (2 places)", { exact: true }).waitFor();
      expect(new URL(page.url()).searchParams.get("libraryItem")).toBe(selectedSkill);

      // Restore the normal fixture for the MCP and bundle journeys.
      await page.goto(`http://127.0.0.1:${server.port}/?view=library`);

      // An MCP row opens its page directly (no preview, no "Configure").
      await tabs.getByRole("button", { name: /MCP servers/ }).click();
      await page.getByText("github", { exact: true }).first().click();
      const mcpPage = page.locator("[data-library-mcp-page]");
      await mcpPage.waitFor();
      expect(new URL(page.url()).searchParams.get("libraryTab")).toBe("mcp");
      const item = new URL(page.url()).searchParams.get("libraryItem");
      expect(item).toBeTruthy();
      // Hosts by name, transport in words, no raw tokens.
      const pageText = await mcpPage.innerText();
      expect(pageText).toContain("Studio Mac");
      expect(pageText).not.toMatch(/\bstdio\b|registry only|mac-mini-01/);

      // A reload lands on the same tab and the same page.
      await page.reload();
      await page.locator("[data-library-mcp-page]").waitFor();
      expect(new URL(page.url()).searchParams.get("libraryItem")).toBe(item);
      expect(
        await tabs.getByRole("button", { name: /MCP servers/ }).getAttribute("aria-current"),
      ).toBe("page");

      // Moving to another tab and back keeps the item that was open.
      await tabs.getByRole("button", { name: /Presets/ }).click();
      await page.getByText("Review kit", { exact: true }).waitFor();
      await tabs.getByRole("button", { name: /MCP servers/ }).click();
      await page.locator("[data-library-mcp-page]").waitFor();

      // "Use in session" hands the server to the composer.
      await page.getByRole("button", { name: "Use in session", exact: true }).click();
      await page.locator("[data-composer-handoff]").waitFor();
      expect(await page.locator("[data-composer-handoff]").innerText()).toContain("github");

      // A bundle's page leads to a session with all of its items.
      await page.goto(`http://127.0.0.1:${server.port}/?view=library&libraryTab=presets`);
      await page.getByText("Review kit", { exact: true }).click();
      const bundlePage = page.locator('[data-library-bundle-page="bundle-review"]');
      await bundlePage.waitFor();
      await bundlePage.getByRole("button", { name: "Apply to a host…" }).waitFor();
      await bundlePage.getByRole("button", { name: "Use in session", exact: true }).click();
      await page.locator("[data-composer-handoff]").waitFor();
      expect(await page.locator("[data-composer-handoff]").innerText()).toContain("github");

      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  30000,
);
