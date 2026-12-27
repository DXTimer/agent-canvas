import { closeSync, existsSync, openSync, readSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { SessionRecord } from "@agent-canvas/shared";
import {
  codexUsageRecordId,
  extractCodexUsageRecord,
  type UsageAccountingRecord,
} from "../runtime/usage-accounting";
import { findCodexSessionFileById } from "../terminal/codex-session-discovery";

type RecordUsage = (
  sessionId: string,
  usage: UsageAccountingRecord,
  options?: { raw?: unknown; idSeed?: string },
) => void;

export function createUsageBackfillActions({
  rawEventDir,
  runtimeDir,
  listSessions,
  recordUsage,
  ingestKnownClaudeRuntimeFiles,
  ingestRuntimeUsageEvents,
}: {
  rawEventDir: string;
  runtimeDir: string;
  listSessions: () => SessionRecord[];
  recordUsage: RecordUsage;
  ingestKnownClaudeRuntimeFiles: () => void;
  /** Awaited: its writes go through the worker, one session at a time. */
  ingestRuntimeUsageEvents?: (options?: { fromScratch?: boolean }) => Promise<void> | void;
}) {
  const backfillUsage = async (options: { fromScratch?: boolean } = {}) => {
    const sessions = listSessions();
    const codexSessions = sessions.filter((session) => session.runtimeAdapter === "codex-cli");
    const codexSessionIds = new Set(codexSessions.map((session) => session.id));

    backfillCodexRawEvents(rawEventDir, codexSessionIds, recordUsage);
    backfillCodexRuntimeEvents(runtimeDir, codexSessionIds, recordUsage);
    backfillCodexSessionFiles(codexSessions, recordUsage);
    ingestKnownClaudeRuntimeFiles();
    await ingestRuntimeUsageEvents?.(options);
  };

  return { backfillUsage };
}

function backfillCodexRawEvents(
  rawEventDir: string,
  sessionIds: Set<string>,
  recordUsage: RecordUsage,
) {
  if (!existsSync(rawEventDir)) return;
  for (const entry of readdirSync(rawEventDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl") || entry.name.endsWith(".usage.jsonl")) {
      continue;
    }
    const sessionId = basename(entry.name, ".jsonl");
    if (!sessionIds.has(sessionId)) continue;
    ingestRawEventEnvelopeFile(sessionId, join(rawEventDir, entry.name), recordUsage);
  }
}

function backfillCodexRuntimeEvents(
  runtimeDir: string,
  sessionIds: Set<string>,
  recordUsage: RecordUsage,
) {
  const codexRuntimeDir = join(runtimeDir, "codex-cli");
  if (!existsSync(codexRuntimeDir)) return;
  for (const sessionEntry of readdirSync(codexRuntimeDir, { withFileTypes: true })) {
    if (!sessionEntry.isDirectory() || !sessionIds.has(sessionEntry.name)) continue;
    const sessionDir = join(codexRuntimeDir, sessionEntry.name);
    for (const runEntry of readdirSync(sessionDir, { withFileTypes: true })) {
      if (!runEntry.isDirectory()) continue;
      const eventsPath = join(sessionDir, runEntry.name, "events.jsonl");
      if (existsSync(eventsPath)) ingestCodexEventFile(sessionEntry.name, eventsPath, recordUsage);

      const terminalPath = join(sessionDir, runEntry.name, "terminal.log");
      if (existsSync(terminalPath))
        ingestCodexTerminalLog(sessionEntry.name, terminalPath, recordUsage);
    }
  }
}

function ingestRawEventEnvelopeFile(sessionId: string, path: string, recordUsage: RecordUsage) {
  forEachLine(path, (line) => {
    try {
      const envelope = JSON.parse(line) as Record<string, unknown>;
      const value =
        envelope.value && typeof envelope.value === "object"
          ? (envelope.value as Record<string, unknown>)
          : undefined;
      const event =
        value?.event && typeof value.event === "object"
          ? (value.event as Record<string, unknown>)
          : undefined;
      if (!event) return;
      recordCodexUsageEvent(sessionId, event, recordUsage);
    } catch {
      // Ignore malformed historical diagnostics; live ingestion handles new failures.
    }
  });
}

function backfillCodexSessionFiles(sessions: SessionRecord[], recordUsage: RecordUsage) {
  for (const session of sessions) {
    if (session.runtimeAdapter !== "codex-cli" || !session.adapterSessionId) continue;
    const path = findCodexSessionFileById(session.adapterSessionId);
    if (path) ingestCodexEventFile(session.id, path, recordUsage);
  }
}

function ingestCodexEventFile(sessionId: string, path: string, recordUsage: RecordUsage) {
  forEachLine(path, (line) => {
    try {
      recordCodexUsageEvent(sessionId, JSON.parse(line) as Record<string, unknown>, recordUsage);
    } catch {
      // Ignore malformed historical runtime lines.
    }
  });
}

function ingestCodexTerminalLog(sessionId: string, path: string, recordUsage: RecordUsage) {
  forEachLine(path, (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return;
    try {
      recordCodexUsageEvent(sessionId, JSON.parse(trimmed) as Record<string, unknown>, recordUsage);
    } catch {
      // Ignore terminal fragments that only look like JSON.
    }
  });
}

function recordCodexUsageEvent(
  sessionId: string,
  event: Record<string, unknown>,
  recordUsage: RecordUsage,
) {
  const usage = extractCodexUsageRecord(event);
  if (!usage) return;
  const rawEventJson = JSON.stringify(event);
  recordUsage(sessionId, usage, {
    raw: { source: "usage-backfill-codex", event },
    idSeed: codexUsageRecordId(sessionId, rawEventJson),
  });
}

const READ_BUFFER_BYTES = 64 * 1024;

function forEachLine(path: string, consume: (line: string) => void) {
  const file = openSync(path, "r");
  const buffer = Buffer.allocUnsafe(READ_BUFFER_BYTES);
  let pending = Buffer.alloc(0);

  try {
    while (true) {
      const count = readSync(file, buffer, 0, buffer.length, null);
      if (count < 1) break;
      const chunk =
        pending.length === 0
          ? buffer.subarray(0, count)
          : Buffer.concat([pending, buffer.subarray(0, count)]);
      let lineStart = 0;
      for (let index = 0; index < chunk.length; index += 1) {
        if (chunk[index] !== 0x0a) continue;
        const line = chunk.subarray(lineStart, index).toString("utf8").replace(/\r$/, "");
        if (line) consume(line);
        lineStart = index + 1;
      }
      pending = Buffer.from(chunk.subarray(lineStart));
    }
    if (pending.length > 0) consume(pending.toString("utf8").replace(/\r$/, ""));
  } finally {
    closeSync(file);
  }
}
