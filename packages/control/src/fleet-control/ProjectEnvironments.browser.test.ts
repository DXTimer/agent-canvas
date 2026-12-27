import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import type {
  EnvironmentDocument,
  EnvironmentMutationInput,
  LibraryMcpDefinition,
} from "@agent-canvas/shared";

// Actual Chrome against fixture APIs: UI contracts, not provider or biometric acceptance.
const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "checkout environments and portable MCP references work at desktop and narrow widths",
  async () => {
    const ref = {
      connection: "default",
      projectId: "development-project",
      environment: "dev",
      path: "/",
      key: "API_KEY",
    };
    let document: EnvironmentDocument = {
      enrollment: { provider: null, scope: "local-clone" },
      checkout: {
        id: "checkout",
        projectId: "project",
        hostId: "local",
        path: "/workspace/project",
        branch: "main",
      },
      revision: "a".repeat(64),
      specification: {
        version: 1,
        environments: {
          development: {
            purpose: "development",
            targets: {
              app: {
                file: ".env",
                secrets: { API_KEY: ref },
                localOverrides: ".agent-canvas/local.env",
              },
            },
          },
          production: {
            purpose: "production",
            targets: {
              deploy: {
                secrets: {
                  API_KEY: { ...ref, projectId: "production-project", environment: "prod" },
                },
              },
            },
          },
        },
      },
      inventory: [],
    };
    let definition: LibraryMcpDefinition = {
      id: "mcp",
      name: "Test MCP",
      desc: "Test",
      transport: "http",
      source: "local",
      repo: null,
      version: "1",
      url: "https://example.test/mcp",
      args: [],
      env: [],
      headers: ["Authorization"],
      templates: { claude: '{"headers":{"Authorization":"Bearer {{agent-canvas-secret:token}}"}}' },
      secretRequirements: [{ id: "token", key: "Authorization", kind: "header" }],
      secretReferences: {},
      discoveredFrom: [],
      createdAt: "now",
      updatedAt: "now",
    };
    const mutations: EnvironmentMutationInput[] = [],
      referenceUpdates: unknown[] = [];
    let css = "";
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/fixture.js")
          return new Response(script, { headers: { "content-type": "text/javascript" } });
        if (path === "/fixture.css")
          return new Response(css, { headers: { "content-type": "text/css" } });
        if (path === "/fixture-definition") return Response.json(definition);
        if (path === "/api/secrets/access/references") return Response.json([ref]);
        if (path === "/api/human-control/status") return Response.json({ configured: false });
        if (path === "/api/project-environments") return Response.json([document.checkout]);
        if (path === "/api/project-environments/checkout/enable") {
          expect(await request.json()).toEqual({ revision: document.revision });
          document = { ...document, enrollment: { provider: "infisical", scope: "local-clone" } };
          return Response.json(document);
        }
        if (path === "/api/project-environments/checkout") {
          if (request.method === "PUT") {
            const body = await request.json();
            document = { ...document, specification: body.specification, revision: "b".repeat(64) };
          }
          return Response.json(document);
        }
        if (path.endsWith("/inspect") || path.endsWith("/refresh")) {
          const body = await request.json();
          return Response.json({
            environment: body.environment,
            targets: {
              [body.target]: {
                keys: ["API_KEY"],
                provenance: { API_KEY: "infisical" },
                sources: [{ delivery: path.endsWith("/refresh") ? "fresh" : "cache-eligible" }],
              },
            },
          });
        }
        if (path.endsWith("/reveal"))
          return Response.json({ value: "explicitly-revealed-fixture-value" });
        if (path.endsWith("/mutations")) {
          const body = (await request.json()) as EnvironmentMutationInput;
          mutations.push(body);
          return Response.json({
            id: "review",
            hostId: "local",
            checkout: document.checkout,
            environment: body.environment,
            target: body.target,
            kind: body.kind,
            references: { API_KEY: ref },
            operator: false,
            payloadBinding: "opaque-binding",
            expiresAt: new Date(Date.now() + 300000).toISOString(),
          });
        }
        if (path === "/api/library/mcp-definitions/mcp") {
          const body = await request.json();
          referenceUpdates.push(body);
          definition = {
            ...definition,
            secretReferences: body.secretReferences,
            updatedAt: "later",
          };
          return Response.json({ library: { mcps: [{ definition }] } });
        }
        if (path.startsWith("/api/"))
          return Response.json({ error: "Unexpected fixture operation" }, { status: 400 });
        return new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const origin = `http://127.0.0.1:${server.port}`;
    const bundle = await Bun.build({
      entrypoints: [join(import.meta.dir, "project-environments.browser-fixture.tsx")],
      target: "browser",
      minify: true,
      define: {
        "process.env.NODE_ENV": '"production"',
        "import.meta.env.VITE_AGENT_CANVAS_DAEMON_ORIGIN": JSON.stringify(origin),
        "import.meta.env.VITE_AGENT_CANVAS_DAEMON_PORT": JSON.stringify(String(server.port)),
      },
    });
    if (!bundle.success) throw new Error(bundle.logs.join("\n"));
    const script = bundle.outputs.find((item) => item.path.endsWith(".js"));
    css = (
      await Promise.all(
        bundle.outputs.filter((item) => item.path.endsWith(".css")).map((item) => item.text()),
      )
    ).join("\n");
    const output = await mkdtemp(join(tmpdir(), "ac-env-ui-browser-"));
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 780, height: 1100 } });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(origin);
      const choose = async (label: string, option: string) => {
        await page.getByRole("combobox", { name: label, exact: true }).click();
        await page.getByRole("option", { name: option, exact: true }).click();
      };
      expect(await page.getByRole("combobox", { name: "Logical environment" }).count()).toBe(0);
      await choose("Checkout on this host", "/workspace/project · main");
      await page.getByRole("button", { name: "Enable for this local clone", exact: true }).click();
      await page
        .getByText("Managed environments enabled for this local clone and its worktrees.", {
          exact: false,
        })
        .waitFor();
      expect(
        await page
          .getByRole("button", { name: "Enable for this local clone", exact: true })
          .count(),
      ).toBe(0);
      await choose("Logical environment", "development");
      await choose("Output target", "app");
      const [referenceResponse] = await Promise.all([
        page.waitForResponse(
          (response) => response.url().includes("/api/secrets/access/references"),
          { timeout: 5000 },
        ),
        page
          .getByRole("button", { name: "Load shared references for Source", exact: true })
          .click(),
      ]);
      expect(await referenceResponse.json()).toEqual([ref]);
      await page.getByLabel("Source shared reference", { exact: true }).click();
      await page
        .getByRole("option", { name: "API_KEY · dev/ · development-project", exact: true })
        .click();
      expect(await page.getByLabel("Source project ID", { exact: true }).inputValue()).toBe(
        ref.projectId,
      );
      expect(await page.getByLabel("Source key", { exact: true }).inputValue()).toBe(ref.key);
      await page.getByRole("button", { name: "Check readiness", exact: true }).click();
      await page
        .getByText(
          "Native cached values may have been used; this is not a fresh cloud verification.",
          { exact: true },
        )
        .waitFor();
      expect(await page.getByText("explicitly-revealed-fixture-value").count()).toBe(0);
      await page.getByRole("button", { name: "Reveal source API_KEY", exact: true }).click();
      await page.getByText("explicitly-revealed-fixture-value", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Hide API_KEY", exact: true }).click();
      await choose("Mapped key to set", "API_KEY");
      await page.getByLabel("New secret value", { exact: true }).fill("synthetic-publish-value");
      await page.getByRole("button", { name: "Review secret publication", exact: true }).click();
      await page.getByText("Confirm write to development/app", { exact: true }).waitFor();
      expect(mutations[0]).toMatchObject({
        kind: "write",
        key: "API_KEY",
        value: "synthetic-publish-value",
        operator: false,
      });
      expect(await page.getByLabel("New secret value", { exact: true }).inputValue()).toBe("");
      expect(
        await page.getByRole("button", { name: "Approve publication with Touch ID" }).isDisabled(),
      ).toBe(true);
      expect(await page.locator("body").innerText()).not.toContain("synthetic-publish-value");
      await page.getByRole("button", { name: "Cancel publication", exact: true }).click();
      await choose("Set a secret", "Authorization");
      const mcpEditor = page.getByTestId("mcp-secret-references");
      await mcpEditor
        .getByRole("button", { name: "Load shared references for Source", exact: true })
        .click();
      await mcpEditor.getByLabel("Source shared reference", { exact: true }).click();
      await page
        .getByRole("option", { name: "API_KEY · dev/ · development-project", exact: true })
        .click();
      expect(await mcpEditor.getByLabel("Source project ID", { exact: true }).inputValue()).toBe(
        ref.projectId,
      );
      expect(await mcpEditor.getByLabel("Source key", { exact: true }).inputValue()).toBe(ref.key);
      await page.getByRole("button", { name: "Save secret", exact: true }).click();
      await page.getByText("Secret saved", { exact: true }).waitFor();
      expect(referenceUpdates[0]).toEqual({
        kind: "references",
        expectedUpdatedAt: "now",
        secretReferences: { token: ref },
      });
      await choose("Logical environment", "production");
      await choose("Output target", "deploy");
      await page.getByText("Production selected", { exact: true }).waitFor();
      expect(await page.getByLabel("Source project ID", { exact: true }).first().inputValue()).toBe(
        "",
      );
      expect(await page.getByLabel("Source key", { exact: true }).first().inputValue()).toBe("");
      expect(
        await page
          .getByRole("checkbox", { name: "Explicitly adopt an existing unmanaged output" })
          .count(),
      ).toBe(0);
      for (const width of [780, 390]) {
        await page.setViewportSize({ width, height: 1100 });
        expect(
          await page.evaluate(() => window.document.documentElement.scrollWidth <= innerWidth),
        ).toBe(true);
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
