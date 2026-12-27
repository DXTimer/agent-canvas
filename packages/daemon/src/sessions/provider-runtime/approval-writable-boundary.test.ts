import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type {
  ApprovalAdapterResult,
  RuntimeEvent,
  SessionRecord,
  StartSessionInput,
} from "@agent-canvas/shared";
import { createCodexAppServerProvider } from "./codex-app-server/codex-app-server-provider";
import { initializeDaemonDatabase } from "../../db/schema";
import { createLoopbackDbClient } from "../../db/worker/db-client";
import { createPersistentRuntimeEventBuffer } from "../runtime-event-persistence";
import { createApprovalLifecycleService } from "../approval-lifecycle-service";
import { getApproval } from "../approval-lifecycle-store";
import { insertSession } from "../store";
import { listAttention } from "../../attention/store";

const at = "2026-09-13T00:00:00.000Z";
async function until(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("Fixture boundary was not reached");
}
for (const transport of ["codex-app-server"] as const) {
  for (const scenario of [
    "destroyed",
    "ended",
    "callback-error",
    "backpressure-success",
    "close-before-callback",
    "error-before-callback",
    "exit-before-callback",
    "callback-then-close",
  ] as const) {
    test(`${transport} real Writable ${scenario} never resolves before confirmed completion`, async () => {
      const stdout = new PassThrough();
      let writes = 0;
      let completeWrite: ((error?: Error | null) => void) | undefined;
      const stdin = new Writable({
        highWaterMark: 1,
        write(chunk, _encoding, callback) {
          const message = JSON.parse(chunk.toString());
          if (message.id !== undefined && message.method) {
            const result =
              message.method === "thread/start"
                ? { thread: { id: "native" } }
                : message.method === "session/new"
                  ? { sessionId: "native" }
                  : message.method === "initialize"
                    ? { protocolVersion: 1, agentCapabilities: {} }
                    : {};
            queueMicrotask(() => stdout.write(`${JSON.stringify({ id: message.id, result })}\n`));
          } else if (message.id !== undefined) {
            writes++;
            completeWrite = callback;
            return;
          }
          callback();
        },
      });
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        kill() {
          return true;
        },
      });
      const session: SessionRecord = {
        id: `s-${transport}`,
        hostId: "local",
        contextId: "ctx",
        runtimeAdapter: "codex-cli",
        title: "Pipe boundary",
        prompt: "",
        status: "needs_attention",
        createdAt: at,
        updatedAt: at,
      };
      const input: StartSessionInput = {
        session,
        context: {
          id: "ctx",
          hostId: "local",
          path: process.cwd(),
          type: "repo_worktree",
          label: "Test",
          createdAt: at,
          lastUsedAt: at,
        },
        request: { runtimeAdapter: "codex-cli", prompt: "" },
      };
      const instance = {
        id: "provider",
        hostId: "local",
        kind: "codex-cli" as const,
        label: "Fixture",
        transport,
        enabled: true,
        config: { command: "fixture-never-spawned" },
        createdAt: at,
        updatedAt: at,
      };
      const provider = createCodexAppServerProvider({
        instance,
        lookupSession: () => session,
        spawnAppServer: () => child,
      });
      const events: RuntimeEvent[] = [];
      provider.onEvent((event) => events.push(event));
      const binding = provider.startSession(input);
      const db = new Database(":memory:");
      initializeDaemonDatabase(db);
      insertSession(db, session);
      try {
        await until(() =>
          events.some((event) => event.type === "session_status" && event.status === "running"),
        );
        stdout.write(
          `${JSON.stringify(
            transport === "codex-app-server"
              ? {
                  id: 501,
                  method: "item/commandExecution/requestApproval",
                  params: {
                    threadId: "native",
                    turnId: "turn",
                    itemId: "item",
                    command: "echo fixture",
                  },
                }
              : {
                  id: 501,
                  method: "session/request_permission",
                  params: {
                    sessionId: "native",
                    toolCall: { toolCallId: "tool", title: "Fixture tool", kind: "execute" },
                    options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
                  },
                },
          )}\n`,
        );
        await until(() => events.some((event) => event.type === "approval_request"));
        const approval = events.find((event) => event.type === "approval_request")!;
        if (approval.type !== "approval_request") throw new Error("Approval missing");
        const client = createLoopbackDbClient(db);
        const buffer = createPersistentRuntimeEventBuffer(db, client);
        await buffer.append(approval);
        if (scenario === "destroyed") stdin.destroy();
        if (scenario === "ended") stdin.end();
        const results: ApprovalAdapterResult[] = [];
        const service = createApprovalLifecycleService({
          client,
          now: () => at,
          respond: async (_session, request, occurrence) => {
            const result = await provider.respondToApproval(
              binding,
              request.requestId,
              request.decision,
              request.note,
              occurrence,
            );
            results.push(result);
            return result;
          },
          publish: () => {},
          applyAttention: () => {},
        });
        const request = {
          requestId: approval.requestId,
          approvalId: approval.approvalId!,
          bindingId: approval.bindingId!,
          actionId: "action",
          decision: "allow" as const,
        };
        const response = service(session, request).then(
          (record) => ({ record }),
          (error: Error) => ({ error }),
        );
        if (scenario !== "destroyed" && scenario !== "ended") {
          await until(() => writes === 1);
          expect(stdin.writableNeedDrain).toBe(true);
          expect(results).toEqual([]);
          expect(getApproval(db, request.approvalId)?.state).toBe("delivery_unknown");
          expect(listAttention(db, session.id)[0].state).toBe("open");
          expect(
            await provider.respondToApproval(binding, request.requestId, "allow", undefined, {
              approvalId: request.approvalId,
              bindingId: request.bindingId,
            }),
          ).toEqual({ status: "stale" });
          if (scenario === "callback-error") completeWrite!(new Error("EPIPE callback"));
          else if (scenario === "close-before-callback") {
            stdin.destroy();
            await new Promise((resolve) => setImmediate(resolve));
            completeWrite!();
          } else if (scenario === "error-before-callback") {
            stdin.destroy(new Error("EPIPE event"));
            await new Promise((resolve) => setImmediate(resolve));
            completeWrite!();
          } else if (scenario === "exit-before-callback") {
            child.emit("exit", 0, null);
            completeWrite!();
          } else if (scenario === "callback-then-close") {
            completeWrite!();
            stdin.destroy();
          } else completeWrite!();
        }
        const settled = await response;
        const accepted = scenario === "backpressure-success";
        expect("record" in settled).toBe(accepted);
        expect(results).toEqual(accepted ? [{ status: "accepted" }] : []);
        expect(writes).toBe(scenario === "destroyed" || scenario === "ended" ? 0 : 1);
        expect(getApproval(db, request.approvalId)?.state).toBe(
          accepted ? "resolved" : "delivery_unknown",
        );
        expect(listAttention(db, session.id)[0].state).toBe(accepted ? "resolved" : "open");
        if (!accepted) {
          await expect(service(session, request)).rejects.toThrow("delivery_unknown");
          expect(
            (await createPersistentRuntimeEventBuffer(db, client).replay(session.id)).approvals?.[0]
              .state,
          ).toBe("delivery_unknown");
        }
        expect(
          events.some(
            (event) => event.type === "notice" && event.text.startsWith("Approval allowed"),
          ),
        ).toBe(accepted);
      } finally {
        completeWrite?.();
        void provider.stopSession(binding);
        stdin.destroy();
        stdout.destroy();
        db.close();
      }
    });
  }
}
