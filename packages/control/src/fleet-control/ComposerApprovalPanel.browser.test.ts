import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { chromium } from "playwright-core";
import {
  deltaMatchesRuntimeEventFilter,
  parseRuntimeEventFilterFromUrl,
  type RespondToApprovalRequest,
  type RuntimeEvent,
  type SessionRecord,
  type SseDelta,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../../../daemon/src/db/schema";
import { createLoopbackDbClient } from "../../../daemon/src/db/worker/db-client";
import { createPersistentRuntimeEventBuffer } from "../../../daemon/src/sessions/runtime-event-persistence";
import { createApprovalLifecycleService } from "../../../daemon/src/sessions/approval-lifecycle-service";
import { createSessionApprovalActions } from "../../../daemon/src/sessions/approval-actions";
import { handleSessionHttpRoute } from "../../../daemon/src/sessions/http-routes";
import { insertSession } from "../../../daemon/src/sessions/store";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "mounted approval lifecycle uses SQLite replay, HTTP actions and filtered live SSE across reload",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/session-approval.browser-fixture.tsx`],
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
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const client = createLoopbackDbClient(db);
    const buffer = createPersistentRuntimeEventBuffer(db, client, 3);
    const at = "2026-09-13T00:00:00.000Z";
    const session: SessionRecord = {
      id: "s1",
      hostId: "local",
      contextId: "ctx",
      runtimeAdapter: "codex-cli",
      status: "needs_attention",
      title: "Approvals",
      prompt: "",
      createdAt: at,
      updatedAt: at,
    };
    const sessions = [session, { ...session, id: "s2" }];
    for (const record of sessions) insertSession(db, record);
    const streams = new Map<ServerResponse, ReturnType<typeof parseRuntimeEventFilterFromUrl>>();
    const calls: RespondToApprovalRequest[] = [];
    const posts: RespondToApprovalRequest[] = [];
    let outcome: "accepted" | "stale" | "throw" = "accepted";
    let release: (() => void) | undefined;
    let hold = false;
    let holdReplay = false;
    let failReplay = false;
    let dropLifecycle = false;
    let releaseReplay: (() => void) | undefined;
    const publish = (event: RuntimeEvent, sequence: number) => {
      buffer.adopt(event, sequence);
      if (dropLifecycle) return;
      const delta: SseDelta = { kind: "runtime_event", event, sequence };
      for (const [response, filter] of streams)
        if (deltaMatchesRuntimeEventFilter(delta, filter))
          response.write(`data: ${JSON.stringify(delta)}\n\n`);
    };
    const lifecycle = createApprovalLifecycleService({
      client,
      now: () => at,
      publish,
      applyAttention: () => {},
      respond: async (_session, request) => {
        calls.push(request);
        if (hold)
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        if (outcome === "throw") throw new Error("Ambiguous fixture transport");
        return { status: outcome };
      },
    });
    const actions = createSessionApprovalActions({
      getSession: (id) => sessions.find((record) => record.id === id),
      remoteHostForSession: async () => null,
      fetchSignedJson: async () => {
        throw new Error("No remote fixture");
      },
      assertLocalWritable: () => {},
      assertHostWritable: () => {},

      respondToUserInputRuntime: () => {},
      approvalLifecycle: lifecycle,
    });
    const routeActions = {
      respondToApproval: async (id: string, request: RespondToApprovalRequest) => {
        posts.push(request);
        return actions.respondToApproval(id, request);
      },
      listRuntimeEvents: async (id: string, after?: number) => {
        if (failReplay)
          throw Object.assign(new Error("Fixture replay unavailable"), { status: 503 });
        const replay = await buffer.replay(id, after);
        if (holdReplay)
          await new Promise<void>((resolve) => {
            releaseReplay = resolve;
          });
        return replay;
      },
    } as Parameters<typeof handleSessionHttpRoute>[0]["actions"];
    const server = createServer(async (request, response) => {
      const url = new URL(request.url!, "http://localhost");
      try {
        if (url.pathname === "/fixture.js") {
          response.writeHead(200, { "Content-Type": "text/javascript" });
          response.end(javascript);
          return;
        }
        if (url.pathname === "/fixture.css") {
          response.writeHead(200, { "Content-Type": "text/css" });
          response.end(css);
          return;
        }
        if (url.pathname === "/api/events/stream") {
          response.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
          });
          response.write(`data: ${JSON.stringify({ kind: "hello", timestamp: at })}\n\n`);
          streams.set(response, parseRuntimeEventFilterFromUrl(url));
          request.on("close", () => streams.delete(response));
          return;
        }
        if (await handleSessionHttpRoute({ request, response, url, actions: routeActions })) return;
        if (url.pathname.startsWith("/api/")) {
          response.writeHead(404);
          response.end();
          return;
        }
        response.writeHead(200, { "Content-Type": "text/html" });
        response.end(
          '<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"></head><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
        );
      } catch (error) {
        response.writeHead((error as { status?: number }).status ?? 500, {
          "Content-Type": "application/json",
        });
        response.end(JSON.stringify({ error: (error as Error).message }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const append = async (id: string, sessionId = "s1", legacy = false) => {
      const event: RuntimeEvent = {
        type: "approval_request",
        sessionId,
        providerInstanceId: "codex",
        providerKind: "codex-cli",
        timestamp: at,
        requestId: `native-${id}`,
        tool: `Tool ${id}`,
        ...(legacy ? {} : { approvalId: id, bindingId: "binding-one" }),
      };
      publish(event, await buffer.append(event));
    };
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(origin);
      await page
        .getByText("Selected s1", { exact: true })
        .waitFor()
        .catch((error) => {
          throw new Error(`${error}\nBrowser errors: ${errors.join("; ")}`);
        });
      await page.waitForFunction(() => document.readyState === "complete");
      // Arrival comes through live SSE; no reload or direct browser state injection.
      for (let i = 0; i < 100 && streams.size === 0; i++) await Bun.sleep(10);
      const noneStream = await fetch(`${origin}/api/events/stream?runtime_events=none`, {
        signal: AbortSignal.timeout(5000),
      });
      const noneReader = noneStream.body!.getReader();
      await noneReader.read(); // Initial hello, before the approval exists.
      await append("a");
      let noneText = "";
      while (!noneText.includes("approval_request")) {
        const chunk = await noneReader.read();
        if (chunk.done) throw new Error("Filtered SSE ended before approval delivery");
        noneText += new TextDecoder().decode(chunk.value);
      }
      expect(noneText).toContain('"approvalId":"a"');
      await noneReader.cancel();
      await append("b");
      await page.getByRole("heading", { name: "Tool a", exact: true }).waitFor();
      await page.getByRole("button", { name: "Approve", exact: true }).click();
      await page.getByRole("button", { name: "Approval history (1)", exact: true }).click();
      await page.getByText(`Resolved: allow · ${at}`, { exact: true }).waitFor();
      await page.getByRole("heading", { name: "Tool b", exact: true }).waitFor();
      expect(calls.map((request) => request.approvalId)).toEqual(["a"]);
      for (let i = 0; i < 8; i++)
        await buffer.append({
          type: "message_chunk",
          sessionId: "s1",
          providerInstanceId: "codex",
          providerKind: "codex-cli",
          timestamp: at,
          role: "assistant",
          text: `prune ${i}`,
        });
      await page.reload();
      await page.getByRole("heading", { name: "Tool b", exact: true }).waitFor();
      await page.getByRole("button", { name: "Approval history (1)", exact: true }).click();
      await page.getByText(`Resolved: allow · ${at}`, { exact: true }).waitFor();
      expect(await page.getByRole("heading", { name: "Tool a", exact: true }).count()).toBe(0);
      // Exact duplicate HTTP receipt is replayed, never dispatched again.
      const duplicate = await page.request.post(`${origin}/api/sessions/s1/approvals`, {
        data: posts[0],
      });
      expect(duplicate.status()).toBe(201);
      expect(calls).toHaveLength(1);
      const wrongBinding = await page.request.post(`${origin}/api/sessions/s1/approvals`, {
        data: { ...posts[0], bindingId: "old-connection", actionId: "stale-action" },
      });
      expect(wrongBinding.status()).toBe(409);
      const legacyAction = await page.request.post(`${origin}/api/sessions/s1/approvals`, {
        data: { requestId: "native-b", decision: "allow" },
      });
      expect(legacyAction.status()).toBe(422);
      expect(calls).toHaveLength(1);
      // A held response cannot submit twice and cannot mutate another session's UI.
      hold = true;
      await page
        .getByRole("button", { name: "Deny", exact: true })
        .evaluate((button: HTMLButtonElement) => {
          button.click();
          button.click();
        });
      await page
        .getByText("Delivery unknown — automatic retry disabled", { exact: true })
        .waitFor();
      expect(calls).toHaveLength(2);
      holdReplay = true;
      await page.getByRole("button", { name: "Refresh approvals", exact: true }).click();
      for (let i = 0; i < 100 && !releaseReplay; i++) await Bun.sleep(10);
      expect(releaseReplay).toBeDefined();
      holdReplay = false;
      expect(await page.getByRole("button", { name: "Approve", exact: true }).count()).toBe(0);
      await append("other", "s2");
      await page.getByRole("button", { name: "Switch session", exact: true }).click();
      await page.getByRole("heading", { name: "Tool other", exact: true }).waitFor();
      release?.();
      hold = false;
      await page.waitForTimeout(100);
      releaseReplay?.();
      expect(await page.getByRole("heading", { name: "Tool other", exact: true }).count()).toBe(1);
      await page.getByRole("button", { name: "Switch session", exact: true }).click();
      await page.getByRole("button", { name: "Approval history (2)", exact: true }).click();
      await page.getByText(`Resolved: deny · ${at}`, { exact: true }).waitFor();
      await append("legacy", "s1", true);
      await page.getByText("Historical approvals are not actionable", { exact: true }).waitFor();
      expect(await page.getByRole("button", { name: "Approve", exact: true }).count()).toBe(0);
      outcome = "stale";
      await append("stale");
      await page.getByRole("button", { name: "Approve", exact: true }).click();
      await page.getByText("Unavailable: stale", { exact: true }).waitFor();
      outcome = "throw";
      await append("unknown");
      await page.getByRole("button", { name: "Approve", exact: true }).click();
      await page
        .getByText("Delivery unknown — automatic retry disabled", { exact: true })
        .waitFor();
      await page.reload();
      await page
        .getByText("Delivery unknown — automatic retry disabled", { exact: true })
        .waitFor();
      expect(await page.getByRole("button", { name: "Approve", exact: true }).count()).toBe(0);
      expect(calls).toHaveLength(4);
      // Miss both lifecycle SSE and the recovery GET after an ambiguous POST.
      dropLifecycle = true;
      await append("recover");
      await page.getByRole("button", { name: "Refresh approvals", exact: true }).click();
      await page.getByRole("heading", { name: "Tool recover", exact: true }).waitFor();
      failReplay = true;
      await page.getByRole("button", { name: "Approve", exact: true }).click();
      await page.getByText("Approval state could not be refreshed", { exact: true }).waitFor();
      await page.getByText("Approval delivery may have occurred", { exact: true }).waitFor();
      expect(await page.getByRole("button", { name: "Approve", exact: true }).isEnabled()).toBe(
        false,
      );
      expect(await page.getByRole("button", { name: "Deny", exact: true }).isEnabled()).toBe(false);
      expect(calls).toHaveLength(5);
      expect(
        (await buffer.replay("s1")).approvals?.find((record) => record.approvalId === "recover")
          ?.state,
      ).toBe("delivery_unknown");
      await page.getByRole("button", { name: "Switch session", exact: true }).click();
      await page.getByText("Selected s2", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Switch session", exact: true }).click();
      await page.getByText("Approval state could not be refreshed", { exact: true }).waitFor();
      expect(await page.getByRole("button", { name: "Approve", exact: true }).isEnabled()).toBe(
        false,
      );
      // An authoritative retry reads only; it does not repeat the provider decision.
      failReplay = false;
      await page.getByRole("button", { name: "Retry approval refresh", exact: true }).click();
      await page
        .getByRole("heading", { name: "Tool recover", exact: true })
        .waitFor({ state: "hidden" });
      expect(calls).toHaveLength(5);
      // Failed first replay must show an explicit recoverable state, not a blank panel.
      failReplay = true;
      await page.reload();
      await page.getByText("Approval state could not be refreshed", { exact: true }).waitFor();
      expect(await page.getByRole("button", { name: "Approve", exact: true }).count()).toBe(0);
      failReplay = false;
      await page.getByRole("button", { name: "Retry approval refresh", exact: true }).click();
      await page
        .getByText("Approval state could not be refreshed", { exact: true })
        .waitFor({ state: "hidden" });
      await page
        .getByText("Delivery unknown — automatic retry disabled", { exact: true })
        .nth(1)
        .waitFor();
      expect(
        await page
          .getByText("Delivery unknown — automatic retry disabled", { exact: true })
          .count(),
      ).toBe(2);
      expect(calls).toHaveLength(5);
      expect(errors).toEqual([]);
    } finally {
      release?.();
      releaseReplay?.();
      await browser.close();
      for (const response of streams.keys()) response.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  },
  30000,
);
