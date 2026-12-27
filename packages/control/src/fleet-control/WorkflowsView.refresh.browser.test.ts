import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import {
  HOST_HEARTBEAT_MS,
  type HostRecord,
  type StandaloneWorkflowResponse,
} from "@agent-canvas/shared";
import { apiPath, EVENTS_ROUTES, WORKFLOW_ROUTES } from "@agent-canvas/shared/api-routes";
import { emptyFleetSnapshot } from "../data/fleet-snapshot-state";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const root = resolve(import.meta.dir, "../../../..");
const listPath = apiPath(WORKFLOW_ROUTES.listStandaloneWorkflows, undefined);
const at = "2026-09-13T00:00:00.000Z";
const actor = { kind: "human", id: "browser-fixture" } as const;
const record = (id: string, title: string) => ({
  id,
  title,
  createdBy: actor,
  createdAt: at,
  updatedAt: at,
});
function detail(id: string, title: string): StandaloneWorkflowResponse {
  return {
    workflow: record(id, title),
    draft: {
      workflowId: id,
      revision: 0,
      layoutRevision: 0,
      executable: {
        documentSchemaVersion: 4,
        title,
        triggers: [{ id: "manual", kind: "manual" }],
        inputs: [],
        outputs: [],
        steps: [],
        dataBindings: [],
        policies: { failureMode: "fail_fast" },
      },
      layout: { steps: [], groups: [] },
      createdAt: at,
      updatedAt: at,
    },
    versions: [],
    selections: [],
  };
}
async function waitFor(check: () => boolean, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out waiting for fixture HTTP/SSE state.");
    await Bun.sleep(20);
  }
}
type Trace = { loading: number; missingRows: number; observations: number };
async function observeDrafts(page: Page, titles: string[]) {
  await page.evaluate((expected) => {
    const panel = document.querySelector('[aria-label="Workflow drafts"]')!;
    const trace: Trace = { loading: 0, missingRows: 0, observations: 0 };
    const check = () => {
      trace.observations += 1;
      const text = panel.textContent ?? "";
      if (text.includes("Loading workflows")) trace.loading += 1;
      if (expected.some((title) => !text.includes(title))) trace.missingRows += 1;
    };
    const observer = new MutationObserver(check);
    observer.observe(panel, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    (
      window as Window & { draftRefreshTrace?: { trace: Trace; stop: () => void } }
    ).draftRefreshTrace = {
      trace,
      stop: () => observer.disconnect(),
    };
    check();
  }, titles);
}
async function stopObserving(page: Page) {
  return page.evaluate(() => {
    const observation = (
      window as Window & {
        draftRefreshTrace?: { trace: Trace; stop: () => void };
      }
    ).draftRefreshTrace!;
    observation.stop();
    return observation.trace;
  });
}

// Actual production main -> FleetControl -> FleetStore -> HTTP/EventSource -> WorkflowsView.
// Readonly daemon data and external graph assets are fixtures. No provider or workflow is started.
test.skipIf(!existsSync(chrome))(
  "production Drafts retain loaded/empty lists through heartbeat refresh, failures and stale navigation",
  async () => {
    const built = mkdtempSync(join(tmpdir(), "workflow-draft-refresh-build-"));
    const build = Bun.spawn([process.execPath, "run", "build:control", "--outDir", built], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, NODE_ENV: "production" },
    });
    const [buildOutput, buildErrors, buildExit] = await Promise.all([
      new Response(build.stdout).text(),
      new Response(build.stderr).text(),
      build.exited,
    ]);
    expect({ exit: buildExit, errors: buildExit ? buildErrors : "" }).toEqual({
      exit: 0,
      errors: "",
    });
    const host: HostRecord = {
      id: "fixture-host",
      name: "Fixture host",
      address: "http://127.0.0.1",
      daemonVersion: "fixture",
      capabilities: [],
      lastSeen: at,
      status: "online",
      reachableVia: "local",
    };
    let rows = [record("alpha", "Alpha draft"), record("beta", "Beta draft")];
    let listError = "";
    let initialRelease!: () => void;
    let initialGate: Promise<void> | undefined = new Promise((resolve) => {
      initialRelease = resolve;
    });
    let holdNext = false;
    let heldRelease: (() => void) | undefined;
    const listRequests: { at: number; titles: string[]; error: string }[] = [];
    const requests: string[] = [];
    const writes: string[] = [];
    const heartbeats: number[] = [];
    const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
    const encoder = new TextEncoder();
    const pulse = () => {
      heartbeats.push(Date.now());
      const data = encoder.encode(
        `data: ${JSON.stringify({
          kind: "host_status",
          host: { ...host, lastSeen: new Date().toISOString() },
        })}\n\n`,
      );
      for (const stream of streams) stream.enqueue(data);
    };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        requests.push(path);
        if (request.method !== "GET") {
          writes.push(request.method + " " + path);
          return Response.json({ error: "Readonly fixture" }, { status: 405 });
        }
        if (path === apiPath(EVENTS_ROUTES.eventsStream, undefined)) {
          let controller: ReadableStreamDefaultController<Uint8Array>;
          const body = new ReadableStream<Uint8Array>({
            start(value) {
              controller = value;
              streams.add(value);
              value.enqueue(encoder.encode('data: {"kind":"hello","timestamp":"' + at + '"}\n\n'));
            },
            cancel() {
              streams.delete(controller);
            },
          });
          return new Response(body, {
            headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" },
          });
        }
        if (path === "/api/bootstrap")
          return Response.json({
            ...emptyFleetSnapshot,
            hosts: [host],
            partial: false,
            failures: [],
            freshness: [],
          });
        if (path === "/api/library")
          return Response.json({
            machines: [],
            managedSkills: [],
            skills: [],
            mcps: [],
            setups: [],
            presets: [],
            plugins: [],
          });
        if (path === listPath) {
          const snapshot = rows.slice();
          const failure = listError;
          listRequests.push({
            at: Date.now(),
            titles: snapshot.map((row) => row.title),
            error: failure,
          });
          if (initialGate) await initialGate;
          if (holdNext) {
            holdNext = false;
            await new Promise<void>((resolve) => {
              heldRelease = resolve;
            });
          } else await Bun.sleep(180);
          return failure
            ? Response.json(
                { error: failure },
                { status: 503, headers: { "Cache-Control": "no-store" } },
              )
            : Response.json({ workflows: snapshot }, { headers: { "Cache-Control": "no-store" } });
        }
        for (const id of ["alpha", "beta", "gamma"]) {
          if (path === apiPath(WORKFLOW_ROUTES.getStandaloneWorkflow, { workflowId: id }))
            return Response.json(detail(id, rows.find((row) => row.id === id)?.title ?? id));
        }
        if (path.startsWith("/api/"))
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
            operations: [],
            records: [],
            sessions: [],
            sources: [],
            keys: [],
            projects: [],
            deployments: [],
            contexts: [],
            partial: false,
            failures: [],
          });
        const file = Bun.file(join(built, path === "/" ? "index.html" : path));
        return (await file.exists())
          ? new Response(file)
          : new Response("Not found", { status: 404 });
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    let timer: ReturnType<typeof setInterval> | undefined;
    const errors: string[] = [];
    const evidenceDir = process.env.WORKFLOW_DRAFT_REFRESH_EVIDENCE_DIR;
    const evidence = async (page: Page, name: string, extra: unknown) => {
      if (!evidenceDir) return;
      mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
      chmodSync(evidenceDir, 0o700);
      const screenshot = join(evidenceDir, name + ".png");
      await page.screenshot({ path: screenshot });
      chmodSync(screenshot, 0o600);
      const output = join(evidenceDir, name + ".json");
      await Bun.write(
        output,
        JSON.stringify(
          {
            viewport: page.viewportSize(),
            listRequests,
            heartbeats,
            requests,
            writes,
            errors,
            productionBuild: { exit: buildExit, output: buildOutput, errors: buildErrors },
            extra,
          },
          null,
          2,
        ),
      );
      chmodSync(output, 0o600);
    };
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      const localFont = await Bun.file(
        new URL(import.meta.resolve("pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf")),
      ).arrayBuffer();
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.hostname === "fonts.googleapis.com")
          return route.fulfill({ body: "", contentType: "text/css" });
        if (/\.(woff2?|ttf)(\?|$)/.test(url.href))
          return route.fulfill({ body: Buffer.from(localFont), contentType: "font/ttf" });
        // The graph is empty in this list-state test. Avoid CDN access while
        // allowing its built-in translation fallback and unused icon sprite.
        if (url.hostname === "cdn.tldraw.com" && url.pathname.endsWith(".json"))
          return route.fulfill({ body: "{}", contentType: "application/json" });
        if (url.hostname === "cdn.tldraw.com" && url.pathname.endsWith(".svg"))
          return route.fulfill({
            body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
            contentType: "image/svg+xml",
          });
        if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return route.abort();
        return route.continue();
      });
      page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
      const drafts = page.locator('[aria-label="Workflow drafts"]');
      const loading = drafts.getByText("Loading workflows…", { exact: true });
      const row = (title: string) => drafts.getByText(title, { exact: true });
      const selected = () => new URL(page.url()).searchParams.get("workflowId");
      await page.goto(`http://localhost:${server.port}/?view=workflows`);
      await loading.waitFor();
      expect(await row("Alpha draft").count()).toBe(0);
      await evidence(page, "initial-loading", {});
      initialGate = undefined;
      initialRelease();
      await row("Alpha draft").waitFor();
      await waitFor(() => selected() === "alpha");
      await loading.waitFor({ state: "hidden" });
      await page.waitForTimeout(300);
      expect(errors).toEqual([]);

      // Two actual daemon heartbeat intervals, not fake timers or callback replacement.
      await observeDrafts(page, ["Alpha draft", "Beta draft"]);
      const before = listRequests.length;
      timer = setInterval(pulse, HOST_HEARTBEAT_MS);
      await waitFor(() => heartbeats.length >= 2, HOST_HEARTBEAT_MS * 2 + 5000);
      clearInterval(timer);
      timer = undefined;
      await page.waitForTimeout(400);
      const trace = await stopObserving(page);
      await evidence(page, "heartbeat-refresh", { trace, before, after: listRequests.length });
      expect(listRequests.length).toBeGreaterThanOrEqual(before + 2);
      expect(trace.observations).toBeGreaterThan(0);
      expect(trace.loading).toBe(0);
      expect(trace.missingRows).toBe(0);
      expect(selected()).toBe("alpha");

      // Authoritative replacement: additions, renames and removals are not cached away.
      rows = [record("alpha", "Alpha updated"), record("gamma", "Gamma draft")];
      pulse();
      await row("Alpha updated").waitFor();
      expect(await row("Beta draft").count()).toBe(0);
      expect(await row("Gamma draft").isVisible()).toBe(true);

      // List errors survive a successful detail read and preserve usable rows.
      listError = "Draft refresh unavailable";
      pulse();
      await drafts.getByText(listError, { exact: true }).waitFor();
      await row("Gamma draft").click();
      await waitFor(() => selected() === "gamma");
      await page.waitForTimeout(300);
      expect(await row("Alpha updated").isVisible()).toBe(true);
      expect(await drafts.getByText(listError, { exact: true }).isVisible()).toBe(true);
      expect(await loading.count()).toBe(0);
      listError = "";
      await drafts.getByRole("button", { name: "Retry", exact: true }).click();
      await drafts
        .getByText("Draft refresh unavailable", { exact: true })
        .waitFor({ state: "hidden" });

      // A late failure in the same selection scope cannot replace newer success.
      listError = "Superseded draft read failed";
      holdNext = true;
      pulse();
      await waitFor(() => Boolean(heldRelease));
      listError = "";
      const beforeNewerRead = listRequests.length;
      pulse();
      await waitFor(() => listRequests.length > beforeNewerRead);
      await page.waitForTimeout(300);
      heldRelease!();
      heldRelease = undefined;
      await page.waitForTimeout(200);
      expect(await drafts.getByText("Superseded draft read failed", { exact: true }).count()).toBe(
        0,
      );
      expect(await row("Alpha updated").isVisible()).toBe(true);

      // A stale same-list request cannot overwrite newer A -> B -> A navigation.
      await row("Alpha updated").click();
      await page.waitForTimeout(300);
      rows = [record("alpha", "Alpha stale"), record("gamma", "Gamma draft")];
      holdNext = true;
      pulse();
      await waitFor(() => Boolean(heldRelease));
      rows = [record("alpha", "Alpha updated"), record("gamma", "Gamma draft")];
      await row("Gamma draft").click();
      await row("Alpha updated").click();
      await page.waitForTimeout(300);
      heldRelease!();
      heldRelease = undefined;
      await page.waitForTimeout(300);
      expect(await row("Alpha stale").count()).toBe(0);
      expect(await row("Alpha updated").isVisible()).toBe(true);
      expect(selected()).toBe("alpha");

      rows = [];
      pulse();
      await drafts.getByText("No workflow drafts", { exact: true }).waitFor();
      await observeDrafts(page, ["No workflow drafts"]);
      pulse();
      await page.waitForTimeout(300);
      expect(await stopObserving(page)).toMatchObject({ loading: 0, missingRows: 0 });
      expect(await row("Alpha updated").count()).toBe(0);
      expect(await row("Gamma draft").count()).toBe(0);
      await evidence(page, "empty-refresh", {});

      // A successful empty initial response is usable too, not a perpetually loading list.
      await page.reload();
      await drafts.getByText("No workflow drafts", { exact: true }).waitFor();
      await observeDrafts(page, ["No workflow drafts"]);
      pulse();
      await page.waitForTimeout(300);
      expect(await stopObserving(page)).toMatchObject({ loading: 0, missingRows: 0 });

      // A true first-load failure is visible even while selected-detail GET succeeds.
      listError = "Initial draft load failed";
      await page.reload();
      await drafts.getByText(listError, { exact: true }).waitFor();
      expect(await drafts.getByText("No workflow drafts", { exact: true }).count()).toBe(0);
      expect(await loading.count()).toBe(0);
      await evidence(page, "initial-failure", {});
      listError = "";
      await drafts.getByRole("button", { name: "Retry", exact: true }).click();
      await drafts.getByText("No workflow drafts", { exact: true }).waitFor();

      // Unmount an initial request before it can auto-select a workflow.
      rows = [record("alpha", "Alpha fresh")];
      initialGate = new Promise((resolve) => {
        initialRelease = resolve;
      });
      await page.goto(`http://localhost:${server.port}/?view=workflows`);
      await loading.waitFor();
      await page.getByRole("link", { name: "Projects", exact: true }).click();
      expect(selected()).toBeNull();
      initialGate = undefined;
      initialRelease();
      await page.waitForTimeout(400);
      expect(new URL(page.url()).searchParams.get("view")).toBe("projects");
      expect(selected()).toBeNull();
      await page.getByRole("link", { name: "Workflows", exact: true }).click();
      await row("Alpha fresh").waitFor();
      await waitFor(() => selected() === "alpha");
      await loading.waitFor({ state: "hidden" });
      expect(errors).toEqual([]);
      expect(writes).toEqual([]);
      await evidence(page, "complete", { trace });
    } catch (reason) {
      const current = browser.contexts()[0]?.pages()[0];
      if (current) await evidence(current, "failure", { reason: String(reason) });
      throw reason;
    } finally {
      if (timer) clearInterval(timer);
      initialRelease();
      heldRelease?.();
      await browser.close();
      await server.stop(true);
    }
  },
  120000,
);
