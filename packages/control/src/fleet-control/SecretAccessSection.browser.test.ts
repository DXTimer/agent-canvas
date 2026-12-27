import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import type { SecretAccessOperation } from "@agent-canvas/shared";

// Actual browser UI contracts with a fixture API, not provider or Touch ID acceptance.
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "fleet access defaults to Viewer and reviews enrollment/revocation in a narrow settings column",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [join(import.meta.dir, "secret-access.browser-fixture.tsx")],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": '"production"' },
    });
    if (!bundle.success) throw new Error(bundle.logs.join("\n"));
    const script = bundle.outputs.find((output) => output.path.endsWith(".js"))!;
    const css = (
      await Promise.all(
        bundle.outputs
          .filter((output) => output.path.endsWith(".css"))
          .map((output) => output.text()),
      )
    ).join("\n");
    const operations: SecretAccessOperation[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/fixture.js")
          return new Response(script, { headers: { "content-type": "text/javascript" } });
        if (path === "/fixture.css")
          return new Response(css, { headers: { "content-type": "text/css" } });
        if (path === "/api/secrets/access")
          return Response.json({
            operatorConfigured: true,
            authorizationBoundary: "project",
            projects: [{ id: "dev-project", name: "Sample development", purpose: "development" }],
            hosts: [
              {
                hostId: "ready",
                name: "Enrolled host",
                identityId: "identity",
                status: { configured: true, authentication: "authenticated", proxy: "running" },
              },
              { hostId: "new", name: "New host", status: { configured: false } },
            ],
          });
        if (path === "/api/secrets/access/projects/dev-project")
          return Response.json({
            projectId: "dev-project",
            checkedAt: new Date().toISOString(),
            authorizationBoundary: "project",
            hosts: [
              { hostId: "ready", identityId: "identity", roles: ["viewer"] },
              { hostId: "new", roles: [] },
            ],
          });
        if (path === "/api/secrets/access/identities")
          return Response.json([{ identityId: "identity", name: "Shared development" }]);
        if (path.endsWith("/proposals") && request.method === "POST") {
          const operation = (await request.json()) as SecretAccessOperation;
          operations.push(operation);
          return Response.json({
            id: `proposal-${operations.length}`,
            operation,
            hostName: operation.hostId === "new" ? "New host" : "Enrolled host",
            expiresAt: new Date(Date.now() + 300000).toISOString(),
            authorizationBoundary: "project",
            identityId: operation.kind === "enroll" ? operation.reuseIdentityId : "identity",
            affectedHosts: [{ hostId: "ready", name: "Enrolled host" }],
            ...(operation.kind === "enroll" && operation.reuseIdentityId
              ? {
                  inheritedAccess: {
                    identityId: "identity",
                    name: "Shared development",
                    projects: [
                      { projectId: "dev-project", name: "Sample development", roles: ["viewer"] },
                    ],
                  },
                }
              : {}),
          });
        }
        return new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const output = await mkdtemp(join(tmpdir(), "ac-secret-access-browser-"));
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 780, height: 1200 } });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.port}`);
      await page
        .getByRole("list", { name: "Host readiness" })
        .getByText("Enrolled host", { exact: true })
        .waitFor();
      await page.getByRole("combobox", { name: "Host to manage", exact: true }).click();
      await page.getByRole("option", { name: "Enrolled host", exact: true }).click();
      await page.getByRole("combobox", { name: "Whole Infisical project", exact: true }).click();
      await page
        .getByRole("option", { name: "Sample development · development", exact: true })
        .click();
      await page.getByRole("button", { name: "Check project permissions", exact: true }).click();
      await page
        .getByRole("list", { name: "Project permissions", exact: true })
        .getByText("viewer", { exact: true })
        .waitFor();
      await page.getByLabel("Shared reference key", { exact: true }).fill("API_KEY");
      await page.getByRole("button", { name: "Include reference", exact: true }).click();
      await page
        .getByRole("list", { name: "References to share", exact: true })
        .getByText("API_KEY", { exact: true })
        .waitFor();
      await page.getByRole("button", { name: "Review project access", exact: true }).click();
      await page.getByText("Confirm grant · Enrolled host", { exact: true }).waitFor();
      await page
        .getByRole("list", { name: "Reviewed shared references", exact: true })
        .getByText("API_KEY", { exact: true })
        .waitFor();
      expect(operations[0]).toEqual({
        kind: "grant",
        connection: "default",
        hostId: "ready",
        projectId: "dev-project",
        role: "viewer",
        references: [
          {
            connection: "default",
            projectId: "dev-project",
            environment: "dev",
            path: "/",
            key: "API_KEY",
          },
        ],
      });
      expect(
        await page.getByRole("button", { name: "Approve fleet access with Touch ID" }).isDisabled(),
      ).toBe(true);
      await page.getByRole("button", { name: "Cancel review", exact: true }).click();
      expect(new URL(page.url()).searchParams.has("secretAccessRequestId")).toBe(false);
      await page.getByRole("button", { name: "Review revocation", exact: true }).click();
      await page.getByText("Confirm revoke · Enrolled host", { exact: true }).waitFor();
      expect(operations[1].kind).toBe("revoke");
      await page.getByRole("button", { name: "Cancel review", exact: true }).click();
      await page.getByRole("combobox", { name: "Host to manage", exact: true }).click();
      await page.getByRole("option", { name: "New host", exact: true }).click();
      expect(
        await page
          .getByRole("button", { name: "Review host enrollment", exact: true })
          .isDisabled(),
      ).toBe(true);
      await page.getByRole("button", { name: "Load reusable identities", exact: true }).click();
      await page.getByRole("combobox", { name: "Machine identity", exact: true }).click();
      await page
        .getByRole("option", { name: "Reuse Shared development · identity", exact: true })
        .click();
      await page.getByRole("button", { name: "Review host enrollment", exact: true }).click();
      await page.getByText("Confirm enroll · New host", { exact: true }).waitFor();
      expect(operations[2]).toEqual({
        kind: "enroll",
        connection: "default",
        hostId: "new",
        reuseIdentityId: "identity",
      });
      await page
        .getByRole("list", {
          name: "Existing identity permissions inherited by this host",
          exact: true,
        })
        .getByText("Sample development", { exact: true })
        .waitFor();
      await page.getByRole("button", { name: "Cancel review", exact: true }).click();
      await page.getByRole("combobox", { name: "Machine identity", exact: true }).click();
      await page
        .getByRole("option", { name: "Create a new identity (uses an identity slot)", exact: true })
        .click();
      await page.getByRole("button", { name: "Review host enrollment", exact: true }).click();
      expect(operations[3]).toEqual({ kind: "enroll", connection: "default", hostId: "new" });
      for (const width of [780, 390]) {
        await page.setViewportSize({ width, height: 1200 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        await page.screenshot({ path: join(output, `${width}.png`), fullPage: true });
      }
      expect(errors).toEqual([]);
      if (process.env.AGENT_CANVAS_KEEP_UI_EVIDENCE === "1") console.log(`UI evidence: ${output}`);
      else await rm(output, { recursive: true, force: true });
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  60000,
);
