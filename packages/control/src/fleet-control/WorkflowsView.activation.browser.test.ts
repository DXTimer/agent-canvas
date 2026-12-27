import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import {
  canonicalWorkflowJson,
  workflowCanonicalDigest,
  type StandaloneWorkflowResponse,
} from "@agent-canvas/shared";
import { apiPath, WORKFLOW_ROUTES } from "@agent-canvas/shared/api-routes";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const refusal = "Workflow draft cannot be activated: At least one workflow step is required.";
function detail(
  id: string,
  valid = false,
  active = false,
  runtimeEnabled?: boolean,
): StandaloneWorkflowResponse {
  const at = "2026-09-12T00:00:00.000Z";
  const actor = { kind: "human", id: "fixture" } as const;
  const executable = {
    documentSchemaVersion: 4 as const,
    title: id === "other" ? "Other workflow" : "Invalid v4 child",
    triggers: [{ id: "manual", kind: "manual" as const }],
    inputs: [],
    outputs: [],
    steps: valid
      ? [
          {
            id: "action",
            kind: "action" as const,
            title: "Valid step",
            dependsOn: [],
            dependencyJoin: { kind: "all" as const },
            inputPorts: [],
            outputPorts: [],
            capability: { capabilityId: "fixture.action", version: 1 },
          },
        ]
      : [],
    dataBindings: [],
    policies: { failureMode: "fail_fast" as const },
  };
  const version = {
    workflowId: id,
    version: 1,
    digest: workflowCanonicalDigest(executable),
    sourceDraftRevision: 7,
    executable,
    executableSnapshot: canonicalWorkflowJson(executable),
    activatedBy: actor,
    activatedAt: at,
  };
  return {
    workflow: {
      id,
      title: executable.title,
      activeVersion: active ? 1 : undefined,
      runtimeEnabled,
      createdBy: actor,
      createdAt: at,
      updatedAt: at,
    },
    draft: {
      workflowId: id,
      revision: 7,
      layoutRevision: 3,
      executable,
      layout: { steps: [], groups: [] },
      createdAt: at,
      updatedAt: at,
    },
    versions: active ? [version] : [],
    selections: [],
  };
}

test.skipIf(!existsSync(chrome))(
  "activation retains HTTP 422 through refresh and late detail reads, then activates successfully",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/workflow-activation.browser-fixture.tsx`],
      target: "browser",
      minify: false,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    expect(bundle.success).toBe(true);
    let valid = false;
    let active = false;
    let runtimeEnabled: boolean | undefined;
    let failDetail = false;
    let delayDetail = false;
    let releaseDetail: (() => void) | undefined;
    let detailRequests = 0;
    const activationBodies: unknown[] = [];
    const detailPath = apiPath(WORKFLOW_ROUTES.getStandaloneWorkflow, { workflowId: "invalid-v4" });
    const activationPath = apiPath(WORKFLOW_ROUTES.activateStandaloneWorkflow, {
      workflowId: "invalid-v4",
    });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/fixture.js")
          return new Response(bundle.outputs[0], {
            headers: { "Content-Type": "text/javascript" },
          });
        if (path === "/")
          return new Response(
            '<!doctype html><html><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
            { headers: { "Content-Type": "text/html" } },
          );
        if (path === apiPath(WORKFLOW_ROUTES.listStandaloneWorkflows, undefined))
          return Response.json({
            workflows: [
              detail("invalid-v4", valid, active, runtimeEnabled).workflow,
              detail("other").workflow,
            ],
          });
        if (path === activationPath) {
          activationBodies.push(await request.json());
          if (!valid)
            return Response.json(
              {
                error: refusal,
                code: "draft_validation",
                details: {
                  issues: [
                    {
                      code: "step_required",
                      severity: "error",
                      path: "executable.steps",
                      message: "At least one workflow step is required.",
                    },
                  ],
                },
              },
              { status: 422 },
            );
          active = true;
          if (runtimeEnabled !== undefined) runtimeEnabled = true;
          return Response.json({ version: detail("invalid-v4", valid, active).versions[0] });
        }
        if (path === detailPath) {
          detailRequests += 1;
          if (failDetail) return Response.json({ error: "Detail refresh failed" }, { status: 503 });
          const snapshot = detail("invalid-v4", valid, active, runtimeEnabled);
          if (delayDetail) {
            delayDetail = false;
            await new Promise<void>((resolve) => {
              releaseDetail = resolve;
            });
          }
          return Response.json(snapshot);
        }
        if (path === apiPath(WORKFLOW_ROUTES.getStandaloneWorkflow, { workflowId: "other" }))
          return Response.json(detail("other"));
        return Response.json({
          mutations: [],
          runs: [],
          executorSessions: [],
          profiles: [],
          proposals: [],
          definitions: [],
          integrations: [],
          capabilities: [],
          contracts: [],
          workflows: [],
        });
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      // Disable HTTP cache request coalescing so intentionally concurrent detail
      // reads can complete out of order, as they can across real refreshes.
      // Keep canvas font loads local and deterministic when switching editor surfaces.
      const localFont = await Bun.file(
        new URL(import.meta.resolve("pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf")),
      ).arrayBuffer();
      await page.route("**/*", (route) =>
        /\.(woff2?|ttf)(\?|$)/.test(route.request().url())
          ? route.fulfill({ body: Buffer.from(localFont), contentType: "font/ttf" })
          : route.continue(),
      );
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
      await page.goto(`http://127.0.0.1:${server.port}`);
      const activate = page.getByRole("button", { name: "Activate workflow", exact: true });
      await activate.waitFor();
      await activate.click();
      await page.waitForFunction(() => !document.body.textContent?.includes("Saving…"));
      expect(detailRequests).toBe(2);
      // Reproduces the original disappearing error after its automatic detail refresh.
      expect(await page.getByText(refusal, { exact: true }).count()).toBe(1);

      failDetail = true;
      await activate.click();
      await page.waitForFunction(() => !document.body.textContent?.includes("Saving…"));
      expect(await page.getByText(refusal, { exact: true }).count()).toBe(1);
      expect(await page.getByText("Detail refresh failed", { exact: true }).count()).toBe(1);
      failDetail = false;

      // A pre-activation read must not clear the newer refusal when it arrives late.
      await page.getByRole("button", { name: "More", exact: true }).click();
      await page.getByRole("menuitem", { name: "Versions", exact: true }).click();
      delayDetail = true;
      await page.getByRole("button", { name: "Refresh versions", exact: true }).click();
      await page.waitForTimeout(100);
      expect(releaseDetail).toBeDefined();
      await page.getByRole("radio", { name: "Build", exact: true }).click();
      await activate.click();
      await page.waitForFunction(() => !document.body.textContent?.includes("Saving…"));
      releaseDetail?.();
      await page.waitForTimeout(100);
      expect(await page.getByText(refusal, { exact: true }).count()).toBe(1);

      // Navigation invalidates even an old read of the same workflow (A → B → A).
      await page.getByRole("button", { name: "More", exact: true }).click();
      await page.getByRole("menuitem", { name: "Versions", exact: true }).click();
      delayDetail = true;
      await page.getByRole("button", { name: "Refresh versions", exact: true }).click();
      await page.waitForTimeout(100);
      await page.getByRole("button", { name: "Fixture select other", exact: true }).click();
      await page.getByRole("button", { name: "Fixture select invalid", exact: true }).click();
      await page.getByRole("radio", { name: "Build", exact: true }).click();
      await activate.click();
      await page.waitForFunction(() => !document.body.textContent?.includes("Saving…"));
      releaseDetail?.();
      await page.waitForTimeout(100);
      expect(await page.getByText(refusal, { exact: true }).count()).toBe(1);

      // Load a repaired draft, hold an older inactive snapshot, and activate it.
      valid = true;
      await page.getByRole("button", { name: "More", exact: true }).click();
      await page.getByRole("menuitem", { name: "Versions", exact: true }).click();
      await page.getByRole("button", { name: "Refresh versions", exact: true }).click();
      await page.waitForTimeout(100);
      delayDetail = true;
      await page.getByRole("button", { name: "Refresh versions", exact: true }).click();
      await page.waitForTimeout(100);
      await page.getByRole("radio", { name: "Build", exact: true }).click();
      await activate.click();
      // Once activated with nothing unpublished, the header's primary action becomes Run.
      await page.getByRole("button", { name: "Run", exact: true }).waitFor();
      releaseDetail?.();
      await page.waitForTimeout(100);
      expect(
        await page.getByRole("button", { name: "Activate changes", exact: true }).count(),
      ).toBe(0);
      expect(await page.getByText(refusal, { exact: true }).count()).toBe(0);
      expect(activationBodies).toEqual(
        Array.from({ length: 5 }, () => ({ expectedRevision: 7, expectedLayoutRevision: 3 })),
      );
      // A selected version without enabled processing must keep Activate available.
      runtimeEnabled = false;
      await page.getByRole("button", { name: "More", exact: true }).click();
      await page.getByRole("menuitem", { name: "Versions", exact: true }).click();
      await page.getByRole("button", { name: "Refresh versions", exact: true }).click();
      await page.getByText("Inactive v1", { exact: true }).waitFor();
      await page.getByRole("radio", { name: "Build", exact: true }).click();
      await activate.waitFor();
      expect(await page.getByRole("button", { name: "Run", exact: true }).count()).toBe(0);
      await activate.click();
      await page.getByRole("button", { name: "Run", exact: true }).waitFor();
      expect(await page.getByText("Active v1", { exact: true }).count()).toBe(1);
      expect(activationBodies).toHaveLength(6);
      expect(errors).toEqual([]);
    } finally {
      releaseDetail?.();
      await browser.close();
      await server.stop(true);
    }
  },
  30000,
);
