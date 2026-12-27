import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import type { SessionLaunchOperation, WorkflowAuthoringProposal } from "@agent-canvas/shared";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test.skipIf(!existsSync(chrome))(
  "authoring handles launch, approval refresh, and interrupted conversation recovery",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/workflow-authoring-launch.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: {
        "process.env.NODE_ENV": JSON.stringify("production"),
        "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "production" }),
      },
    });
    if (!bundle.success) throw new Error(bundle.logs.join("\n"));
    const javascript = await bundle.outputs.find((output) => output.path.endsWith(".js"))!.text();
    const css = await bundle.outputs.find((output) => output.path.endsWith(".css"))!.text();
    const at = "2026-09-28T00:00:00.000Z";
    const proposal: WorkflowAuthoringProposal = {
      id: "proposal",
      goal: "Author a workflow",
      hostId: "remote",
      runtimeAdapter: "claude-code",
      providerInstanceId: "claude-sdk",
      sessionId: "reserved-session",
      launchOperationId: "launch",
      revision: 0,
      mutations: [],
      issues: [],
      createdAt: at,
      updatedAt: at,
    };
    let operation: SessionLaunchOperation = {
      id: "launch",
      idempotencyKey: "launch",
      hostId: "remote",
      repositoryKey: "workspace",
      reservedSessionId: proposal.sessionId!,
      phase: "queued",
      message: "Queued",
      attempt: 1,
      createdAt: at,
      updatedAt: at,
    };
    const sessionReads: string[] = [];
    let retries = 0;
    let holdApprovalRead = false;
    let approvalReadStatus = 200;
    let releaseApprovalRead: (() => void) | undefined;
    let recovering = false;
    let retryState: "queued" | "cancelled" | "sent" | undefined;
    let stops = 0;
    let resumes = 0;
    const sent: unknown[] = [];
    const sessionResult = (stopped: boolean) => ({
      session: {
        id: proposal.sessionId,
        hostId: "remote",
        contextId: "context",
        runtimeAdapter: "claude-code",
        status: stopped ? "stopped" : "starting",
        title: "Author",
        prompt: proposal.goal,
        createdAt: at,
        updatedAt: new Date().toISOString(),
        runtimeAttachment: {
          state: stopped ? "detached" : "attached",
          backend: "claude-sdk",
          recoverable: true,
        },
      },
    });
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/fixture.js")
          return new Response(javascript, { headers: { "content-type": "text/javascript" } });
        if (path === "/fixture.css")
          return new Response(css, { headers: { "content-type": "text/css" } });
        if (path === "/api/workflows/authoring-proposals/proposal")
          return Response.json({ proposal });
        if (path === "/api/session-launches/launch") return Response.json({ operation });
        if (path === "/api/workflows/authoring-proposals/proposal/launch") {
          retries++;
          operation = { ...operation, phase: "starting_runtime", error: undefined, attempt: 2 };
          return Response.json({ operation });
        }
        if (path.startsWith("/api/sessions/")) {
          sessionReads.push(path);
          if (operation.phase !== "ready")
            return Response.json({ error: "Unknown session" }, { status: 404 });
          if (path.endsWith("/runtime-events")) {
            if (holdApprovalRead)
              await new Promise<void>((resolve) => {
                releaseApprovalRead = resolve;
              });
            if (approvalReadStatus !== 200)
              return Response.json(
                { error: "Remote host unavailable" },
                { status: approvalReadStatus },
              );
            return Response.json({ events: [], lastSequence: 0, reset: false, approvals: [] });
          }
          if (path.endsWith("/conversation"))
            return Response.json({
              protocolVersion: 1,
              recovery: recovering
                ? {
                    state: "unknown",
                    turnId: "interrupted-turn",
                    message: "Native turn is unconfirmed.",
                  }
                : undefined,
              submissions: retryState
                ? [
                    {
                      id: "saved-retry",
                      sessionId: proposal.sessionId,
                      input: { text: "Try again now you should have access." },
                      state: retryState,
                      createdAt: at,
                      updatedAt: at,
                    },
                  ]
                : [],
              operations: [],
              catalog: { models: [], skills: [], commands: [], configOptions: [] },
            });
          if (path.endsWith("/stop")) {
            stops++;
            recovering = false;
            retryState = "cancelled";
            return Response.json(sessionResult(true));
          }
          if (path.endsWith("/resume")) {
            resumes++;
            return Response.json(sessionResult(false));
          }
          if (path.endsWith("/conversation/turns")) {
            sent.push(await request.json());
            retryState = "sent";
            return Response.json({ submission: { state: "sent" } });
          }
          if (path.endsWith("/conversation/history"))
            return Response.json({
              protocolVersion: 1,
              events: recovering
                ? [
                    {
                      sequence: 1,
                      event: {
                        sessionId: proposal.sessionId,
                        providerInstanceId: "claude-sdk",
                        providerKind: "claude-code",
                        timestamp: at,
                        type: "turn_started",
                        turnId: "interrupted-turn",
                      },
                    },
                  ]
                : [],
              watermark: recovering ? 1 : 0,
              hasMore: false,
            });
        }
        if (path.startsWith("/api/"))
          return Response.json({ error: "Unexpected fixture request" }, { status: 404 });
        return new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.port}`);
      await page
        .getByText("Preparing agent session… Your proposal is saved and can be reopened.", {
          exact: true,
        })
        .waitFor();
      expect(sessionReads).toEqual([]);
      operation = {
        ...operation,
        phase: "failed",
        error: "Session context is outside the approved roots for Remote",
      };
      await page.getByText("Agent launch needs attention", { exact: true }).waitFor();
      expect(
        await page.getByText("Approval state could not be refreshed", { exact: true }).count(),
      ).toBe(0);
      expect(
        await page
          .getByText("Preparing agent session… Your proposal is saved and can be reopened.", {
            exact: true,
          })
          .count(),
      ).toBe(0);
      expect(sessionReads).toEqual([]);
      await page.getByRole("button", { name: "Retry launch", exact: true }).click();
      await page
        .getByText("Preparing agent session… Your proposal is saved and can be reopened.", {
          exact: true,
        })
        .waitFor();
      expect(retries).toBe(1);
      expect(sessionReads).toEqual([]);
      const replay = page.waitForResponse(
        (response) => response.url().endsWith("/runtime-events") && response.status() === 200,
      );
      operation = { ...operation, phase: "ready", sessionId: proposal.sessionId };
      await replay;
      await page.getByText("Loading approval state", { exact: true }).waitFor({ state: "hidden" });
      expect(sessionReads.some((path) => path.endsWith("/conversation/history"))).toBe(true);
      expect(
        await page.getByText("Approval state could not be refreshed", { exact: true }).count(),
      ).toBe(0);
      await page
        .getByRole("textbox", { name: "Message to agent", exact: true })
        .fill("Continue authoring");
      expect(await page.getByRole("button", { name: "Send", exact: true }).isEnabled()).toBe(true);

      // Hold an actual interval refresh open: the chat must not re-enter its
      // initial loading state, and slow reads must not overlap on every tick.
      holdApprovalRead = true;
      const nextRead = page.waitForRequest((request) => request.url().endsWith("/runtime-events"));
      await nextRead;
      await page.waitForTimeout(3500);
      expect(await page.getByText("Loading approval state", { exact: true }).count()).toBe(0);
      expect(
        await page.getByRole("button", { name: "Retry approval refresh", exact: true }).count(),
      ).toBe(0);
      const readsWhilePending = sessionReads.filter((path) =>
        path.endsWith("/runtime-events"),
      ).length;
      expect(readsWhilePending).toBe(2);

      // A real failure still surfaces, and automatic retries keep that error
      // stable until a successful response restores authoritative state.
      approvalReadStatus = 503;
      releaseApprovalRead!();
      await page.getByText("Approval state could not be refreshed", { exact: true }).waitFor();
      await page.waitForRequest((request) => request.url().endsWith("/runtime-events"));
      await page.waitForTimeout(150);
      expect(
        await page.getByText("Approval state could not be refreshed", { exact: true }).count(),
      ).toBe(1);
      expect(await page.getByText("Loading approval state", { exact: true }).count()).toBe(0);
      approvalReadStatus = 200;
      holdApprovalRead = false;
      releaseApprovalRead!();
      await page
        .getByText("Approval state could not be refreshed", { exact: true })
        .waitFor({ state: "hidden" });

      // A persisted unfinished turn is paused after restart, not live work.
      recovering = true;
      retryState = "queued";
      await page.getByText("Authoring connection was interrupted", { exact: true }).waitFor();
      expect(await page.getByText("Authoring paused", { exact: true }).count()).toBe(1);
      expect(await page.getByText("Working", { exact: true }).count()).toBe(0);
      expect(await page.getByRole("button", { name: "Send", exact: true }).isDisabled()).toBe(true);
      await page.getByText("Queued", { exact: true }).waitFor();
      expect(sent).toEqual([]);
      await page.getByRole("button", { name: "Stop authoring", exact: true }).click();
      await page.getByRole("button", { name: "Resume authoring", exact: true }).waitFor();
      await page.getByText("Cancelled", { exact: true }).waitFor();
      expect(stops).toBe(1);
      expect(await page.getByRole("button", { name: "Send", exact: true }).isDisabled()).toBe(true);
      await page.getByRole("button", { name: "Resume authoring", exact: true }).click();
      await page
        .getByRole("button", { name: "Resume authoring", exact: true })
        .waitFor({ state: "hidden" });
      expect(resumes).toBe(1);
      expect(sent).toEqual([]);
      // Restoring puts the cancelled message back in the composer (the draft in
      // progress is stashed, not lost) and never sends it by itself.
      const composer = page.getByRole("textbox", { name: "Message to agent", exact: true });
      await page.getByRole("button", { name: "Return to draft", exact: true }).click();
      await page.waitForFunction(
        () =>
          document.querySelector('[aria-label="Message to agent"]')?.textContent ===
          "Try again now you should have access.",
      );
      expect(sent).toEqual([]);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.waitForFunction(
        () => document.querySelector('[aria-label="Message to agent"]')?.textContent === "",
      );
      await composer.fill("Second draft");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        input: { text: "Try again now you should have access." },
        delivery: "queue",
      });
      expect(errors).toEqual([]);
    } finally {
      releaseApprovalRead?.();
      await browser.close();
      server.stop(true);
    }
  },
  60_000,
);
