import { chromium } from "playwright-core";
import { expect, test } from "bun:test";
import { WORKFLOW_HERALD_ROUTES } from "@agent-canvas/shared";
import { apiPath } from "@agent-canvas/shared/api-routes";

// Run this browser journey when the environment explicitly provisions a
// Playwright-compatible Chromium binary. A GUI Chrome app is not sufficient
// for the headless channel used by these tests.
const chrome = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
const source = {
  id: "source-1",
  label: "GitHub issue opened",
  integrationId: "github-issues",
  repositoryId: "123",
  endpointName: "issues",
  customerId: "customer-1",
  status: "disabled" as const,
  sourceRevision: 1,
  configuration: "configured" as const,
  connection: "unchecked" as const,
  reception: "disabled" as const,
  observedOperation: "unknown" as const,
  readiness: "unknown" as const,
  updatedAt: "2026-09-15T10:00:00.000Z",
};
const detail = {
  source: {
    ...source,
    config: {
      dataUrl: "https://herald.example",
      endpointName: "issues",
      pinnedServiceInstanceId: "service-1",
      pinnedAudience: "issues",
      pinnedRingRevision: 1,
      pinnedAssertionKeyIds: ["hak_redacted"],
    },
    queue: {
      serviceInstanceId: "service-1",
      customerId: "customer-1",
      endpointName: "issues",
      incarnation: "inc-1",
    },
    authorization: { bindingId: "auth-1", revision: 1, status: "active" as const },
    check: undefined,
    observed: { pendingSettlementCount: 0, quarantineCount: 0 },
    recentEvents: [],
  },
};

test.skipIf(!chrome)(
  "external trigger panel selects a source and requests a non-consuming check",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/workflow-external-triggers.browser-fixture.tsx`],
      target: "browser",
      minify: false,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    expect(bundle.success).toBe(true);
    let checks = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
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
        if (path === apiPath(WORKFLOW_HERALD_ROUTES.listSources, undefined))
          return Response.json({ sources: [source] });
        if (path === apiPath(WORKFLOW_HERALD_ROUTES.getSource, { sourceId: source.id }))
          return Response.json(detail);
        if (path === apiPath(WORKFLOW_HERALD_ROUTES.check, { sourceId: source.id })) {
          checks += 1;
          return Response.json({
            source: {
              ...detail.source,
              connection: "passed",
              readiness: "not_ready",
              check: {
                sourceRevision: 1,
                state: "passed",
                capabilities: {
                  inspect: true,
                  poll: true,
                  ack: true,
                  nack: true,
                  heartbeat: true,
                  batch_ack: true,
                  dlq_inspect: true,
                  dlq_replay: false,
                  dlq_purge: false,
                  activation: false,
                  cli: false,
                  mcp: false,
                  ws: false,
                },
                queueDepth: 0,
                dlqDepth: 0,
              },
            },
          });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${server.port}`);
      await page.getByText("GitHub issue opened", { exact: true }).first().waitFor();
      await page.getByRole("button", { name: "Check connection", exact: true }).click();
      await page.getByText("passed", { exact: true }).waitFor();
      expect(checks).toBe(1);
      expect(
        await page.getByText("No admitted event evidence yet.", { exact: false }).count(),
      ).toBe(1);
    } finally {
      await browser.close();
      server.stop();
    }
  },
);
