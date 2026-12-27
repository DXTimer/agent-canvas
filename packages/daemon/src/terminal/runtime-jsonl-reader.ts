import type { DbClient } from "../db/worker/db-client";
import { claudeUsageRecordId } from "../runtime/usage-accounting";
import {
  consumeAppendedJsonl,
  readLastCompleteJsonlLine,
  type JsonlTailCursor,
} from "./jsonl-tail";
import { claudeNativeTaskFacts } from "./claude-native-task-facts";

export type RuntimeJsonlInput = {
  path: string;
  cursor: JsonlTailCursor | number;
  sessionId: string;
  throughTimestamp?: string;
  usageIds?: boolean;
  /** One-time legacy task repair: parse only native lifecycle metadata before this byte boundary. */
  taskFactIds?: string[];
  beforeOffset?: number;
};

/** File I/O and JSON decoding run in the read worker, never in its caller. */
export function readRuntimeJsonlPage(input: RuntimeJsonlInput) {
  const records: {
    entry?: Record<string, unknown>;
    error?: string;
    linePreview?: string;
    source: { offset: number; inode: number };
    usageId?: string;
  }[] = [];
  const taskIds = input.taskFactIds ? new Set(input.taskFactIds) : undefined;
  try {
    const result = consumeAppendedJsonl(
      input.path,
      input.cursor,
      (line, source) => {
        if (input.beforeOffset !== undefined && source.offset >= input.beforeOffset) return false;
        if (!line.trim()) return;
        if (taskIds) {
          // Native API blobs embed the whole conversation, including task XML.
          // Their leading record type lets repair skip them before JSON decoding.
          const leadingType = line.match(/^\s*\{\s*"type"\s*:\s*"([^"]+)"/)?.[1];
          if (leadingType && !["attachment", "queue-operation", "user"].includes(leadingType))
            return;
        }
        if (
          taskIds &&
          !line.includes('"task_status"') &&
          !line.includes('"task-notification"') &&
          !line.includes("<task-notification>")
        )
          return;
        try {
          const entry = JSON.parse(line) as Record<string, unknown>;
          if (!entry || typeof entry !== "object" || Array.isArray(entry))
            throw new Error("JSONL record must be an object.");
          if (taskIds) {
            const facts = claudeNativeTaskFacts(entry);
            // Native snapshots can reveal surviving work that predates tracking.
            // Include a later completion for it in this page as well.
            if (
              entry.type === "attachment" &&
              (entry.attachment as { type?: string })?.type === "task_status"
            )
              for (const fact of facts) taskIds.add(fact.workId);
            if (!facts.some((fact) => taskIds.has(fact.workId))) return;
          }
          if (
            input.throughTimestamp &&
            typeof entry.timestamp === "string" &&
            Date.parse(entry.timestamp) > Date.parse(input.throughTimestamp)
          )
            return false;
          records.push({
            entry,
            source,
            ...(input.usageIds
              ? { usageId: claudeUsageRecordId(input.sessionId, entry, line) }
              : {}),
          });
        } catch (error) {
          records.push({
            source,
            error: error instanceof Error ? error.message : String(error),
            linePreview: line.slice(0, 1024),
          });
        }
      },
      { maxLines: 128, maxBytes: 256 * 1024 },
    );
    return { records, result };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function readRuntimeJsonlLast(path: string): Record<string, unknown> | undefined {
  try {
    const line = readLastCompleteJsonlLine(path);
    const record = line ? JSON.parse(line) : undefined;
    return record && typeof record === "object" && !Array.isArray(record) ? record : undefined;
  } catch {
    return undefined;
  }
}

/** Yielding a page leaves admission and durable cursor ownership with the ingestor. */
export async function* runtimeJsonlPages(reader: DbClient | undefined, input: RuntimeJsonlInput) {
  let cursor = input.cursor;
  for (;;) {
    const page = reader
      ? await reader.call("read_runtime_jsonl_page", { ...input, cursor })
      : readRuntimeJsonlPage({ ...input, cursor });
    if (!page) return;
    yield page;
    if (!page.result.linesRead || page.result.nextOffset >= page.result.fileSize) return;
    cursor = page.result.cursor;
    // Even an in-process embedder must give terminal callbacks a turn between pages.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
