import { Database } from "bun:sqlite";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { latestMigrationId } from "../packages/daemon/src/db/migrations";
import { createWorkerDbClient } from "../packages/daemon/src/db/worker/db-client";
import {
  mergeConversationItem,
  projectConversationEvent,
} from "../packages/daemon/src/sessions/conversation-store";
import { consumeAppendedJsonl } from "../packages/daemon/src/terminal/jsonl-tail";
import { runtimeJsonlPages } from "../packages/daemon/src/terminal/runtime-jsonl-reader";
import { RmuxControlTerminalBackend } from "../packages/daemon/src/terminal/rmux-terminal-backend";
import type { RuntimeEvent } from "@agent-canvas/shared";

const directory = await mkdtemp(join(tmpdir(), "canvas-history-io-"));
const path = join(directory, "db.sqlite");
const db = new Database(path, { create: true });
initializeDaemonDatabase(db);
const base = {
  sessionId: "performance",
  providerInstanceId: "p",
  providerKind: "codex-cli",
  timestamp: "now",
  type: "tool_call",
  toolCallId: "t",
  name: "shell",
  status: "in_progress",
  outputMode: "delta",
} as const;
function projectionTrial(compact: boolean) {
  const memory = new Database(":memory:");
  initializeDaemonDatabase(memory);
  let bytes = 0;
  const started = performance.now();
  try {
    for (let i = 0; i < 512; i++) {
      const event = { ...base, output: "x".repeat(2048) };
      memory.transaction(() => {
        if (compact) projectConversationEvent(memory, event, i + 1);
        else {
          const previous = memory
            .prepare("SELECT event_json FROM conversation_items WHERE session_id=? AND item_key=?")
            .get(base.sessionId, "tool") as { event_json: string } | undefined;
          const snapshot = mergeConversationItem(
            previous && JSON.parse(previous.event_json),
            event,
          );
          const json = JSON.stringify(snapshot);
          memory
            .prepare(
              "INSERT INTO conversation_items VALUES(?,?,?,?,?) ON CONFLICT(session_id,item_key) DO UPDATE SET last_sequence=excluded.last_sequence,event_json=excluded.event_json",
            )
            .run(base.sessionId, "tool", 1, i + 1, json);
        }
        const row = memory
          .prepare("SELECT SUM(length(CAST(event_json AS BLOB))) AS n FROM conversation_items")
          .get() as { n: number };
        bytes += row.n;
      })();
    }
    return { elapsedMs: performance.now() - started, cumulativeTimelineJsonBytes: bytes };
  } finally {
    memory.close();
  }
}
const projections = Array.from({ length: 3 }, () => ({
  before: projectionTrial(false),
  after: projectionTrial(true),
}));
// A controlled catch-up workload. These are synthetic records, not provider acceptance.
const transcript = join(directory, "transcript.jsonl");
const line =
  JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: "x".repeat(1024) }] },
  }) + "\n";
await writeFile(transcript, line.repeat(50_000));
const reader = createWorkerDbClient({
  databasePath: path,
  expectedMigrationId: latestMigrationId(),
  readonly: true,
});
const writer = createWorkerDbClient({
  databasePath: path,
  expectedMigrationId: latestMigrationId(),
});
await Promise.all([reader.ready, writer.ready]);
const terminal = new RmuxControlTerminalBackend(`history-io-${process.pid}`, "/bin/cat", [], {
  cwd: directory,
  env: process.env,
  cols: 100,
  rows: 30,
});
const pending = new Map<
  string,
  { start: number; resolve: (ms: number) => void; reject: (error: Error) => void }
>();
let output = "",
  markerId = 0;
terminal.onData((chunk) => {
  output = (output + chunk).slice(-8192);
  for (const [marker, request] of pending)
    if (output.includes(marker)) {
      pending.delete(marker);
      request.resolve(performance.now() - request.start);
    }
});
async function echo() {
  const marker = `IO_${++markerId}_END`;
  const answer = new Promise<number>((resolve, reject) =>
    pending.set(marker, { start: performance.now(), resolve, reject }),
  );
  const timeout = setTimeout(() => {
    pending.get(marker)?.reject(new Error("PTY echo timeout"));
    pending.delete(marker);
  }, 5000);
  terminal.write(`${marker}\r`);
  try {
    return await answer;
  } finally {
    clearTimeout(timeout);
  }
}
const delay = monitorEventLoopDelay({ resolution: 1 });
try {
  await Bun.sleep(100);
  for (let i = 0; i < 5; i++) await echo();
  const blockedEcho = echo();
  const beforeStart = performance.now();
  const synchronous = consumeAppendedJsonl(transcript, 0, (line) => JSON.parse(line));
  const baselineParseMs = performance.now() - beforeStart;
  const baselinePtyEchoMs = await blockedEcho;
  delay.enable();
  const latencies: number[] = [];
  let done = false,
    pages = 0,
    records = 0;
  const load = (async () => {
    for await (const page of runtimeJsonlPages(reader.client, {
      path: transcript,
      cursor: 0,
      sessionId: base.sessionId,
    })) {
      pages++;
      records += page.records.length;
      await writer.client.call("append_runtime_event", {
        event: { ...base, eventId: `load:${pages}`, output: "y".repeat(2048) } as RuntimeEvent,
      });
      await reader.client.call("read_conversation_history", {
        sessionId: base.sessionId,
        limit: 100,
      });
    }
  })().finally(() => {
    done = true;
  });
  while (!done) {
    latencies.push(await echo());
    await Bun.sleep(5);
  }
  await load;
  latencies.sort((a, b) => a - b);
  const percentile = (p: number) =>
    latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))];
  console.log(
    JSON.stringify(
      {
        syntheticProjection: projections,
        syntheticCatchUp: {
          fileBytes: Buffer.byteLength(line) * 50_000,
          linesBefore: synchronous.linesRead,
          recordsAfter: records,
          workerPages: pages,
          baselineParseMs,
        },
        actualPty: {
          harness: "rmux",
          child: "/bin/cat",
          baselinePtyEchoMs,
          samplesUnderWorkerLoad: latencies.length,
          p50Ms: percentile(0.5),
          p95Ms: percentile(0.95),
          p99Ms: percentile(0.99),
          maxMs: latencies.at(-1),
        },
        eventLoopUnderWorkerLoad: { p99Ms: delay.percentile(99) / 1e6, maxMs: delay.max / 1e6 },
      },
      null,
      2,
    ),
  );
} finally {
  delay.disable();
  terminal.kill();
  await Promise.all([reader.client.close(), writer.client.close()]);
  db.close();
  await rm(directory, { recursive: true, force: true });
}
