import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { SessionRecord, ProviderInstanceRecord, RuntimeEvent } from "@agent-canvas/shared";
import { RmuxControlTerminalBackend } from "../packages/daemon/src/terminal/rmux-terminal-backend";
import { terminalRuntimeEnv } from "../packages/daemon/src/terminal/runtime-args";
import { commandPath } from "../packages/daemon/src/system/commands";
import { createClaudeRuntimeFiles } from "../packages/daemon/src/terminal/claude-runtime-files";
import { createClaudeHookEventIngestor } from "../packages/daemon/src/terminal/claude-hook-events";
import { createClaudeTranscriptIngestor } from "../packages/daemon/src/terminal/claude-transcript-ingestion";
import { createMemoryJsonlCursorStore } from "../packages/daemon/src/terminal/jsonl-cursor-store";
import { initializeDaemonDatabase } from "../packages/daemon/src/db/schema";
import { createWorkerDbClient } from "../packages/daemon/src/db/worker/db-client";
import { latestMigrationId } from "../packages/daemon/src/db/migrations";
import { createPersistentRuntimeEventBuffer } from "../packages/daemon/src/sessions/runtime-event-persistence";
import { insertSession } from "../packages/daemon/src/sessions/store";
import { canonicalRootTurnHistory } from "../packages/daemon/src/sessions/canonical-read-views";
import { readWorkReportPage } from "../packages/daemon/src/work/evidence";
import { createCliRuntimeProvider } from "../packages/daemon/src/sessions/provider-runtime/cli-runtime-provider";
const dir = mkdtempSync(join(tmpdir(), "canvas-claude-sql-accept-"));
const db = new Database(join(dir, "db.sqlite"), { create: true });
initializeDaemonDatabase(db);
const timestamp = new Date().toISOString();
const session = {
  id: `sql-audit-${process.pid}`,
  hostId: "audit",
  contextId: "audit",
  runtimeAdapter: "claude-code",
  status: "running",
  title: "SQLite performance acceptance",
  prompt: "",
  createdAt: timestamp,
  updatedAt: timestamp,
} as SessionRecord;
const instance = {
  id: "claude-sql-audit",
  kind: "claude-code",
  hostId: "audit",
  label: "Actual Claude Code",
  transport: "claude-pty",
  config: {},
  enabled: true,
  createdAt: timestamp,
  updatedAt: timestamp,
} as ProviderInstanceRecord;
insertSession(db, session);
const writer = createWorkerDbClient({
  databasePath: join(dir, "db.sqlite"),
  expectedMigrationId: latestMigrationId(),
});
const reader = createWorkerDbClient({
  databasePath: join(dir, "db.sqlite"),
  expectedMigrationId: latestMigrationId(),
  readonly: true,
});
await Promise.all([writer.ready, reader.ready]);
const buffer = createPersistentRuntimeEventBuffer(db, writer.client, undefined, reader.client);
let admission = Promise.resolve();
let admissionError: unknown;
const binary = commandPath("claude");
if (!binary) throw new Error("Actual Claude executable missing");
let generation: string | undefined;
let reads = 0;
const lookupMs: number[] = [];
const events: RuntimeEvent[] = [];
let sequence = 0;
const makeProvider = () =>
  createCliRuntimeProvider({
    instance,
    dispatch: {
      start() {
        throw new Error("PTY started by fixture");
      },
      resume() {
        throw new Error("No resume in fixture");
      },
      fork() {
        throw new Error("No fork in fixture");
      },
      followUp() {
        throw new Error("No follow-up in fixture");
      },
      cleanup() {},
    },
    lookupSession: () =>
      ({
        ...session,
        runtimeSummary: generation ? { runtimeGenerationId: generation } : undefined,
      }) as SessionRecord,
    rootTurnHistory: (id, gen) => {
      reads++;
      const t = performance.now();
      const turns = canonicalRootTurnHistory(db, id, gen);
      lookupMs.push(performance.now() - t);
      return turns;
    },
  });
let provider = makeProvider();
provider.onEvent((event) => {
  generation = event.runtimeGenerationId;
  events.push(event);
  admission = admission
    .then(async () => {
      sequence = (await buffer.commit(event)).sequence;
    })
    .catch((error) => {
      admissionError = error;
    });
});
const state = {
  hookOffsets: createMemoryJsonlCursorStore(),
  hookSeen: new Map<string, Set<string>>(),
  transcriptSeen: new Map<string, Set<string>>(),
};
const files = createClaudeRuntimeFiles(dir, session, state);
const transcriptEntries: Record<string, unknown>[] = [];
const transcript = createClaudeTranscriptIngestor({
  reader: reader.client,
  transcriptSeen: state.transcriptSeen,
  transcriptOffsets: createMemoryJsonlCursorStore(),
  recordEvent() {},
  recordUsageBatch() {},
  eventAlreadyRecorded: () => false,
  async onTranscriptEntry(id, entry, sourceId) {
    transcriptEntries.push(entry);
    provider.ingestClaudeTranscriptEntry(id, entry, sourceId);
    await admission;
    if (admissionError) throw admissionError;
  },
});
const hookNames: string[] = [];
const ingest = createClaudeHookEventIngestor({
  reader: reader.client,
  state,
  recordEvent() {},
  updateSessionAdapterSessionId(_id, nativeId) {
    session.adapterSessionId = nativeId;
  },
  ingestTranscriptFromHookRecord: transcript.ingestTranscriptFromHookRecord,
  async onHookRecord(id, record, sourceId) {
    hookNames.push(String(record.input?.hook_event_name));
    provider.ingestClaudeHookRecord(id, record, sourceId);
    await admission;
    if (admissionError) throw admissionError;
  },
});
const terminal = new RmuxControlTerminalBackend(
  session.id,
  binary,
  [
    "--print",
    "--permission-mode",
    "default",
    "--setting-sources",
    "",
    "--settings",
    files.settingsPath,
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--tools",
    "",
    "--disable-slash-commands",
    "--system-prompt",
    "This is a performance acceptance test. Reply briefly.",
    "Reply with exactly SQL_AUDIT_OK.",
  ],
  { cwd: process.cwd(), env: terminalRuntimeEnv(undefined, "claude-code"), cols: 100, rows: 30 },
);
let output = "";
terminal.onData((data) => (output += data));
let exit: unknown;
terminal.onExit((code) => {
  exit = code;
});
try {
  const deadline = Date.now() + 90000;
  while (exit === undefined && Date.now() < deadline) {
    await ingest(session.id, files.hookLog);
    await Bun.sleep(250);
  }
  await ingest(session.id, files.hookLog);
  if (exit === undefined) throw new Error("Actual Claude timed out");
  await admission;
  if (admissionError) throw admissionError;
  const snapshot = await buffer.replay(session.id);
  const recovered = createPersistentRuntimeEventBuffer(db, writer.client, undefined, reader.client);
  const reset = await recovered.replay(session.id, sequence - 1);
  if (
    !snapshot.events.some(
      (item) => item.event.type === "message_chunk" && item.event.text.includes("SQL_AUDIT_OK"),
    ) ||
    !reset.reset ||
    reset.lastSequence !== sequence
  )
    throw new Error("Retained Claude restart snapshot failed");
  if ((db.prepare("SELECT COUNT(*) AS n FROM runtime_events").get() as { n: number }).n !== 0)
    throw new Error("Live Claude wrote SQL replay");
  const completion = snapshot.events.find(({ event }) => event.type === "turn_finished")?.event as
    | Extract<RuntimeEvent, { type: "turn_finished" }>
    | undefined;
  const storedCompletion = db
    .prepare(
      "SELECT event_json FROM conversation_items WHERE session_id = ? AND json_extract(event_json, '$.type') = 'turn_finished' ORDER BY last_sequence DESC LIMIT 1",
    )
    .get(session.id) as { event_json: string } | undefined;
  const reportPage = completion
    ? readWorkReportPage(db, session.id, {
        reportId: completion.eventId ?? `turn:${completion.turnId}`,
      })
    : undefined;
  if (
    !completion ||
    typeof JSON.parse(storedCompletion?.event_json ?? "{}").assistantTextItemKey !== "string" ||
    reportPage?.text !== "SQL_AUDIT_OK"
  )
    throw new Error(
      `Actual Claude referenced final report failed: ${JSON.stringify({ completion, storedCompletion, reportPage })}`,
    );
  const originalMessages = events.filter((e) => e.type === "message_chunk");
  const replay: RuntimeEvent[] = [];
  const callsBefore = reads;
  provider = makeProvider();
  provider.onEvent((e) => replay.push(e));
  for (const [n, entry] of transcriptEntries.entries())
    provider.ingestClaudeTranscriptEntry(session.id, entry, `actual-replay:${n}`);
  for (const [n, entry] of transcriptEntries.entries())
    provider.ingestClaudeTranscriptEntry(session.id, entry, `actual-replay-again:${n}`);
  const report = {
    provider: "Actual Claude Code",
    version:
      Bun.spawnSync([binary, "--version"])
        .stdout.toString()
        .match(/\d+\.\d+\.\d+ \(Claude Code\)/)?.[0] ?? "unknown",
    harness: "rmux 0.9.1",
    exit,
    hookNames,
    transcriptEntries: transcriptEntries.length,
    originalMessageCount: originalMessages.length,
    originalTurns: originalMessages.map((e) => e.turnId),
    replayTurns: replay.filter((e) => e.type === "message_chunk").map((e) => e.turnId),
    rootHistoryReadsDuringLiveIngestion: callsBefore,
    rootHistoryReadsDuringRepeatedActualReplay: reads - callsBefore,
    lookupMs,
    expectedOutputObserved: output.includes("SQL_AUDIT_OK"),
    rootTurnCount: canonicalRootTurnHistory(db, session.id, generation).length,
    canonicalAdmission: true,
    referencedFinalReport: true,
    readerWorker: true,
    restartReset: reset.reset,
    head: sequence,
    sqlReplayRows: 0,
  };
  console.log(JSON.stringify(report, null, 2));
  if (
    !report.expectedOutputObserved ||
    !transcriptEntries.length ||
    report.rootHistoryReadsDuringRepeatedActualReplay !== 1 ||
    !report.rootTurnCount ||
    report.replayTurns.some((turn) => !turn || turn !== report.originalTurns[0])
  )
    throw new Error("Actual Claude replay acceptance failed");
} finally {
  await terminal.stop();
  await Promise.all([writer.client.close(), reader.client.close()]);
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
