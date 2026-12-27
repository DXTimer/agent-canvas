import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { migrateConversation } from "../../../db/conversation-migration";
import { projectConversationEvent } from "../../conversation-store";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Writable } from "node:stream";
import { mkdtemp, mkdir, copyFile, chmod, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import type { RuntimeEvent, StartSessionInput } from "@agent-canvas/shared";
import { commandPath } from "../../../system/commands";
import { createCodexAppServerProvider } from "./codex-app-server-provider";

const childOnly = process.env.AGENT_CANVAS_LIVE_CODEX_ASYNC_CHILD === "1";
const live =
  process.env.AGENT_CANVAS_LIVE_CODEX_ASYNC_QUESTIONS === "1" || childOnly ? test : test.skip;
live(
  childOnly
    ? "actual Codex child reports installed native async-question availability"
    : "actual Codex asynchronous questions answer active/idle turns, survive reconnect and dismiss without native send",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "canvas-codex-async-")),
      cwd = join(directory, "workspace"),
      homePath = join(directory, "codex");
    const databasePath = join(directory, "projection.sqlite");
    let db = new Database(databasePath),
      sequence = 0;
    db.exec("CREATE TABLE runtime_events(session_id TEXT, seq INTEGER, event_json TEXT)");
    migrateConversation(db);
    const children: ChildProcessWithoutNullStreams[] = [];
    const events: RuntimeEvent[] = [];
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const nativeUsers: Array<{ threadId: string; turnId: string; itemId: string }> = [];
    const nativeQuestions: Array<{
      threadId: string;
      turnId: string;
      itemId: string;
      delivery: string;
    }> = [];
    let provider: ReturnType<typeof createCodexAppServerProvider> | undefined,
      binding: ReturnType<NonNullable<typeof provider>["startSession"]> | undefined;
    try {
      await mkdir(cwd);
      await mkdir(homePath, { mode: 0o700 });
      await copyFile(
        join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
        join(homePath, "auth.json"),
      );
      await chmod(join(homePath, "auth.json"), 0o600);
      await writeFile(join(homePath, "config.toml"), "[features]\nmulti_agent = true\n");
      const at = new Date().toISOString();
      const input: StartSessionInput = {
        session: {
          id: crypto.randomUUID(),
          hostId: "local",
          contextId: "async-proof",
          runtimeAdapter: "codex-cli",
          status: "created",
          title: "Native async questions",
          prompt: "",
          createdAt: at,
          updatedAt: at,
        },
        context: {
          id: "async-proof",
          hostId: "local",
          path: cwd,
          type: "arbitrary_directory",
          label: "Disposable",
          createdAt: at,
          lastUsedAt: at,
        },
        request: { runtimeAdapter: "codex-cli", prompt: "" },
      };
      const binary = commandPath("codex");
      expect(binary).toBeTruthy();
      const setup = () => {
        provider = createCodexAppServerProvider({
          instance: {
            id: "async-native",
            kind: "codex-cli",
            hostId: "local",
            label: "Native async",
            transport: "codex-app-server",
            enabled: true,
            config: {
              homePath,
              model: "gpt-6-astra",
              approvalPolicy: "never",
              sandbox: "read-only",
            },
            createdAt: at,
            updatedAt: at,
          },
          lookupSession: () => input.session,
          updateAdapterSessionId: (_id, nativeId) => {
            input.session.adapterSessionId = nativeId;
          },
          spawnAppServer: (path, env, args) => {
            const child = spawn(binary!, args!, {
              cwd: path,
              env,
              stdio: ["pipe", "pipe", "pipe"],
            });
            children.push(child);
            let outbound = "",
              inbound = "";
            const stdin = new Writable({
              write(chunk, _encoding, done) {
                outbound += String(chunk);
                let end;
                while ((end = outbound.indexOf("\n")) >= 0) {
                  const value = JSON.parse(outbound.slice(0, end));
                  outbound = outbound.slice(end + 1);
                  if (value.method)
                    requests.push({ method: value.method, params: value.params ?? {} });
                }
                child.stdin.write(chunk, done);
              },
            });
            child.stdin.on("error", () => undefined);
            child.stdout.setEncoding("utf8");
            child.stdout.on("data", (chunk) => {
              inbound += chunk;
              let end;
              while ((end = inbound.indexOf("\n")) >= 0) {
                const value = JSON.parse(inbound.slice(0, end));
                inbound = inbound.slice(end + 1);
                if (value.method === "item/completed" && value.params?.item?.type === "userMessage")
                  nativeUsers.push({
                    threadId: value.params.threadId,
                    turnId: value.params.turnId,
                    itemId: value.params.item.id,
                  });
                if (
                  value.method === "item/completed" &&
                  value.params?.item?.delivery === "async" &&
                  value.params.item.questions?.length
                )
                  nativeQuestions.push({
                    threadId: value.params.threadId,
                    turnId: value.params.turnId,
                    itemId: value.params.item.id,
                    delivery: value.params.item.delivery,
                  });
              }
            });
            return {
              stdin,
              stdout: child.stdout,
              stderr: child.stderr,
              on: child.on.bind(child),
              kill: child.kill.bind(child),
              pid: child.pid,
            };
          },
        });
        provider.onEvent((event) => {
          events.push(event);
          projectConversationEvent(db, event, ++sequence);
        });
        binding = input.session.adapterSessionId
          ? provider.resumeSession(input)
          : provider.startSession(input);
      };
      const wait = async (predicate: () => boolean, label: string) => {
        const end = Date.now() + 90_000;
        while (Date.now() < end) {
          if (predicate()) return;
          await Bun.sleep(50);
        }
        throw new Error(
          `Actual async acceptance timed out: ${label}; event types ${events
            .slice(-12)
            .map((event) => event.type)
            .join(",")}`,
        );
      };
      const questions = () =>
        events.filter(
          (event): event is Extract<RuntimeEvent, { type: "user_input_request" }> =>
            event.type === "user_input_request" && event.responseMode === "message",
        );
      const rootFinishes = () =>
        events.filter(
          (event): event is Extract<RuntimeEvent, { type: "turn_finished" }> =>
            event.type === "turn_finished" && !event.parentThreadId,
        );
      setup();
      await provider!.discoverCatalog(binding!);
      if (childOnly) {
        await provider!.sendStructuredTurn(binding!, {
          text: "Spawn exactly one child agent. Ask that child to inspect its own available tool definitions: if request_user_input_async is available, call it once asking 'Which child marker?' with options Teal and Rose, then finish CHILD QUESTION SENT. If that tool is not available, do not simulate it, use no substitute question tool, and finish exactly CHILD ASYNC TOOL UNAVAILABLE. The child must not spawn other agents or modify files. Wait for the child to finish and report its exact result. Do not ask any question yourself.",
        });
        await wait(() => rootFinishes().length === 1, "child capability probe and root completion");
        const childFinishes = events.filter(
          (event): event is Extract<RuntimeEvent, { type: "turn_finished" }> =>
            event.type === "turn_finished" && Boolean(event.parentThreadId),
        );
        expect(childFinishes.length).toBeGreaterThan(0);
        expect(
          childFinishes.every((event) => event.parentThreadId === input.session.adapterSessionId),
        ).toBe(true);
        // Installed rust-v0.153.4 spec_plan.rs:1161 excludes non-root agents.
        // The real child result corroborates that source gate; this is not child-answer acceptance.
        expect(
          events.some(
            (event) =>
              event.type === "message_chunk" &&
              Boolean(event.parentThreadId) &&
              event.role === "assistant" &&
              event.text.includes("CHILD ASYNC TOOL UNAVAILABLE"),
          ),
        ).toBe(true);
        expect(nativeQuestions).toHaveLength(0);
        expect(questions()).toHaveLength(0);
        console.info(
          JSON.stringify({
            acceptance: "actual Codex child async tool unavailable (native root-only gate)",
            nativeThreadId: input.session.adapterSessionId,
            rootTurnId: rootFinishes()[0]!.turnId,
            childThreadIds: [...new Set(childFinishes.map((event) => event.threadId))],
            childTurnIds: childFinishes.map((event) => event.turnId),
            nativeAsyncQuestions: nativeQuestions.length,
          }),
        );
        return;
      }
      const initialSubmissionId = crypto.randomUUID();
      await provider!.sendStructuredTurn(binding!, {
        submissionId: initialSubmissionId,
        text: "Use the native request_user_input_async tool once to ask 'Which live marker should I use?' with suggested answers Cobalt and Amber. This missing preference must be asked using the actual async tool, not plain text or the synchronous question tool. After asking, run the harmless terminal command sleep 10 so you remain working while I answer. Then reply only with the selected marker if an answer has arrived. Do not modify files.",
      });
      await wait(() => questions().length === 1, "genuine native asynchronous root question");
      const active = questions()[0]!;
      expect(active.threadId).toBe(input.session.adapterSessionId);
      expect(active.parentThreadId).toBeUndefined();
      expect(
        nativeQuestions.some(
          (question) => question.itemId === active.itemId && question.turnId === active.turnId,
        ),
      ).toBe(true);
      expect(rootFinishes().some((event) => event.turnId === active.turnId)).toBe(false);
      await provider!.respondToStructuredUserInput(binding!, active.requestId, { "0": ["Cobalt"] });
      expect(
        requests.filter((request) => request.method === "turn/steer").at(-1)?.params,
      ).toMatchObject({ threadId: active.threadId, expectedTurnId: active.turnId });
      await wait(
        () => rootFinishes().some((event) => event.turnId === active.turnId),
        "active answered turn completion",
      );
      expect(
        events.some(
          (event) =>
            event.type === "message_chunk" &&
            event.role === "assistant" &&
            event.turnId === active.turnId &&
            event.text.includes("Cobalt"),
        ),
      ).toBe(true);
      expect(
        events.filter(
          (event) => event.type === "user_input_resolved" && event.requestId === active.requestId,
        ),
      ).toHaveLength(1);
      const activeNativeUsers = nativeUsers.filter((item) => item.turnId === active.turnId);
      expect(activeNativeUsers).toHaveLength(2);
      const userSnapshots = events.filter(
        (event): event is Extract<RuntimeEvent, { type: "message_chunk" }> =>
          event.type === "message_chunk" && event.role === "user" && event.turnId === active.turnId,
      );
      expect(new Set(userSnapshots.map((event) => event.itemId)).size).toBe(2);
      expect(
        userSnapshots.some(
          (event) =>
            event.itemId === `user:${active.turnId}` &&
            event.nativeItemId === activeNativeUsers[0]!.itemId &&
            event.submissionId === initialSubmissionId,
        ),
      ).toBe(true);
      expect(
        userSnapshots.find((event) => event.itemId === activeNativeUsers[1]!.itemId),
      ).toMatchObject({
        streamId: `${activeNativeUsers[1]!.itemId}:message`,
      });
      expect(
        userSnapshots.find((event) => event.itemId === activeNativeUsers[1]!.itemId)?.submissionId,
      ).toBeUndefined();
      const reconciled = await provider!.reconcileNativeTurn(binding!, active.turnId!);
      if (reconciled.state !== "completed")
        throw new Error("Exact answered turn did not reconcile completed");
      const historyUsers =
        reconciled.events?.filter(
          (event) => event.type === "message_chunk" && event.role === "user",
        ) ?? [];
      expect(historyUsers.map((event) => event.itemId)).toEqual([
        `user:${active.turnId}`,
        activeNativeUsers[1]!.itemId,
      ]);
      expect(historyUsers[0]?.nativeItemId).toBe(activeNativeUsers[0]!.itemId);
      for (const event of historyUsers) projectConversationEvent(db, event, ++sequence);
      db.close();
      db = new Database(databasePath);
      const persistedUsers = (
        db
          .query(
            "SELECT event_json FROM conversation_items WHERE session_id = ? AND json_extract(event_json, '$.type') = 'message_chunk' AND json_extract(event_json, '$.role') = 'user' AND json_extract(event_json, '$.turnId') = ? ORDER BY first_sequence",
          )
          .all(input.session.id, active.turnId!) as Array<{ event_json: string }>
      ).map((row) => JSON.parse(row.event_json) as RuntimeEvent);
      expect(persistedUsers).toHaveLength(2);
      expect(persistedUsers[0]).toMatchObject({
        itemId: `user:${active.turnId}`,
        nativeItemId: activeNativeUsers[0]!.itemId,
      });
      expect(persistedUsers[1]).toMatchObject({ itemId: activeNativeUsers[1]!.itemId });
      const mark = questions().length;
      await provider!.sendStructuredTurn(binding!, {
        text: "Use request_user_input_async twice in separate calls. First ask 'Which idle marker?' with suggested answers Jade and Ruby. Second ask 'Which optional marker?' with suggested answers One and Two. These are missing user preferences. Do not wait for answers and do not use any other tool. Finish this turn by replying exactly QUESTIONS PENDING. If I answer later, reply only with my chosen marker.",
      });
      await wait(
        () => questions().length === mark + 2 && rootFinishes().length === 2,
        "two unanswered async questions and normal completion",
      );
      const idle = questions().find((question) => question.prompt.includes("idle marker"))!,
        dismiss = questions().find((question) => question.prompt.includes("optional marker"))!;
      expect(idle).toBeDefined();
      expect(dismiss).toBeDefined();
      await provider!.stopSession(binding!);
      await new Promise<void>((resolve) => children.at(-1)!.once("exit", () => resolve()));
      setup();
      await provider!.discoverCatalog(binding!);
      const beforeDismiss = requests.filter((request) =>
        ["turn/start", "turn/steer"].includes(request.method),
      ).length;
      await provider!.dismissUserInput(binding!, dismiss.requestId);
      expect(
        requests.filter((request) => ["turn/start", "turn/steer"].includes(request.method)),
      ).toHaveLength(beforeDismiss);
      expect(
        events.filter(
          (event) => event.type === "user_input_resolved" && event.requestId === dismiss.requestId,
        ),
      ).toHaveLength(1);
      await expect(provider!.dismissUserInput(binding!, dismiss.requestId)).rejects.toThrow(
        "already resolved",
      );
      await provider!.respondToStructuredUserInput(binding!, idle.requestId, { "0": ["Jade"] });
      expect(
        requests.filter((request) => request.method === "turn/start").at(-1)?.params,
      ).toMatchObject({ threadId: idle.threadId });
      await wait(() => rootFinishes().length === 3, "reconnected idle answer new-turn completion");
      const answerTurn = rootFinishes().at(-1)!;
      expect(answerTurn.turnId).not.toBe(idle.turnId);
      expect(
        events.some(
          (event) =>
            event.type === "message_chunk" &&
            event.role === "assistant" &&
            event.turnId === answerTurn.turnId &&
            event.text.includes("Jade"),
        ),
      ).toBe(true);
      expect(
        events.filter(
          (event) => event.type === "user_input_resolved" && event.requestId === idle.requestId,
        ),
      ).toHaveLength(1);
      console.info(
        JSON.stringify({
          acceptance: "actual Codex async root questions",
          nativeThreadId: input.session.adapterSessionId,
          activeTurnId: active.turnId,
          idleQuestionTurnId: idle.turnId,
          idleAnswerTurnId: answerTurn.turnId,
          nativeQuestionIds: nativeQuestions.map((question) => question.itemId),
          activeNativeUserItemIds: activeNativeUsers.map((item) => item.itemId),
          rootCompletionCount: rootFinishes().length,
        }),
      );
    } finally {
      if (provider && binding) await provider.stopSession(binding);
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
          await Promise.race([
            new Promise<void>((resolve) => child.once("exit", () => resolve())),
            Bun.sleep(2_000),
          ]);
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }
      }
      db.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  240_000,
);
