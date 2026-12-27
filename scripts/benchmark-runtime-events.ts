import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { SseDelta } from "@agent-canvas/shared";
import { deriveSessionTimeline } from "../packages/control/src/data/session-timeline-model";
import { FleetStore } from "../packages/control/src/data/store";
import { limitUtf8Text } from "../packages/daemon/src/system/payload-limits";

// Synthetic load through the actual daemon, worker, HTTP SSE and control store.
// This report measures batching; it does not establish provider acceptance.
const destination = resolve(
  process.argv[2] ?? "docs/acceptance/runtime-events-benchmark-2026-10-02.json",
);
const nativeFetch = globalThis.fetch;
Object.assign(globalThis, { window: { setTimeout, clearTimeout, setInterval, clearInterval } });
const quantiles = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  return Object.fromEntries(
    [50, 95, 99, 100].map((percent) => [
      `p${percent}`,
      sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * percent) / 100))] ?? 0,
    ]),
  );
};
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
async function unusedPort() {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}
async function run(windowMs: number, byteCap: number) {
  const directory = mkdtempSync(join(tmpdir(), "runtime-event-benchmark-"));
  const config = { windowMs, byteCap, sessions: 4, deltas: 256, burst: 8, intervalMs: 4 };
  writeFileSync(join(directory, "input.json"), JSON.stringify(config));
  const base = `http://127.0.0.1:${await unusedPort()}`;
  globalThis.fetch = ((input, init) =>
    nativeFetch(
      typeof input === "string" && input.startsWith("/") ? base + input : input,
      init,
    )) as typeof fetch;
  const child = spawn("bun", ["--no-env-file", "packages/daemon/src/index.ts"], {
    env: {
      ...process.env,
      AGENT_CANVAS_DATA_DIR: join(directory, "state"),
      AGENT_CANVAS_DAEMON_PORT: base.split(":").at(-1),
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_ALLOWED_ROOTS: directory,
      AGENT_CANVAS_RUNTIME_BENCHMARK_DIR: directory,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (data) => {
    log = (log + data).slice(-16000);
  });
  child.stderr.on("data", (data) => {
    log = (log + data).slice(-16000);
  });
  const controller = new AbortController();
  const store = new FleetStore();
  let wireBytes = 0,
    notifications = 0;
  const firstVisibleMs: number[] = [],
    streamGapsMs: number[] = [],
    interactionMs: number[] = [];
  const lastVisible = new Map<string, number>(),
    rendered = new Map<string, number>(),
    visibleRequests = new Set<string>();
  const wireInteractionMs: number[] = [];
  const usageRows = new Map<
    string,
    { inputTokens: number; outputTokens: number; totalTokens: number }
  >();
  const sequences = new Map<string, number>();
  const identities: string[] = [],
    textBySession = new Map<string, string>();
  const unsubscribe = store.subscribe(() => {
    notifications++;
    for (const [sessionId, events] of Object.entries(store.snapshot.runtimeEvents)) {
      for (const event of events)
        if (event.type === "user_input_request" && !visibleRequests.has(event.requestId)) {
          visibleRequests.add(event.requestId);
          interactionMs.push(Date.now() - Date.parse(event.timestamp));
        }
      const textEvents = events.filter(
        (event) => event.type === "message_chunk" && event.role === "assistant",
      );
      const size = textEvents.reduce(
        (sum, event) => sum + (event.type === "message_chunk" ? event.text.length : 0),
        0,
      );
      if (size <= (rendered.get(sessionId) ?? 0)) continue;
      const at = Date.now(),
        prior = lastVisible.get(sessionId);
      if (prior) streamGapsMs.push(at - prior);
      else firstVisibleMs.push(at - Date.parse(textEvents[0]!.timestamp));
      lastVisible.set(sessionId, at);
      rendered.set(sessionId, size);
    }
  });
  try {
    const deadline = Date.now() + 45000;
    while (true) {
      if (child.exitCode !== null) throw new Error(`Daemon exited: ${log}`);
      try {
        if ((await nativeFetch(base + "/health")).ok) break;
      } catch {
        /* startup */
      }
      if (Date.now() > deadline) throw new Error(`Startup timeout: ${log}`);
      await Bun.sleep(50);
    }
    await Bun.sleep(1000);
    while (!existsSync(join(directory, "ready"))) {
      if (Date.now() > deadline) throw new Error(`Fixture startup timeout: ${log}`);
      await Bun.sleep(20);
    }
    // Track real, persisted session fixtures using the public control-client API.
    await Promise.all(
      Array.from({ length: config.sessions }, (_, index) =>
        store.seedRuntimeEvents(`runtime-benchmark-${index}`),
      ),
    );
    const response = await nativeFetch(base + "/api/events/stream?runtime_events=all", {
      signal: controller.signal,
    });
    if (!response.ok || !response.body) throw new Error(`SSE refused: ${response.status}`);
    const reading = (async () => {
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let pending = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        wireBytes += value.byteLength;
        pending += decoder.decode(value, { stream: true });
        let boundary: number;
        while ((boundary = pending.indexOf("\n\n")) >= 0) {
          const frame = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          const data = frame
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("\n");
          if (!data) continue;
          const delta = JSON.parse(data) as SseDelta;
          if (delta.kind === "runtime_event") {
            const event = delta.event;
            if (!event.sessionId.startsWith("runtime-benchmark-")) continue;
            if (delta.sequence <= (sequences.get(event.sessionId) ?? 0))
              throw new Error("Canonical delivery sequence repeated or regressed.");
            sequences.set(event.sessionId, delta.sequence);
            if (event.type === "message_chunk") {
              textBySession.set(
                event.sessionId,
                (textBySession.get(event.sessionId) ?? "") + event.text,
              );
              for (const occurrence of event.textBatch ?? [{ eventId: event.eventId }])
                identities.push(
                  JSON.stringify([
                    event.sessionId,
                    event.runtimeGenerationId,
                    event.threadId,
                    event.turnId,
                    event.itemId,
                    event.nativeItemId,
                    event.streamId,
                    occurrence.eventId,
                  ]),
                );
            }
            if (event.type === "user_input_request")
              wireInteractionMs.push(Date.now() - Date.parse(event.timestamp));
          }
          if (delta.kind === "usage" && delta.usage.sessionId.startsWith("runtime-benchmark-"))
            usageRows.set(delta.usage.id, {
              inputTokens: delta.usage.inputTokens,
              outputTokens: delta.usage.outputTokens,
              totalTokens: delta.usage.totalTokens,
            });
          store.applyDelta(delta);
        }
      }
    })();
    void reading.catch(() => {});
    writeFileSync(join(directory, "start"), "start");
    while (!existsSync(join(directory, "daemon.json"))) {
      if (Date.now() > deadline + 45000) throw new Error(`Trace timeout: ${log}`);
      await Bun.sleep(20);
    }
    await Bun.sleep(100);
    store.flushEmit();
    const daemon = JSON.parse(readFileSync(join(directory, "daemon.json"), "utf8"));
    const timing = daemon.databaseTimings as { queueWaitMs: number; execMs: number }[];
    const content = [...textBySession].sort(([a], [b]) => a.localeCompare(b));
    if (
      content.length !== config.sessions ||
      content.some(([, text]) => text !== ("x".repeat(124) + "🦋").repeat(config.deltas))
    )
      throw new Error("Rendered/wire content differs from the source trace.");
    for (const [id, text] of content) {
      if (!rendered.has(id)) {
        const summary = store.snapshot.sessions.find(
          (session) => session.id === id,
        )?.runtimeSummary;
        if (summary?.lastRootMessage !== limitUtf8Text(text, 512))
          throw new Error("Unopened session did not receive its committed activity checkpoint.");
        continue;
      }
      const renderedText = deriveSessionTimeline(store.snapshot.runtimeEvents[id])
        .entries.map((entry) =>
          entry.kind === "message" && entry.role === "assistant" ? entry.text : "",
        )
        .join("");
      if (renderedText !== text)
        throw new Error(
          `Control-store content differs from committed SSE: ${JSON.stringify({ id, expected: text.length, rendered: renderedText.length, events: store.snapshot.runtimeEvents[id].length, first: store.snapshot.runtimeEvents[id][0] })}`,
        );
    }
    if (
      usageRows.size !== config.sessions ||
      [...usageRows.values()].some(
        (row) => row.inputTokens !== 32 || row.outputTokens !== 256 || row.totalTokens !== 288,
      )
    )
      throw new Error("Cumulative usage differs from source trace.");
    const result = {
      config,
      renderedSessions: rendered.size,
      unopenedSessions: config.sessions - rendered.size,
      ingestionCalls: daemon.ingestionCalls,
      databaseCalls: daemon.databaseCalls,
      databaseWrites: daemon.databaseWrites,
      canonicalBytes: daemon.canonicalBytes,
      wireBytes,
      notifications,
      queueAgeMs: quantiles(daemon.queueAgeMs),
      databaseWaitMs: quantiles(timing.map((item) => item.queueWaitMs)),
      databaseExecMs: quantiles(timing.map((item) => item.execMs)),
      firstVisibleMs: quantiles(firstVisibleMs),
      streamGapsMs: quantiles(streamGapsMs),
      interactionMs: quantiles(interactionMs),
      wireInteractionMs: quantiles(wireInteractionMs),
      contentHash: hash(JSON.stringify(content)),
      nativeIdentityHash: hash(identities.sort().join("\n")),
      usageHash: hash(JSON.stringify([...usageRows].sort())),
      occurrences: identities.length,
    };
    console.log(JSON.stringify(result));
    return result;
  } finally {
    controller.abort();
    unsubscribe();
    store.disconnect();
    child.kill("SIGTERM");
    await Promise.race([
      new Promise<void>((done) => child.once("exit", () => done())),
      Bun.sleep(5000),
    ]);
    if (child.exitCode === null) child.kill("SIGKILL");
    rmSync(directory, { recursive: true, force: true });
    globalThis.fetch = nativeFetch;
  }
}
const baseline = [];
for (let repeat = 0; repeat < 3; repeat++) baseline.push(await run(0, 2048));
const candidates = [];
for (const windowMs of [10, 20, 33, 50])
  for (const byteCap of [2048, 4096, 8192]) candidates.push(await run(windowMs, byteCap));
const bounds = Object.fromEntries(
  ["firstVisibleMs", "streamGapsMs", "interactionMs"].map((metric) => [
    metric,
    Math.max(
      ...baseline.map((item) => (item[metric as keyof typeof item] as Record<string, number>).p100),
    ),
  ]),
);
const selected = candidates.find(
  (candidate) =>
    candidate.ingestionCalls < Math.min(...baseline.map((item) => item.ingestionCalls)) &&
    Object.entries(bounds).every(
      ([metric, maximum]) =>
        (candidate[metric as keyof typeof candidate] as Record<string, number>).p100 <= maximum,
    ),
);
mkdirSync(resolve(destination, ".."), { recursive: true });
writeFileSync(
  destination,
  JSON.stringify(
    {
      measuredAt: new Date().toISOString(),
      workload:
        "Synthetic explicit identities through actual daemon worker/SSE/FleetStore; no real-provider acceptance claims",
      visibility:
        "First token, stream gaps and interaction latency measure public FleetStore notifications with its 33ms batching, not browser paint. Database writes count SQLite total_changes row mutations; database timings include all daemon worker calls during the trace.",
      latencyRule:
        "Candidate maximum must fit observed maximum across three unbatched baselines. Choose smallest window, then cap.",
      baseline,
      candidates,
      bounds,
      selected: selected?.config ?? null,
    },
    null,
    2,
  ),
);
console.log(`Report: ${destination}; selected ${JSON.stringify(selected?.config ?? null)}`);
