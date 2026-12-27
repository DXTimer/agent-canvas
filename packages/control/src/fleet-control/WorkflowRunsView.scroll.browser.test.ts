import { expect, test } from "bun:test";
import { existsSync, mkdirSync, chmodSync } from "node:fs";
import { chromium } from "playwright-core";
import type { WorkflowExecutionRun, StandaloneWorkflowResponse } from "@agent-canvas/shared";
import { WORKFLOW_EXECUTION_ROUTES } from "@agent-canvas/shared";
import { apiPath, WORKFLOW_ROUTES } from "@agent-canvas/shared/api-routes";
import { controlRun } from "./workflow-control-run.test-fixtures";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function inspectionRun(id: string, count: number): WorkflowExecutionRun {
  const base = controlRun();
  const executable = {
    ...base.versionSnapshot.executable,
    documentSchemaVersion: 4 as const,
    dataBindings: [],
    title: "Long inspection workflow",
    steps: Array.from({ length: count }, (_, index) => ({
      id: `step-${index}`,
      title: `Review stage ${index + 1}`,
      kind: "action" as const,
      dependsOn: [],
      dependencyJoin: { kind: "all" as const },
      inputPorts: [],
      outputPorts: [],
      capability: { capabilityId: "fixture.review", version: 1 },
    })),
  };
  return {
    ...base,
    id,
    workflowId: "scroll-workflow",
    status: "succeeded",
    control: undefined,
    completedAt: base.updatedAt,
    versionSnapshot: {
      ...base.versionSnapshot,
      workflowId: "scroll-workflow",
      executable,
      executableSnapshot: JSON.stringify(executable),
    },
    steps: executable.steps.map((step) => ({
      runId: id,
      stepId: step.id,
      kind: step.kind,
      status: "succeeded",
      attempt: 1,
      inputs: { review: step.title },
      outputs: { accepted: true },
      summary: "Validated the selected plan, reviewed its evidence and retained the result.",
      updatedAt: base.updatedAt,
    })),
    attempts: executable.steps.map((step, index) => ({
      id: `${id}-attempt-${index}`,
      runId: id,
      stepId: step.id,
      attempt: 1,
      effectId: `effect-${index}`,
      executorId: `executor-${index}`,
      status: "succeeded",
      startedAt: base.createdAt,
      completedAt: base.updatedAt,
      updatedAt: base.updatedAt,
    })),
    decisions: [],
    evidence: executable.steps.map((step, index) => ({
      id: `${id}-evidence-${index}`,
      runId: id,
      stepId: step.id,
      kind: `review-${index}`,
      state: "valid",
      value: { accepted: true },
      applicability: { kind: "run" },
      observedAt: base.updatedAt,
    })),
    artifacts: [
      {
        id: `${id}-artifact`,
        runId: id,
        stepId: executable.steps.at(-1)!.id,
        kind: "markdown",
        name: `${id} final report`,
        mediaType: "text/markdown",
        content: `# ${id} final report\nAll review stages completed. Stored evidence is ready for inspection.`,
        digest: `${id}-artifact-digest`,
        applicability: { kind: "run" },
        createdAt: base.updatedAt,
      },
    ],
  };
}

test.skipIf(!existsSync(chrome))(
  "viewport-bounded run details scroll to deep controls and fence navigation at compact and tall sizes",
  async () => {
    // One build per process: the separate multi-browser-fixture Bun limitation is not hidden here.
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/workflow-run-scroll.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    expect(bundle.success).toBe(true);
    const longRun = inspectionRun("long-run", 32);
    const shortRun = inspectionRun("short-run", 2);
    const slowRun = inspectionRun("slow-run", 3);
    const workflow = {
      id: "scroll-workflow",
      title: "Long inspection workflow",
      activeVersion: 1,
      createdBy: longRun.startedBy,
      createdAt: longRun.createdAt,
      updatedAt: longRun.updatedAt,
    };
    const detail: StandaloneWorkflowResponse = {
      workflow,
      draft: {
        workflowId: workflow.id,
        revision: 1,
        layoutRevision: 0,
        executable: longRun.versionSnapshot.executable,
        layout: { steps: [], groups: [] },
        createdAt: longRun.createdAt,
        updatedAt: longRun.updatedAt,
      },
      versions: [
        {
          ...longRun.versionSnapshot,
          activatedBy: longRun.startedBy,
          activatedAt: longRun.createdAt,
        },
      ],
      selections: [],
    };
    let releaseSlow: (() => void) | undefined;
    let reads = 0;
    const writes: string[] = [];
    const response = (run: WorkflowExecutionRun) => ({
      run,
      executorSessions: run.attempts.map((attempt, index) => ({
        executorId: attempt.executorId!,
        sessionId: `${run.id}-session-${index}`,
      })),
    });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/fixture.js")
          return new Response(
            bundle.outputs.find((o) => o.path.endsWith(".js")),
            { headers: { "Content-Type": "text/javascript" } },
          );
        if (path === "/fixture.css")
          return new Response(
            bundle.outputs.find((o) => o.path.endsWith(".css")),
            { headers: { "Content-Type": "text/css" } },
          );
        if (path === "/")
          return new Response(
            '<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
            { headers: { "Content-Type": "text/html" } },
          );
        if (request.method !== "GET") {
          writes.push(path);
          return Response.json({ error: "Read-only inspection fixture" }, { status: 405 });
        }
        if (path === apiPath(WORKFLOW_ROUTES.listStandaloneWorkflows, undefined))
          return Response.json({ workflows: [workflow] });
        if (path === apiPath(WORKFLOW_ROUTES.getStandaloneWorkflow, { workflowId: workflow.id }))
          return Response.json(detail);
        if (path === apiPath(WORKFLOW_EXECUTION_ROUTES.listRuns, undefined))
          return Response.json({ runs: [longRun, shortRun], executorSessions: [] });
        for (const run of [longRun, shortRun, slowRun]) {
          if (path !== apiPath(WORKFLOW_EXECUTION_ROUTES.getRun, { runId: run.id })) continue;
          reads += 1;
          if (run.id === "slow-run")
            await new Promise<void>((resolve) => {
              releaseSlow = resolve;
            });
          return Response.json(response(run));
        }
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
          items: [],
        });
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      for (const height of [720, 1080]) {
        const page = await browser.newPage({ viewport: { width: 1280, height } });
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        const localFont = await Bun.file(
          new URL(import.meta.resolve("pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf")),
        ).arrayBuffer();
        await page.route(/\.(woff2?|ttf)(\?|$)/, (route) =>
          route.fulfill({ body: Buffer.from(localFont), contentType: "font/ttf" }),
        );
        await page.goto(`http://127.0.0.1:${server.port}`);
        const region = page.locator('[aria-label="Run details"]');
        const artifact = region.getByRole("button", { name: "Raw artifact record", exact: true });
        await artifact.waitFor({ state: "attached" });
        // Pinned run, steps, attempts and evidence sit under "Run details"; open
        // them so the region holds its full depth.
        await region.getByRole("button", { name: "Run details", exact: true }).click();
        const geometry = await region.evaluate((el) => ({
          height: el.clientHeight,
          scroll: el.scrollHeight,
          top: el.getBoundingClientRect().top,
          bottom: el.getBoundingClientRect().bottom,
        }));
        console.log(JSON.stringify({ viewport: height, geometry }));
        expect(geometry.height).toBeGreaterThan(200);
        expect(geometry.bottom).toBeLessThanOrEqual(height);
        expect(geometry.scroll).toBeGreaterThan(geometry.height * 3);
        // Actual wheel input; do not set scrollTop or remove clipping to make this pass.
        await region.hover({ position: { x: 100, y: 150 } });
        await page.mouse.wheel(0, 550);
        await page.waitForFunction(
          () => document.querySelector('[aria-label="Run details"]')!.scrollTop > 0,
        );
        const wheeled = await region.evaluate((el) => el.scrollTop);
        expect(wheeled).toBeGreaterThan(0);
        // The scroll owner is a keyboard landmark, not a non-focusable overflowing child.
        await region.focus();
        await page.keyboard.press("End");
        await page.waitForFunction(() => {
          const el = document.querySelector('[aria-label="Run details"]')!;
          return el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
        });
        await artifact.click();
        expect(await artifact.getAttribute("aria-expanded")).toBe("true");
        expect(await artifact.evaluate((el) => el === document.activeElement)).toBe(true);
        // The result now leads the page, so opening it scrolls up to it; a
        // background refresh must then leave that position and state alone.
        const afterClick = await region.evaluate((el) => el.scrollTop);
        const readBefore = reads;
        await page.waitForTimeout(1700);
        expect(reads).toBeGreaterThan(readBefore);
        expect(await artifact.getAttribute("aria-expanded")).toBe("true");
        expect(await region.evaluate((el) => el.scrollTop)).toBe(afterClick);
        await region
          .getByRole("button", { name: "Review stage 32 input and output", exact: true })
          .click();
        expect(
          await region
            .getByRole("button", { name: "Review stage 32 input and output", exact: true })
            .getAttribute("aria-expanded"),
        ).toBe("true");
        const linked = region.getByRole("button", {
          name: "Open linked session: long-run-session-31",
          exact: true,
        });
        await linked.click();
        expect(await page.locator("#interaction-result").innerText()).toBe(
          "session:long-run-session-31",
        );
        // Pending reads cannot restore a run after the selection has changed.
        await page.getByRole("button", { name: "Fixture slow run", exact: true }).click();
        await page.getByText("Loading selected run", { exact: true }).waitFor();
        await page.getByRole("button", { name: "Fixture short run", exact: true }).click();
        await region.getByRole("heading", { name: "Run short-ru", exact: true }).waitFor();
        releaseSlow?.();
        await page.waitForTimeout(100);
        expect(await region.getByText("slow-run final report", { exact: true }).count()).toBe(0);
        expect(
          await region
            .getByRole("button", { name: "Review stage 32 input and output", exact: true })
            .count(),
        ).toBe(0);
        await page.getByRole("button", { name: "Fixture long run", exact: true }).click();
        await region.getByRole("heading", { name: "Run long-run", exact: true }).waitFor();
        expect(await region.evaluate((el) => el.scrollTop)).toBe(0);
        expect(await artifact.getAttribute("aria-expanded")).toBe("false");
        // Real surrounding editor/runs navigation stays available inside the same fixed shell.
        await page.getByRole("radio", { name: "Build", exact: true }).click();
        await region.waitFor({ state: "detached" });
        await page.getByRole("radio", { name: "Runs", exact: true }).click();
        await region.getByRole("heading", { name: "Run long-run", exact: true }).waitFor();
        await region.focus();
        await page.keyboard.press("End");
        await artifact.click();
        expect(await artifact.getAttribute("aria-expanded")).toBe("true");
        if (process.env.WORKFLOW_SCROLL_EVIDENCE_DIR) {
          await region.focus();
          await page.keyboard.press("End");
          await page.waitForTimeout(100);
          const directory = process.env.WORKFLOW_SCROLL_EVIDENCE_DIR;
          mkdirSync(directory, { recursive: true, mode: 0o700 });
          const path = `${directory}/run-details-${height}.png`;
          await page.screenshot({ path });
          chmodSync(path, 0o600);
        }
        expect(errors).toEqual([]);
        await page.close();
      }
      expect(writes).toEqual([]);
    } finally {
      releaseSlow?.();
      await browser.close();
      await server.stop(true);
    }
  },
  45000,
);
