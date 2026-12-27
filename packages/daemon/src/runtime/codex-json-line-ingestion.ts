import type { EventLevel, NormalizedEventType } from "@agent-canvas/shared";
import {
  codexUsageRecordId,
  extractCodexUsageRecord,
  type UsageAccountingRecord,
} from "./usage-accounting";

type RecordCodexJsonEvent = (
  sessionId: string,
  type: NormalizedEventType,
  summary: string,
  options?: { level?: EventLevel; body?: string; raw?: unknown },
) => void;

type RecordCodexUsage = (
  sessionId: string,
  usage: UsageAccountingRecord,
  options?: { raw?: unknown; idSeed?: string },
) => void;

export function createCodexJsonLineIngestor({
  recordEvent,
  recordUsage,
  onJsonEvent,
}: {
  recordEvent: RecordCodexJsonEvent;
  recordUsage: RecordCodexUsage;
  /**
   * The canonical-stream producer: invoked for every successfully-parsed Codex
   * JSON event, carrying the parsed event plus the raw trimmed line (so canonical
   * usage records derive an id identical to the live path's
   * `codexUsageRecordId(sessionId, trimmed)`). The provider maps it to
   * `RuntimeEvent`s and the projection consumer derives the
   * `NormalizedEventRecord`; this ingestor no longer records the coarse event
   * directly (only the parse-failure diagnostic below does). `recordUsage`
   * stays its own path — usage is not double-written from the event stream.
   */
  onJsonEvent?: (sessionId: string, event: Record<string, unknown>, rawLine: string) => void;
}) {
  const ingestCodexJsonLine = (sessionId: string, line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const event = JSON.parse(trimmed) as Record<string, unknown>;
      const usage = extractCodexUsageRecord(event);
      if (usage && !onJsonEvent) {
        recordUsage(sessionId, usage, {
          raw: { source: "codex-cli-json-usage", event },
          idSeed: codexUsageRecordId(sessionId, trimmed),
        });
      }
      onJsonEvent?.(sessionId, event, trimmed);
    } catch (error) {
      recordEvent(sessionId, "progress", "Failed to parse Codex JSON event.", {
        level: "warning",
        body: error instanceof Error ? error.message : String(error),
        raw: { source: "codex-cli-json-parse", line },
      });
    }
  };

  const ingestCodexTerminalJsonLines = (sessionId: string, text: string) => {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
      ingestCodexJsonLine(sessionId, trimmed);
    }
  };

  return { ingestCodexJsonLine, ingestCodexTerminalJsonLines };
}
