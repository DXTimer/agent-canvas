import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  RuntimeEvent,
  SessionRecord,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { latestMigrationId } from "../db/migrations";
import { createWorkerDbClient } from "../db/worker/db-client";
import { createCodexAppServerProvider } from "./provider-runtime/codex-app-server/codex-app-server-provider";
import { createProviderService } from "./provider-runtime/provider-service";
import { createConversationService } from "./conversation-service";
import { conversationHistory } from "./conversation-store";
import { runtimeEventChunks } from "./runtime-event-chunks";
import { limitRuntimeEvent } from "../system/payload-limits";

const live = process.env.AGENT_CANVAS_LIVE_CONVERSATION === "1" ? test : test.skip;
live(
  "real Codex queued submissions survive worker persistence, replay-window pruning and database reopen",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "canvas-conversation-live-"));
    const path = join(directory, "state.sqlite");
    const db = new Database(path);
    initializeDaemonDatabase(db);
    const worker = createWorkerDbClient({
      databasePath: path,
      expectedMigrationId: latestMigrationId(),
    });
    await worker.ready;
    const at = new Date().toISOString();
    const instance: ProviderInstanceRecord = {
      id: "codex-live",
      kind: "codex-cli",
      hostId: "local",
      label: "Codex live",
      transport: "codex-app-server",
      config: {},
      enabled: true,
      createdAt: at,
      updatedAt: at,
    };
    const session: SessionRecord = {
      id: crypto.randomUUID(),
      hostId: "local",
      contextId: "temporary",
      runtimeAdapter: "codex-cli",
      status: "created",
      title: "Conversation live acceptance",
      prompt: "",
      createdAt: at,
      updatedAt: at,
    };
    const context: FilesystemContextRecord = {
      id: "temporary",
      hostId: "local",
      path: directory,
      type: "arbitrary_directory",
      label: "Disposable acceptance workspace",
      createdAt: at,
      lastUsedAt: at,
    };
    const provider = createCodexAppServerProvider({
      instance,
      lookupSession: () => session,
      updateAdapterSessionId: (_id, id) => {
        session.adapterSessionId = id;
      },
    });
    const providers = createProviderService({
      defaultProvider: provider,
      providersByInstanceId: new Map([[instance.id, provider]]),
    });
    let chain = Promise.resolve();
    const failures: unknown[] = [];
    const events: RuntimeEvent[] = [];
    const service = createConversationService({
      db,
      client: worker.client,
      dataDir: directory,
      getSession: () => session,
      getContext: () => context,
      providers: () => providers,
      assertWritable: () => {},
      assertInputAllowed: () => {},
      emit: async () => {},
    });
    providers.onEvent((event) => {
      chain = chain
        .then(async () => {
          for (const chunk of runtimeEventChunks(event)) {
            const bounded = limitRuntimeEvent(chunk);
            await worker.client.call("append_runtime_event", { event: bounded, cap: 5 });
            events.push(bounded);
            await service.observe(bounded);
          }
        })
        .catch((error) => {
          failures.push(error);
        });
    });
    async function until(predicate: () => boolean, label: string) {
      const deadline = Date.now() + 45_000;
      while (!predicate() && Date.now() < deadline) {
        if (failures.length) throw failures[0];
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (!predicate())
        throw new Error(
          `Timed out waiting for ${label}; event kinds=${events.map((event) => event.type).join(",")}`,
        );
    }
    try {
      providers.start(session, context, {
        runtimeAdapter: "codex-cli",
        providerInstanceId: instance.id,
        prompt: "",
      });
      await until(() => Boolean(session.adapterSessionId), "native thread");
      const state = await service.state(session.id);
      expect(state.catalog.models.length).toBeGreaterThan(0);
      await service.submit(session.id, "first", {
        text: "Reply with exactly: canvas-durable-first. Do not call tools.",
      });
      await service.submit(session.id, "second", {
        text: "Reply with exactly: canvas-durable-second. Do not call tools.",
      });
      await until(
        () =>
          events.filter((event) => event.type === "turn_finished" && !event.parentThreadId)
            .length === 2,
        "two queued native turns",
      );
      await chain;
      const final = await service.state(session.id);
      expect(final.submissions.map((submission) => submission.state)).toEqual(["sent", "sent"]);
      expect(final.submissions.every((submission) => submission.providerTurnId)).toBe(true);
      const page = await service.history(session.id);
      const assistants = page.events
        .filter(({ event }) => event.type === "message_chunk" && event.role === "assistant")
        .map(({ event }) => (event as Extract<RuntimeEvent, { type: "message_chunk" }>).text);
      expect(assistants.some((text) => text.includes("canvas-durable-first"))).toBe(true);
      expect(assistants.some((text) => text.includes("canvas-durable-second"))).toBe(true);
      const users = page.events.filter(
        ({ event }) => event.type === "message_chunk" && event.role === "user",
      );
      expect(users).toHaveLength(2);
      const nativeIds = final.submissions.map((submission) => submission.providerTurnId);
      expect(new Set(nativeIds).size).toBe(2);
      const reopened = new Database(path, { readonly: true });
      try {
        expect(conversationHistory(reopened, session.id)).toEqual(page);
      } finally {
        reopened.close();
      }
      console.log(
        JSON.stringify({
          provider: "codex app-server",
          scenario: "two durable queued turns + 5-event live retention + database reopen",
          turnCount: 2,
          items: page.events.length,
          lastSequence: page.lastSequence,
        }),
      );
    } finally {
      await providers.stop(session);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await chain;
      await worker.client.close();
      db.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  120_000,
);
