import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RuntimeEvent, SessionRecord } from "@agent-canvas/shared";
import type { DbOpTiming } from "../db/worker/db-client";
import type { RuntimeEventCommit } from "../sessions/runtime-event-commit";

/** Opt-in synthetic load through the running daemon. Never provider acceptance. */
export function createRuntimeEventBenchmark(directory: string | undefined) {
  if (!directory) return;
  const config = JSON.parse(readFileSync(join(directory, "input.json"), "utf8")) as {
    windowMs: number;
    byteCap: number;
    sessions: number;
    deltas: number;
    burst: number;
    intervalMs: number;
  };
  let startedAt = 0;
  let ingestionCalls = 0,
    databaseWrites = 0,
    canonicalBytes = 0;
  const timings: DbOpTiming[] = [];
  const queueAgeMs: number[] = [];
  const submittedAt = new Map<string, number>();
  return {
    config,
    onTiming(timing: DbOpTiming) {
      if (startedAt) timings.push(timing);
    },
    enqueued(event: RuntimeEvent) {
      if (startedAt) submittedAt.set(event.eventId!, performance.now());
    },
    ingest(event: RuntimeEvent) {
      if (!startedAt || !event.sessionId.startsWith("runtime-benchmark-")) return;
      ingestionCalls++;
      queueAgeMs.push(performance.now() - (submittedAt.get(event.eventId!) ?? performance.now()));
      submittedAt.delete(event.eventId!);
    },
    committed(result: RuntimeEventCommit) {
      if (
        !startedAt ||
        !result.inserted ||
        !result.event.sessionId.startsWith("runtime-benchmark-")
      )
        return;
      databaseWrites += result.writeCount ?? 0;
      canonicalBytes += Buffer.byteLength(JSON.stringify(result.event));
    },
    async run(options: {
      hostId: string;
      insert: (session: SessionRecord) => void;
      push: (event: RuntimeEvent) => void;
      drain: () => Promise<void>;
    }) {
      const ids = Array.from(
        { length: config.sessions },
        (_, index) => `runtime-benchmark-${index}`,
      );
      const make = (
        sessionId: string,
        index: string,
        variant: Record<string, unknown>,
      ): RuntimeEvent =>
        ({
          sessionId,
          eventId: `${sessionId}:${index}`,
          runtimeGenerationId: "benchmark-generation",
          providerInstanceId: "benchmark-trace",
          providerKind: "codex-cli",
          threadId: `${sessionId}:thread`,
          turnId: `${sessionId}:turn`,
          timestamp: new Date().toISOString(),
          ...variant,
        }) as RuntimeEvent;
      for (const id of ids) {
        const at = new Date().toISOString();
        options.insert({
          id,
          hostId: options.hostId,
          contextId: "benchmark",
          runtimeAdapter: "codex-cli",
          status: "created",
          title: "Synthetic runtime benchmark",
          prompt: "",
          createdAt: at,
          updatedAt: at,
        });
      }
      writeFileSync(join(directory, "ready"), "ready");
      while (!existsSync(join(directory, "start"))) await Bun.sleep(20);
      startedAt = Date.now();
      for (const id of ids) {
        options.push(make(id, "starting", { type: "session_status", status: "starting" }));
        options.push(make(id, "turn", { type: "turn_started" }));
      }
      const text = "x".repeat(124) + "🦋";
      const usage = (id: string, outputTokens: number) =>
        make(id, `usage-${outputTokens}`, {
          type: "usage",
          replaceExisting: true,
          usage: {
            id: `${id}:usage`,
            sessionId: id,
            timestamp: new Date().toISOString(),
            source: "codex-cli-json",
            scope: "turn",
            cachedInputTokens: 0,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
            cacheWriteInputTokens: 0,
            reasoningOutputTokens: 0,
            inputTokens: 32,
            outputTokens,
            totalTokens: 32 + outputTokens,
          },
        });
      for (let offset = 0; offset < config.deltas; offset += config.burst) {
        for (const id of ids)
          for (let index = offset; index < Math.min(config.deltas, offset + config.burst); index++)
            options.push(
              make(id, String(index), {
                type: "message_chunk",
                role: "assistant",
                contentMode: "delta",
                itemId: "native-item",
                nativeItemId: "native-item",
                streamId: "native-stream",
                text,
              }),
            );
        if (offset === Math.floor(config.deltas / config.burst / 2) * config.burst)
          for (const id of ids) {
            options.push(
              make(id, "question", {
                type: "user_input_request",
                requestId: `${id}:question`,
                prompt: "Benchmark interaction",
              }),
            );
            options.push(
              make(id, "answer", { type: "user_input_resolved", requestId: `${id}:question` }),
            );
            options.push(usage(id, 128));
          }
        await Bun.sleep(config.intervalMs);
      }
      for (const id of ids) {
        options.push(usage(id, 256));
        options.push(make(id, "finished", { type: "turn_finished", stopReason: "completed" }));
      }
      await options.drain();
      writeFileSync(
        join(directory, "daemon.json"),
        JSON.stringify(
          {
            workload: "synthetic identified native-envelope trace; no provider claims",
            config,
            startedAt,
            completedAt: Date.now(),
            ingestionCalls,
            databaseCalls: timings.length,
            databaseWrites,
            canonicalBytes,
            queueAgeMs,
            databaseTimings: timings,
          },
          null,
          2,
        ),
      );
    },
  };
}
