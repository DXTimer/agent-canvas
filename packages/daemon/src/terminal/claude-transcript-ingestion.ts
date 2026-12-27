import { stableId } from "../system/ids";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { EventLevel, NormalizedEventType } from "@agent-canvas/shared";
import {
  extractClaudeUsageRecord,
  type ClaudeUsageContext,
  type UsageAccountingRecord,
} from "../runtime/usage-accounting";
import { createMemoryJsonlCursorStore, type JsonlCursorStore } from "./jsonl-cursor-store";
import { objectField, stringField } from "../runtime/record-fields";
import { normalizeClaudeTranscriptEntry, isClaudeNativeFinal } from "./claude-transcript-events";
import type { DbClient } from "../db/worker/db-client";
import { runtimeJsonlPages, readRuntimeJsonlPage } from "./runtime-jsonl-reader";
import { jsonlTailCursorsEqual } from "./jsonl-tail";
import { claudeNativeTaskFacts } from "./claude-native-task-facts";

type RecordClaudeTranscriptEvent = (
  sessionId: string,
  type: NormalizedEventType,
  summary: string,
  options?: { level?: EventLevel; body?: string; raw?: unknown },
) => void;

export type ClaudeUsageEntry = {
  sessionId: string;
  usage: UsageAccountingRecord;
  options?: {
    raw?: unknown;
    idSeed?: string;
    replaceExisting?: boolean;
    eventId?: string;
    timestamp?: string;
  };
};

export type RecordClaudeUsageBatch = (entries: ClaudeUsageEntry[]) => Promise<unknown>;

type ClaudeWorkflowContext = ClaudeUsageContext & {
  transcriptDir: string;
};

/**
 * Records per worker operation while replaying a transcript.
 *
 * This is a LATENCY budget, not a throughput one: a chunk runs as a single
 * transaction on the worker's one thread, so its duration is the worst-case
 * delay a live session's persist-then-emit waits behind it. The budget is
 * 20-30ms. Measured against a copy of a real 745MB database, a chunk of 200
 * takes 10.3ms (400 takes 17.5ms, 800 takes 35.9ms), which leaves headroom for
 * a cold page cache. Re-measure rather than assume if the write path changes.
 */
const USAGE_CHUNK_SIZE = 200;

export function createClaudeTranscriptIngestor({
  transcriptOffsets = createMemoryJsonlCursorStore(),
  recordEvent,
  recordUsageBatch,
  onTranscriptEntry,
  needsStatusReconciliation,
  taskFactRecoveryIds,
  reader,
}: {
  reader?: DbClient;
  transcriptSeen: Map<string, Set<string>>;
  transcriptOffsets?: JsonlCursorStore;
  /**
   * Retained ONLY for the read/parse `progress` diagnostics below — transcript
   * substance no longer records directly (see `onTranscriptEntry`). This mirrors
   * how the Codex JSON / Claude hook ingestors kept their own parse-failure
   * diagnostics after moving substance onto the canonical stream.
   */
  recordEvent: RecordClaudeTranscriptEvent;
  /**
   * Batched: a replay re-reads a whole transcript and two thirds of its lines
   * carry usage, so these are written in bounded chunks rather than one round
   * trip per line. See `USAGE_CHUNK_SIZE`.
   */
  recordUsageBatch: RecordClaudeUsageBatch;
  eventAlreadyRecorded: (
    sessionId: string,
    type: NormalizedEventType,
    summary: string,
    body?: string,
  ) => boolean;
  /**
   * The canonical-stream producer: invoked with the raw parsed transcript entry
   * for every deduped content line. The provider maps it to `RuntimeEvent`s and
   * the single projection consumer derives the `message` NormalizedEventRecord;
   * this ingestor no longer records that substance directly. `recordUsage` and
   * the diagnostics stay their own paths and are not routed through here.
   */
  onTranscriptEntry?: (
    sessionId: string,
    entry: Record<string, unknown>,
    sourceId: string,
    options?: {
      runtimeStatusOnly?: boolean;
      rootWaitsMayResolve?: boolean;
      nativeTurnOrigin?: "user" | "system";
    },
  ) => unknown | Promise<unknown>;
  /** Only legacy root waits contradicted by a later completed turn need this bounded repair. */
  needsStatusReconciliation?: (sessionId: string, childId?: string) => boolean;
  /** Indexed pending identities, only consulted for a legacy root cursor. */
  taskFactRecoveryIds?: (sessionId: string, childId?: string) => string[];
}) {
  const workflowContexts = new Map<string, Map<string, ClaudeWorkflowContext>>();
  const statusReconciled = new Set<string>();
  const rememberOrigin = (
    known: Map<string, "user" | "system">,
    entry: Record<string, unknown>,
  ) => {
    if (typeof entry.uuid !== "string") return;
    const message = objectField(entry, "message");
    const toolResult =
      Array.isArray(message?.content) &&
      message.content.some((block) => block?.type === "tool_result");
    let kind =
      known.get(entry.uuid) ??
      (typeof entry.parentUuid === "string" ? known.get(entry.parentUuid) : undefined);
    if (entry.type === "user" && !toolResult) {
      if (
        entry.promptSource === "system" ||
        entry.isMeta === true ||
        entry.isCompactSummary === true ||
        objectField(entry, "origin")?.kind === "task-notification"
      )
        kind = "system";
      else kind = "user";
    }
    if (kind) known.set(entry.uuid, kind);
    while (known.size > 256) known.delete(known.keys().next().value!);
    return kind ? { uuid: entry.uuid, kind } : undefined;
  };

  const rememberWorkflow = (
    sessionId: string,
    transcriptDir: string,
    context: Omit<ClaudeWorkflowContext, "transcriptDir"> = {},
  ) => {
    const byDirectory = workflowContexts.get(sessionId) ?? new Map<string, ClaudeWorkflowContext>();
    const previous = byDirectory.get(transcriptDir);
    byDirectory.set(transcriptDir, {
      ...previous,
      ...context,
      usageRelation: "child",
      workflowRunId: context.workflowRunId || previous?.workflowRunId || basename(transcriptDir),
      transcriptDir,
    });
    workflowContexts.set(sessionId, byDirectory);
  };

  const rememberWorkflowFromEntry = (sessionId: string, entry: Record<string, unknown>) => {
    const result = objectField(entry, "toolUseResult");
    if (!result || stringField(result, "taskType") !== "local_workflow") return;
    const transcriptDir = stringField(result, "transcriptDir");
    if (!transcriptDir) return;
    rememberWorkflow(sessionId, transcriptDir, {
      parentAdapterSessionId:
        stringField(entry, "session_id") || stringField(entry, "sessionId") || undefined,
      workflowRunId: stringField(result, "runId") || undefined,
      workflowTaskId: stringField(result, "taskId") || undefined,
      workflowName: stringField(result, "workflowName") || undefined,
    });
  };

  const discoverConventionalWorkflowDirectories = async (
    sessionId: string,
    transcriptPath: string,
  ) => {
    if (extname(transcriptPath) !== ".jsonl") return;
    const adapterSessionDir = join(
      dirname(transcriptPath),
      basename(transcriptPath, extname(transcriptPath)),
    );
    const workflowsDir = join(adapterSessionDir, "subagents", "workflows");
    for (const entry of await directoryEntries(workflowsDir)) {
      if (entry.isDirectory()) rememberWorkflow(sessionId, join(workflowsDir, entry.name));
    }
  };

  const childAgentContext = async (
    context: ClaudeUsageContext,
    transcriptPath: string,
  ): Promise<ClaudeUsageContext> => {
    const filename = basename(transcriptPath);
    const childSessionId = filename.replace(/^agent-/, "").replace(/\.jsonl$/, "");
    const metaPath = transcriptPath.replace(/\.jsonl$/, ".meta.json");
    let childAgentType: string | undefined;
    {
      try {
        childAgentType = stringField(
          JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>,
          "agentType",
        );
      } catch {
        // The transcript itself still carries agentId/model/usage. A partially
        // written optional metadata file must not block live token ingestion.
      }
    }
    return { ...context, usageRelation: "child", childSessionId, childAgentType };
  };

  const ingestClaudeTranscriptInternal = async (
    sessionId: string,
    transcriptPath: string,
    options: {
      usageContext?: ClaudeUsageContext;
      emitTranscriptEvents?: boolean;
      throughTimestamp?: string;
    } = {},
  ) => {
    const offsetKey = claudeTranscriptStateKey(sessionId, transcriptPath);
    let cursor = transcriptOffsets.get(offsetKey) ?? 0;
    const knownOrigins = new Map<string, "user" | "system">();
    if (typeof cursor !== "number" && cursor.claudeTurnOrigin)
      knownOrigins.set(cursor.claudeTurnOrigin.uuid, cursor.claudeTurnOrigin.kind);
    let lastOrigin = typeof cursor !== "number" ? cursor.claudeTurnOrigin : undefined;
    // Collected during the scan and written after it, so the read stays one
    // pass over the file and the writes are chunked rather than interleaved
    // one round trip per line.
    try {
      const offset = typeof cursor === "number" ? cursor : cursor.offset;
      const childId = options.usageContext?.childSessionId;
      const repairKey = `${offsetKey}:native-task-facts-v2`;
      const legacyTasks = typeof cursor === "number" || cursor.claudeTaskFactsVersion !== 2;
      const taskIds =
        offset > 0 && legacyTasks ? (taskFactRecoveryIds?.(sessionId, childId) ?? []) : [];
      const tasksAlreadyCovered =
        !legacyTasks || (taskIds.length === 0 && !transcriptOffsets.has(repairKey));
      const statusEntry = (entry: Record<string, unknown>) =>
        childId
          ? {
              ...entry,
              isSidechain: true,
              agentId: childId,
              sessionId: options.usageContext?.parentAdapterSessionId ?? entry.sessionId,
            }
          : entry;
      if (
        offset > 0 &&
        !statusReconciled.has(offsetKey) &&
        needsStatusReconciliation?.(sessionId, childId)
      ) {
        // Reuse the read worker, once for this affected file. Never replay a large
        // history or add a poll: inspect one page from the last 128 KiB, within
        // the existing worker's 256 KiB / 128-record page budget.
        const input = { path: transcriptPath, cursor: Math.max(0, offset - 128 * 1024), sessionId };
        const page = reader
          ? await reader.call("read_runtime_jsonl_page", input)
          : readRuntimeJsonlPage(input);
        const tailOrigins = new Map<string, "user" | "system">();
        if (lastOrigin) tailOrigins.set(lastOrigin.uuid, lastOrigin.kind);
        let final: NonNullable<typeof page>["records"][number] | undefined;
        let recoveredOrigin: typeof lastOrigin;
        if (page && !page.result.reset)
          for (const record of page.records) {
            const entry = record.entry;
            if (!entry) continue;
            if (claudeNativeTaskFacts(entry).length)
              await onTranscriptEntry?.(
                sessionId,
                statusEntry(entry),
                `transcript:${transcriptPath}:${record.source.inode}:${record.source.offset}`,
                { runtimeStatusOnly: true, rootWaitsMayResolve: false },
              );
            const origin = rememberOrigin(tailOrigins, entry);
            if (origin) recoveredOrigin = origin;
            if (
              isClaudeNativeFinal(entry) &&
              origin?.kind === "user" &&
              (childId || entry.isSidechain !== true)
            ) {
              // Native thinking/text snapshots share a message ID. Keep the
              // first timestamp: a later snapshot cannot retire a newer wait.
              if (
                !final?.entry ||
                objectField(final.entry, "message")?.id !== objectField(entry, "message")?.id
              )
                final = record;
            }
          }
        for (const [uuid, kind] of tailOrigins) knownOrigins.set(uuid, kind);
        if (page && page.result.nextOffset >= offset && recoveredOrigin)
          lastOrigin = recoveredOrigin;
        if (final && final.entry)
          await onTranscriptEntry?.(
            sessionId,
            statusEntry(final.entry),
            `transcript:${transcriptPath}:${final.source.inode}:${final.source.offset}`,
            { runtimeStatusOnly: true, rootWaitsMayResolve: !childId, nativeTurnOrigin: "user" },
          );
        statusReconciled.add(offsetKey);
      }
      for await (const page of runtimeJsonlPages(reader, {
        path: transcriptPath,
        cursor,
        sessionId,
        throughTimestamp: options.throughTimestamp,
        usageIds: true,
      })) {
        const pendingUsage: Parameters<RecordClaudeUsageBatch>[0] = [];
        const content: {
          entry: Record<string, unknown>;
          sourceId: string;
          runtimeStatusOnly?: boolean;
          rootWaitsMayResolve?: boolean;
          nativeTurnOrigin?: "user" | "system";
        }[] = [];
        const result = page.result;
        if (result.reset) {
          knownOrigins.clear();
          lastOrigin = undefined;
        }
        for (const record of page.records) {
          const source = record.source;
          try {
            if (!record.entry) throw new Error(record.error);
            const entry = record.entry;
            const origin = rememberOrigin(knownOrigins, entry);
            if (origin) lastOrigin = origin;
            if (!options.usageContext) rememberWorkflowFromEntry(sessionId, entry);

            const usage = extractClaudeUsageRecord(entry, options.usageContext);
            if (usage) {
              pendingUsage.push({
                sessionId,
                usage,
                options: {
                  raw: { source: "claude-code-transcript-usage", transcriptPath, entry },
                  idSeed: record.usageId,
                  eventId: stableId(
                    `transcript-usage:${transcriptPath}:${source.inode}:${source.offset}`,
                  ),
                  timestamp: stringField(entry, "timestamp") || undefined,
                  // Claude writes one assistant message as multiple transcript
                  // snapshots with a stable message id and increasing output usage.
                  // Replace that logical message's row so Insights tracks the
                  // latest cumulative usage live without double-counting input/cache.
                  replaceExisting:
                    stringField(entry, "type") === "assistant" &&
                    !!stringField(objectField(entry, "message") ?? {}, "id"),
                },
              });
            }

            const normalized = normalizeClaudeTranscriptEntry(entry);
            const message = objectField(entry, "message");
            const hasToolResult =
              entry.type === "user" &&
              Array.isArray(message?.content) &&
              message.content.some(
                (block) => block && typeof block === "object" && block.type === "tool_result",
              );
            const nativeFinal = isClaudeNativeFinal(entry);
            const nativeTask = claudeNativeTaskFacts(entry).length > 0;
            if (
              (!normalized && !hasToolResult && !nativeFinal && !nativeTask) ||
              (options.emitTranscriptEvents === false &&
                !(nativeTask || (childId && (nativeFinal || hasToolResult))))
            ) {
              continue;
            }

            content.push({
              entry: childId ? statusEntry(entry) : entry,
              sourceId: `transcript:${transcriptPath}:${source.inode}:${source.offset}`,
              runtimeStatusOnly: options.emitTranscriptEvents === false,
              rootWaitsMayResolve: !childId && origin?.kind === "user",
              nativeTurnOrigin: origin?.kind,
            });
          } catch (error) {
            recordEvent(sessionId, "progress", "Failed to parse Claude Code transcript line.", {
              level: "warning",
              body: error instanceof Error ? error.message : String(error),
              raw: {
                source: "claude-code-transcript-parse",
                transcriptPath,
                line: record.linePreview,
              },
            });
          }
        }
        // Written BEFORE the cursor advances. The cursor is persisted, so an
        // advance that outruns its writes is unrecoverable: the lines it covers
        // are never re-read and their usage is lost with no trace. The reverse —
        // a crash after writing and before advancing — replays the chunk, which
        // the id pre-check and the upsert make harmless. Only one of those two
        // failures is survivable, so the order is not arbitrary.
        for (const item of content)
          await onTranscriptEntry?.(sessionId, item.entry, item.sourceId, {
            runtimeStatusOnly: Boolean(item.runtimeStatusOnly),
            rootWaitsMayResolve: item.rootWaitsMayResolve,
            nativeTurnOrigin: item.nativeTurnOrigin,
          });
        for (let index = 0; index < pendingUsage.length; index += USAGE_CHUNK_SIZE) {
          // Awaited one chunk at a time: sequential awaits keep this transcript's
          // records in order, and the gaps between chunks are where other
          // sessions' operations reach the worker.
          await recordUsageBatch(pendingUsage.slice(index, index + USAGE_CHUNK_SIZE));
        }

        if (
          typeof cursor === "number" ||
          !jsonlTailCursorsEqual(cursor, result.cursor) ||
          cursor.claudeTurnOrigin?.uuid !== lastOrigin?.uuid ||
          cursor.claudeTurnOrigin?.kind !== lastOrigin?.kind ||
          (tasksAlreadyCovered && cursor.claudeTaskFactsVersion !== 2)
        ) {
          await transcriptOffsets.persist(offsetKey, {
            ...result.cursor,
            ...(lastOrigin ? { claudeTurnOrigin: lastOrigin } : {}),
            ...(tasksAlreadyCovered ? { claudeTaskFactsVersion: 2 as const } : {}),
          });
        }
        cursor = {
          ...result.cursor,
          ...(lastOrigin ? { claudeTurnOrigin: lastOrigin } : {}),
          ...(tasksAlreadyCovered ? { claudeTaskFactsVersion: 2 as const } : {}),
        };
      }
      if (!tasksAlreadyCovered && onTranscriptEntry) {
        // One versioned repair for metadata skipped by old readers. Existing
        // worker page budgets and yields keep each operation bounded; no usage,
        // messages, provider requests or root-turn facts are replayed.
        if (!transcriptOffsets.has(repairKey) && typeof cursor !== "number")
          await transcriptOffsets.persist(repairKey, { ...cursor, offset: 0, checkpoint: "" });
        let repairCursor = transcriptOffsets.get(repairKey) ?? 0;
        while ((typeof repairCursor === "number" ? repairCursor : repairCursor.offset) < offset) {
          const input = {
            path: transcriptPath,
            cursor: repairCursor,
            sessionId,
            taskFactIds: taskIds,
            beforeOffset: offset,
          };
          const page = reader
            ? await reader.call("read_runtime_jsonl_page", input)
            : readRuntimeJsonlPage(input);
          if (!page) throw new Error("Claude task metadata is temporarily unavailable.");
          for (const record of page.records) {
            if (!record.entry) continue;
            for (const fact of claudeNativeTaskFacts(record.entry))
              if (!taskIds.includes(fact.workId)) taskIds.push(fact.workId);
            await onTranscriptEntry(
              sessionId,
              statusEntry(record.entry),
              `transcript:${transcriptPath}:${record.source.inode}:${record.source.offset}`,
              { runtimeStatusOnly: true, rootWaitsMayResolve: false },
            );
          }
          if (page.records.length) await transcriptOffsets.persist(repairKey, page.result.cursor);
          repairCursor = page.result.cursor;
          if (!page.result.linesRead || page.result.nextOffset >= offset) break;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (typeof cursor !== "number")
          await transcriptOffsets.persist(offsetKey, { ...cursor, claudeTaskFactsVersion: 2 });
        await transcriptOffsets.forget(repairKey);
      }
    } catch (error) {
      recordEvent(sessionId, "progress", "Failed to read Claude Code transcript.", {
        level: "warning",
        body: error instanceof Error ? error.message : String(error),
        raw: { source: "claude-code-transcript-read", transcriptPath },
      });
    }
  };

  const ingestWorkflowChildren = async (sessionId: string) => {
    const workflows = workflowContexts.get(sessionId);
    if (!workflows) return;
    for (const workflow of workflows.values()) {
      for (const entry of await directoryEntries(workflow.transcriptDir)) {
        if (!entry.isFile() || !/^agent-.+\.jsonl$/.test(entry.name)) continue;
        const transcriptPath = join(workflow.transcriptDir, entry.name);
        await ingestClaudeTranscriptInternal(sessionId, transcriptPath, {
          usageContext: await childAgentContext(workflow, transcriptPath),
          emitTranscriptEvents: false,
        });
      }
    }
  };

  const ingestDirectChildren = async (sessionId: string, transcriptPath: string) => {
    if (extname(transcriptPath) !== ".jsonl") return;
    const adapterSessionDir = join(
      dirname(transcriptPath),
      basename(transcriptPath, extname(transcriptPath)),
    );
    const subagentsDir = join(adapterSessionDir, "subagents");
    for (const entry of await directoryEntries(subagentsDir)) {
      if (!entry.isFile() || !/^agent-.+\.jsonl$/.test(entry.name)) continue;
      const childTranscriptPath = join(subagentsDir, entry.name);
      await ingestClaudeTranscriptInternal(sessionId, childTranscriptPath, {
        usageContext: await childAgentContext(
          { usageRelation: "child", parentAdapterSessionId: basename(transcriptPath, ".jsonl") },
          childTranscriptPath,
        ),
        emitTranscriptEvents: false,
      });
    }
  };

  /**
   * One ingest per transcript at a time.
   *
   * Sequential execution used to guarantee this for nothing: a watch event
   * could not arrive while a previous ingest was mid-scan. Now that the ingest
   * awaits its writes, a second trigger can land in that window, re-read from a
   * cursor the first pass has not advanced yet, and queue the same lines twice.
   * A trigger arriving mid-flight therefore sets a rescan bit instead of
   * starting a pass, and exactly one more pass runs when the current one
   * finishes — coalescing any number of triggers into that single re-run.
   */
  const inFlight = new Map<string, { promise: Promise<void>; rescan: boolean }>();

  const ingestClaudeTranscriptOnce = async (
    sessionId: string,
    transcriptPath: string,
    throughTimestamp?: string,
  ) => {
    await ingestClaudeTranscriptInternal(sessionId, transcriptPath, { throughTimestamp });
    await discoverConventionalWorkflowDirectories(sessionId, transcriptPath);
    await ingestDirectChildren(sessionId, transcriptPath);
    await ingestWorkflowChildren(sessionId);
  };

  const ingestClaudeTranscript = async (
    sessionId: string,
    transcriptPath: string,
    throughTimestamp?: string,
  ) => {
    const key = claudeTranscriptStateKey(sessionId, transcriptPath);
    const current = inFlight.get(key);
    if (current) {
      if (throughTimestamp) {
        await current.promise;
        return ingestClaudeTranscript(sessionId, transcriptPath, throughTimestamp);
      }
      current.rescan = true;
      return current.promise;
    }

    const entry: { promise: Promise<void>; rescan: boolean } = {
      promise: Promise.resolve(),
      rescan: false,
    };
    entry.promise = (async () => {
      try {
        do {
          entry.rescan = false;
          await ingestClaudeTranscriptOnce(sessionId, transcriptPath, throughTimestamp);
        } while (entry.rescan);
      } finally {
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, entry);
    return entry.promise;
  };

  const ingestTranscriptFromHookRecord = async (
    sessionId: string,
    hookRecord: { timestamp?: string; input?: Record<string, unknown> },
  ) => {
    const transcriptPath =
      typeof hookRecord.input?.transcript_path === "string"
        ? hookRecord.input.transcript_path
        : undefined;
    if (transcriptPath)
      await ingestClaudeTranscript(sessionId, transcriptPath, hookRecord.timestamp);
  };

  return { ingestClaudeTranscript, ingestTranscriptFromHookRecord };
}

export function claudeTranscriptStateKey(sessionId: string, transcriptPath: string) {
  return `${sessionId}:${transcriptPath}`;
}

async function directoryEntries(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
