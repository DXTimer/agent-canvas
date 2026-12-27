import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const connection = {
  id: "conn-notion",
  kind: "notion",
  label: "Product Notion",
  connectorHostId: "host-1",
  status: "active",
  config: {},
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
};
const broken = {
  ...connection,
  id: "conn-linear",
  kind: "linear",
  label: "Team Linear",
  status: "error",
};
const sources = [
  {
    id: "src-roadmap",
    connectionId: "conn-notion",
    providerItemId: "page-1",
    kind: "notion-page",
    title: "Roadmap",
    state: "stale",
    currentRevisionId: "rev-2",
    lastSeenAt: new Date(Date.now() - 3_600_000).toISOString(),
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-09-01T00:00:00Z",
  },
  {
    id: "src-notes",
    connectionId: "conn-notion",
    providerItemId: "page-2",
    kind: "notion-page",
    title: "Meeting notes",
    state: "ready_on_main",
    currentRevisionId: "rev-9",
    lastSeenAt: new Date().toISOString(),
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-09-01T00:00:00Z",
  },
];
const revision = (id: string, capturedAt: string) => ({
  id,
  sourceItemId: "src-roadmap",
  contentHash: "deadbeefcafebabe",
  contentManifest: [{ path: "page.md" }],
  sensitivity: "internal",
  trustLevel: "trusted_source",
  metadata: {},
  capturedAt,
});

test.skipIf(!existsSync(chrome))(
  "Sources is a list, then a source page; the open source survives a reload",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/sources.browser-fixture.tsx`],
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
        if (url.pathname === "/api/data-connections") return Response.json([connection, broken]);
        if (url.pathname === "/api/data-sources") return Response.json(sources);
        if (url.pathname === "/api/canvases")
          return Response.json([
            { id: "canvas-1", title: "Planning", createdAt: "", updatedAt: "" },
          ]);
        if (url.pathname.endsWith("/revisions"))
          return Response.json([
            revision("rev-2", new Date().toISOString()),
            revision("rev-1", "2026-09-01T00:00:00Z"),
          ]);
        if (url.pathname.endsWith("/origins")) return Response.json([]);
        if (url.pathname.endsWith("/delete-preview"))
          return Response.json({
            sourceItemId: "src-roadmap",
            objectIds: ["obj-1"],
            presentationIds: ["pres-1"],
            canvasIds: ["canvas-1"],
            relationIds: [],
          });
        if (url.pathname.startsWith("/api/source-revisions/"))
          return Response.json({ error: "no preview" }, { status: 404 });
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
      await page.goto(`http://127.0.0.1:${server.port}/?view=sources`);

      // Rows say what a source is in words; no Refresh, no Connections tab.
      await page.getByText("Roadmap", { exact: true }).waitFor();
      expect(await page.getByText("notion-page").count()).toBe(0);
      expect(await page.getByRole("button", { name: "Refresh" }).count()).toBe(0);
      expect(await page.getByRole("tab", { name: "Connections" }).count()).toBe(0);

      // A broken connection points to Settings instead of a tab.
      await page.getByText("Team Linear needs fixing", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Fix in Settings", exact: true }).click();
      expect(
        await page.locator("[data-opened-settings]").getAttribute("data-opened-settings"),
      ).toBe("connections");

      // The attention count filters the list.
      await page.getByRole("button", { name: /1 need attention/ }).click();
      await page.getByText("Meeting notes", { exact: true }).waitFor({ state: "detached" });

      // Opening a source puts it in the URL; its page has no ids or hashes.
      await page.getByText("Roadmap", { exact: true }).click();
      const sourcePage = page.locator("[data-source-page]");
      await sourcePage.getByRole("button", { name: "Update from source", exact: true }).waitFor();
      await sourcePage.getByText("Trusted source", { exact: true }).waitFor();
      expect(new URL(page.url()).searchParams.get("sourceId")).toBe("src-roadmap");
      const text = await sourcePage.innerText();
      expect(text).not.toContain("src-roadmap");
      expect(text).not.toContain("rev-2");
      expect(text).not.toContain("deadbeef");

      // Details hold versions in words, and where it's placed by canvas name.
      await sourcePage.getByRole("button", { name: "Details", exact: true }).click();
      await sourcePage.getByText("Current version", { exact: true }).waitFor();
      expect(await sourcePage.innerText()).toContain("On canvases\nPlanning");

      await page.reload();
      await page.locator("[data-source-page]").getByText("Roadmap").first().waitFor();
      expect(await page.getByText("Something went wrong").count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      server.stop(true);
    }
  },
  30_000,
);
