import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { query as nativeQuery } from "@anthropic-ai/claude-agent-sdk";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ProviderInstanceRecord,
  SessionRecord,
  FilesystemContextRecord,
  RuntimeEvent,
  RespondToApprovalRequest,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../../../db/schema";
import { createLoopbackDbClient } from "../../../db/worker/db-client";
import { persistContext } from "../../../contexts/store";
import { createSerialQueue } from "../../../system/serial-queue";
import { createAwaitedRuntimeEventIngress } from "../../../system/runtime-event-ingress";
import { createConversationService, type ConversationService } from "../../conversation-service";
import { conversationActiveTurn, conversationHistory } from "../../conversation-store";
import { conversationAnswer, enrichConversationAnswerResolution } from "../../conversation-answers";
import { createPersistentRuntimeEventBuffer } from "../../runtime-event-persistence";
import { createApprovalLifecycleService } from "../../approval-lifecycle-service";
import { listApprovals } from "../../approval-lifecycle-store";
import { PortableClaudeSessionStore } from "../../claude-relocation-session-store";
import {
  insertSession,
  getSession,
  updateSessionAdapterSessionId,
  listProviderSessionBindings,
  upsertProviderSessionBinding,
  updateProviderSessionBindingStatus,
  deleteProviderSessionBinding,
} from "../../store";
import { createProviderService, type ProviderService } from "../provider-service";
import { createClaudeSdkProvider } from "./claude-sdk-provider";

const live = process.env.AGENT_CANVAS_LIVE_CLAUDE_QUESTION === "1" ? test : test.skip;
live(
  "actual Claude question answer attachment and permission receipts survive SQLite reopen",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "canvas-claude-question-"));
    const cwd = join(directory, "workspace"),
      dbPath = join(directory, "state.sqlite");
    await mkdir(cwd);
    let db = new Database(dbPath);
    initializeDaemonDatabase(db);
    const timestamp = new Date().toISOString();
    const session: SessionRecord = {
      id: crypto.randomUUID(),
      hostId: "local",
      contextId: "question-proof",
      runtimeAdapter: "claude-code",
      status: "created",
      title: "Disposable Claude question",
      prompt: "",
      createdAt: timestamp,
      updatedAt: timestamp,
      launchOptions: { runtimeMode: "approval-required" },
    };
    const context: FilesystemContextRecord = {
      id: "question-proof",
      hostId: "local",
      path: cwd,
      type: "arbitrary_directory",
      label: "Disposable",
      createdAt: timestamp,
      lastUsedAt: timestamp,
    };
    persistContext(db, context);
    insertSession(db, session);
    const instance: ProviderInstanceRecord = {
      id: "claude-question-native",
      kind: "claude-code",
      hostId: "local",
      label: "Native Claude question",
      transport: "claude-sdk",
      enabled: true,
      config: { settings: { disableAllHooks: true } },
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const store = new PortableClaudeSessionStore();
    const events: RuntimeEvent[] = [],
      failures: unknown[] = [];
    const nativeRequests: Array<{ tool: string; id: string; questionKeys?: string[] }> = [];
    const nativeQuestionAnswerKeys: string[][] = [];
    const lookup = () => getSession(db, session.id)!;
    const provider = createClaudeSdkProvider({
      instance,
      lookupSession: lookup,
      sessionStoreFor: () => store,
      updateAdapterSessionId: (id, nativeId) => {
        updateSessionAdapterSessionId(db, id, nativeId, new Date().toISOString());
        const binding = providers.getBinding(id);
        if (binding) providers.persistRuntimeBinding({ ...binding, adapterSessionId: nativeId });
      },
      runQuery: ({ prompt, options }) =>
        nativeQuery({
          prompt,
          options: {
            ...options,
            settingSources: [],
            settings: { disableAllHooks: true },
            canUseTool: async (tool, input, callback) => {
              nativeRequests.push({
                tool,
                id: callback.toolUseID,
                ...(tool === "AskUserQuestion"
                  ? {
                      questionKeys: (input.questions as Array<{ question: string }>).map(
                        (question) => question.question,
                      ),
                    }
                  : {}),
              });
              const canUseTool = options?.canUseTool;
              if (!canUseTool)
                throw new Error("Production Claude permission callback is unavailable.");
              const result = await canUseTool(tool, input, callback);
              if (tool === "AskUserQuestion" && result && result.behavior === "allow")
                nativeQuestionAnswerKeys.push(
                  Object.keys((result.updatedInput?.answers ?? {}) as Record<string, unknown>),
                );
              return result;
            },
          },
        }),
    });
    const providers: ProviderService = createProviderService({
      defaultProvider: provider,
      providersByInstanceId: new Map([[instance.id, provider]]),
      bindingStore: {
        load: () => listProviderSessionBindings(db),
        save: (binding) => upsertProviderSessionBinding(db, binding),
        updateStatus: (id, status) => updateProviderSessionBindingStatus(db, id, status),
        remove: (id) => deleteProviderSessionBinding(db, id),
      },
    });
    const client = createLoopbackDbClient(db),
      buffer = createPersistentRuntimeEventBuffer(db, client);
    const queue = createSerialQueue({ onError: (error) => failures.push(error) });
    const emit = createAwaitedRuntimeEventIngress({
      queue,
      activeTurn: (id) => conversationActiveTurn(db, id),
      ingest: async (raw) => {
        const event = enrichConversationAnswerResolution(db, raw);
        await buffer.append(event);
        events.push(event);
        await service.observe(event);
      },
    });
    const service: ConversationService = createConversationService({
      db,
      client,
      dataDir: directory,
      getSession: lookup,
      getContext: () => context,
      providers: () => providers,
      assertWritable: () => {},
      assertInputAllowed: () => {},
      emit,
    });
    const unsubscribe = providers.onEvent((event) => {
      void emit(event).catch((error) => failures.push(error));
    });
    let permissionDeliveries = 0;
    const respondApproval = createApprovalLifecycleService({
      client,
      now: () => new Date().toISOString(),
      respond: (saved, request, occurrence) => {
        permissionDeliveries++;
        return providers.respondToApproval(
          saved,
          request.requestId,
          request.decision,
          request.note,
          occurrence,
          request.choiceId,
        );
      },
      publish: (event, sequence) => {
        buffer.adopt(event, sequence);
        events.push(event);
      },
      applyAttention: () => {},
    });
    const wait = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 75_000;
      while (Date.now() < deadline) {
        if (failures.length) throw failures[0];
        if (predicate()) return;
        await Bun.sleep(50);
      }
      throw new Error(
        `Native Claude acceptance timed out: ${label}; last events ${events
          .slice(-12)
          .map((event) => event.type)
          .join(",")}`,
      );
    };
    try {
      providers.start(lookup(), context, {
        runtimeAdapter: "claude-code",
        providerInstanceId: instance.id,
        prompt: "",
        mode: "real",
        launchOptions: session.launchOptions,
      });
      const binding = providers.getBinding(session.id)!;
      const catalog = await provider.discoverCatalog(binding);
      expect(catalog.capabilities?.questionAttachments).toBe(true);
      const marker = `CANVAS-CLAUDE-${crypto.randomUUID()}`;
      const uploaded = await service.upload(
        session.id,
        "answer-proof.txt",
        "text/plain",
        Buffer.from(marker),
      );
      const prompt =
        "Use AskUserQuestion exactly once to ask 'Which source should I use?' with the options Attached file and Skip. Wait for my answer; do not infer it or search for any files first. After I answer, use Read to read the file whose path is in my answer, then use Write to create proof.txt in the current working directory with exactly that file content. Request any needed permission normally. Reply only with the exact file content. Do not use Bash or modify any other files.";
      await service.submit(session.id, crypto.randomUUID(), {
        text: prompt,
        model: catalog.models.find((model) => model.id === "sonnet")?.id ?? catalog.currentModel,
      });
      await wait(
        () => events.some((event) => event.type === "user_input_request"),
        "actual AskUserQuestion callback",
      );
      const question = events.find(
        (event): event is Extract<RuntimeEvent, { type: "user_input_request" }> =>
          event.type === "user_input_request",
      )!;
      expect(question.questions).toHaveLength(1);
      const nativeQuestion = nativeRequests.find((request) => request.tool === "AskUserQuestion")!;
      expect(question.requestId.endsWith(`:${nativeQuestion.id}`)).toBe(true);
      expect(question.threadId).toBe(lookup().adapterSessionId);
      expect(question.turnId).toBeTruthy();
      const questionId = question.questions![0]!.id;
      const answers = {
        [questionId]: ["Use the uploaded file; its content is the requested answer."],
      };
      await service.answers(session.id, question.requestId, answers, {
        [questionId]: [uploaded.attachment.id!],
      });
      await expect(service.answers(session.id, question.requestId, answers)).rejects.toThrow(
        "no longer pending",
      );
      await expect(
        provider.respondToStructuredUserInput(binding, question.requestId, answers),
      ).rejects.toThrow("no longer pending");
      expect(nativeQuestionAnswerKeys).toEqual([nativeQuestion.questionKeys!]);
      const questionReceipt = service.answerReceipt(session.id, question.requestId).response;
      expect(questionReceipt.questions[0]?.attachments?.[0]?.id).toBe(uploaded.attachment.id);
      expect(JSON.stringify(questionReceipt)).not.toContain(directory);
      const accepted: RespondToApprovalRequest[] = [];
      const deadline = Date.now() + 75_000;
      while (!events.some((event) => event.type === "turn_finished") && Date.now() < deadline) {
        await queue.drain();
        for (const approval of listApprovals(db, session.id).filter(
          (record) => record.state === "pending",
        )) {
          expect(nativeRequests.some((request) => request.id === approval.requestId)).toBe(true);
          expect(
            await providers.respondToApproval(
              lookup(),
              approval.requestId,
              "allow",
              undefined,
              { approvalId: approval.approvalId, bindingId: "stale-binding" },
              "once",
            ),
          ).toEqual({ status: "stale" });
          const request: RespondToApprovalRequest = {
            requestId: approval.requestId,
            approvalId: approval.approvalId,
            bindingId: approval.bindingId,
            actionId: crypto.randomUUID(),
            decision: "allow",
            choiceId: "once",
          };
          const receipt = await respondApproval(lookup(), request);
          expect(receipt.state).toBe("resolved");
          const count = permissionDeliveries;
          expect(await respondApproval(lookup(), request)).toEqual(receipt);
          expect(permissionDeliveries).toBe(count);
          await expect(
            respondApproval(lookup(), { ...request, actionId: crypto.randomUUID() }),
          ).rejects.toThrow();
          accepted.push(request);
        }
        if (failures.length) throw failures[0];
        await Bun.sleep(50);
      }
      await wait(
        () => events.some((event) => event.type === "turn_finished"),
        "native result completion",
      );
      await queue.drain();
      expect(accepted.length).toBeGreaterThan(0);
      expect(await readFile(join(cwd, "proof.txt"), "utf8")).toBe(marker);
      expect(
        events.some(
          (event) =>
            event.type === "message_chunk" &&
            event.role === "assistant" &&
            event.text.includes(marker),
        ),
      ).toBe(true);
      expect(nativeRequests.some((request) => request.tool === "Write")).toBe(true);
      const nativeThreadId = lookup().adapterSessionId;
      unsubscribe();
      await providers.stop(lookup());
      await queue.drain();
      db.close();
      db = new Database(dbPath);
      expect(conversationAnswer(db, session.id, question.requestId)).toEqual(questionReceipt);
      const history = conversationHistory(db, session.id, undefined, 1000);
      const resolved = history.events.filter(
        (entry) =>
          entry.event.type === "user_input_resolved" &&
          entry.event.requestId === question.requestId,
      );
      expect(resolved).toHaveLength(1);
      expect(resolved[0]?.event).toMatchObject({
        requestId: question.requestId,
        threadId: question.threadId,
        turnId: question.turnId,
        response: questionReceipt,
      });
      expect(
        listApprovals(db, session.id).filter((approval) => approval.state === "resolved"),
      ).toHaveLength(accepted.length);
      expect(failures).toHaveLength(0);
      console.info(
        JSON.stringify({
          acceptance: "actual Claude AskUserQuestion attachment and permission receipts",
          nativeThreadId,
          turnId: question.turnId,
          questionRequestId: question.requestId,
          nativeQuestionToolUseId: nativeQuestion.id,
          attachmentId: uploaded.attachment.id,
          approvalIds: accepted.map((request) => request.approvalId),
          permissionDeliveries,
        }),
      );
    } finally {
      unsubscribe();
      await provider.stopSession(providers.getBinding(session.id)!);
      await queue.drain();
      db.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  180_000,
);
