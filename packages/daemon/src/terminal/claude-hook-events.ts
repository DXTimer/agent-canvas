import type { DbClient } from "../db/worker/db-client";
import { runtimeJsonlPages, readRuntimeJsonlLast } from "./runtime-jsonl-reader";
import type { EventLevel, NormalizedEventType } from "@agent-canvas/shared";
import { claudeHookStateKey } from "./claude-runtime-files";
import type { JsonlCursorStore } from "./jsonl-cursor-store";
import { jsonlTailCursorsEqual, type JsonlTailCursor } from "./jsonl-tail";

export type ClaudeHookRecord = {
  timestamp?: string;
  input?: Record<string, unknown>;
};

/**
 * Provider-native fields extracted from a single Claude Code hook record. This
 * is the one place the raw hook payload is decoded; both the live normalized
 * ingestor below and the canonical `RuntimeEvent` mapper reuse it so parse
 * logic is never forked.
 */
export type ParsedClaudeHook = {
  hookName: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolResponse?: unknown;
  toolUseId?: string;
  filePath: string;
  transcriptPath?: string;
  adapterSessionId?: string;
  prompt?: string;
  lastAssistantMessage?: string;
  reason?: string;
  error?: string;
  errorDetails?: string;
  isInterrupt?: boolean;
  /** Notification hook: the human-readable message, when present. */
  message?: string;
  /** Notification hook: the notification_type discriminator (idle/permission/…). */
  notificationType?: string;
  /** Stable native identity for SubagentStart/SubagentStop lifecycle hooks. */
  agentId?: string;
  agentType?: string;
  agentTranscriptPath?: string;
  elicitationId?: string;
  mcpServerName?: string;
  elicitationMode?: string;
};

export function parseClaudeHookRecord(hookRecord: ClaudeHookRecord): ParsedClaudeHook {
  const input = hookRecord.input ?? {};
  const toolInput =
    input.tool_input && typeof input.tool_input === "object"
      ? (input.tool_input as Record<string, unknown>)
      : undefined;
  return {
    hookName: String(input.hook_event_name ?? "unknown"),
    toolName: typeof input.tool_name === "string" ? input.tool_name : undefined,
    toolInput,
    toolResponse: "tool_response" in input ? input.tool_response : undefined,
    toolUseId: typeof input.tool_use_id === "string" ? input.tool_use_id : undefined,
    filePath: String(input.file_path ?? toolInput?.file_path ?? toolInput?.path ?? ""),
    transcriptPath: typeof input.transcript_path === "string" ? input.transcript_path : undefined,
    adapterSessionId: typeof input.session_id === "string" ? input.session_id : undefined,
    prompt: typeof input.prompt === "string" ? input.prompt : undefined,
    lastAssistantMessage:
      typeof input.last_assistant_message === "string" ? input.last_assistant_message : undefined,
    reason: typeof input.reason === "string" ? input.reason : undefined,
    error: typeof input.error === "string" ? input.error : undefined,
    errorDetails: typeof input.error_details === "string" ? input.error_details : undefined,
    isInterrupt: typeof input.is_interrupt === "boolean" ? input.is_interrupt : undefined,
    message: typeof input.message === "string" ? input.message : undefined,
    notificationType:
      typeof input.notification_type === "string" ? input.notification_type : undefined,
    agentId: typeof input.agent_id === "string" ? input.agent_id : undefined,
    agentType: typeof input.agent_type === "string" ? input.agent_type : undefined,
    agentTranscriptPath:
      typeof input.agent_transcript_path === "string" ? input.agent_transcript_path : undefined,
    elicitationId: typeof input.elicitation_id === "string" ? input.elicitation_id : undefined,
    mcpServerName: typeof input.mcp_server_name === "string" ? input.mcp_server_name : undefined,
    elicitationMode: typeof input.mode === "string" ? input.mode : undefined,
  };
}

type ClaudeHookEventIngestorState = {
  hookOffsets: JsonlCursorStore;
  hookSeen: Map<string, Set<string>>;
};

type RecordClaudeHookEvent = (
  sessionId: string,
  type: NormalizedEventType,
  summary: string,
  options?: { level?: EventLevel; body?: string; raw?: unknown },
) => void;

export function createClaudeHookEventIngestor({
  state,
  recordEvent,
  updateSessionAdapterSessionId,
  ingestTranscriptFromHookRecord,
  onHookRecord,
  reader,
}: {
  reader?: DbClient;
  state: ClaudeHookEventIngestorState;
  recordEvent: RecordClaudeHookEvent;
  updateSessionAdapterSessionId: (sessionId: string, adapterSessionId: string) => void;
  /**
   * Awaited before this ingestor persists its own offsets. The transcript work
   * a hook record triggers must be durable before the offset that would stop
   * that record being replayed is written.
   */
  ingestTranscriptFromHookRecord: (
    sessionId: string,
    hookRecord: ClaudeHookRecord,
  ) => Promise<void> | void;
  /** Canonical commits complete before this source advances its durable cursor. */
  onHookRecord?: (
    sessionId: string,
    hookRecord: ClaudeHookRecord,
    sourceId: string,
  ) => unknown | Promise<unknown>;
}) {
  const latestTranscriptPaths = new Map<string, string>();

  /**
   * One pass per hook log at a time.
   *
   * This reads an offset, processes the bytes after it, and writes the offset
   * back. Sequential execution made that safe for nothing — a second call could
   * not begin before the first returned. Now that the pass awaits transcript
   * work, PTY data and the live-ingestion timer can both re-enter it while it is
   * suspended, and two passes reading the same offset would process the same
   * records twice. A trigger arriving mid-pass sets a rescan bit instead, and
   * exactly one more pass runs afterwards, coalescing however many arrived.
   */
  const inFlight = new Map<string, { promise: Promise<void>; rescan: boolean }>();

  const normalizeClaudeHookEvent = async (
    sessionId: string,
    hookRecord: ClaudeHookRecord,
    sourceId: string,
  ) => {
    const parsed = parseClaudeHookRecord(hookRecord);
    if (parsed.adapterSessionId) updateSessionAdapterSessionId(sessionId, parsed.adapterSessionId);

    // The worker transaction owns all immediate provider projections.
    await onHookRecord?.(sessionId, hookRecord, sourceId);
  };

  const ingestOnce = async (
    sessionId: string,
    hookLog: string,
    options: { recordHooks?: boolean } = {},
  ) => {
    const recordHooks = options.recordHooks ?? true;
    const hookKey = claudeHookStateKey(sessionId, hookLog);
    if (!latestTranscriptPaths.has(hookKey) && state.hookOffsets.has(hookKey)) {
      try {
        const lastRecord = (
          reader
            ? await reader.call("read_runtime_jsonl_last", { path: hookLog })
            : readRuntimeJsonlLast(hookLog)
        ) as ClaudeHookRecord | undefined;
        if (lastRecord) {
          const transcriptPath = parseClaudeHookRecord(lastRecord).transcriptPath;
          if (transcriptPath) latestTranscriptPaths.set(hookKey, transcriptPath);
        }
      } catch {
        // The append cursor still protects event ingestion. If the last record
        // is incomplete or malformed, a later complete hook will refresh this.
      }
    }
    if (!recordHooks) {
      const transcriptPath = latestTranscriptPaths.get(hookKey);
      if (transcriptPath) {
        await ingestTranscriptFromHookRecord(sessionId, {
          input: { transcript_path: transcriptPath },
        });
      }
      return;
    }

    const cursor = state.hookOffsets.get(hookKey) ?? 0;
    let nextCursor: JsonlTailCursor | number = cursor;
    const transcriptRecords = new Map<string, ClaudeHookRecord>();
    for await (const page of runtimeJsonlPages(reader, { path: hookLog, cursor, sessionId })) {
      const hookRecords: { record: ClaudeHookRecord; sourceId: string }[] = [];
      try {
        for (const record of page.records) {
          const source = record.source;
          try {
            if (!record.entry) throw new Error(record.error);
            const hookRecord = record.entry as ClaudeHookRecord;
            const parsed = parseClaudeHookRecord(hookRecord);
            if (parsed.transcriptPath) {
              latestTranscriptPaths.set(hookKey, parsed.transcriptPath);
              transcriptRecords.set(parsed.transcriptPath, hookRecord);
            }

            hookRecords.push({
              record: hookRecord,
              sourceId: `hook:${hookLog}:${source.inode}:${source.offset}`,
            });
          } catch (error) {
            recordEvent(sessionId, "progress", "Failed to parse Claude Code hook event.", {
              level: "warning",
              body: error instanceof Error ? error.message : String(error),
              raw: { source: "claude-code-hook-parse", line: record.linePreview },
            });
          }
        }
        nextCursor = page.result.cursor;
      } catch (error) {
        recordEvent(sessionId, "progress", "Failed to read Claude Code hook events.", {
          level: "warning",
          body: error instanceof Error ? error.message : String(error),
          raw: { source: "claude-code-hook-read", hookLog },
        });
        return;
      }

      // Preserve turn boundaries during catch-up. Timestamp-bounded transcript
      // reads leave future records behind their cursor until their turn starts.
      // Tool hooks share the final read; only turn boundaries require a scan.
      for (const hook of hookRecords) {
        const name = parseClaudeHookRecord(hook.record).hookName;
        if (["UserPromptSubmit", "Stop", "StopFailure"].includes(name) && hook.record.timestamp)
          await ingestTranscriptFromHookRecord(sessionId, hook.record);
        await normalizeClaudeHookEvent(sessionId, hook.record, hook.sourceId);
      }
    }
    if (transcriptRecords.size === 0) {
      // Native interruption and final output can append without another hook.
      // Keep polling the known transcript while retaining the hook cursor.
      const path = latestTranscriptPaths.get(hookKey);
      if (path) transcriptRecords.set(path, { input: { transcript_path: path } });
    }
    for (const hookRecord of transcriptRecords.values())
      await ingestTranscriptFromHookRecord(sessionId, { ...hookRecord, timestamp: undefined });
    // Persist only after every event derived from this byte range has landed —
    // including the transcript work above, which is now awaited rather than
    // merely called before this line. A crash can therefore replay
    // already-recorded rows, but cannot skip rows. The reverse order would
    // strand a transcript tail: the hooks would never be replayed, and nothing
    // else revisits a finished session's transcript.
    if (
      typeof nextCursor !== "number" &&
      (typeof cursor === "number" || !jsonlTailCursorsEqual(cursor, nextCursor))
    ) {
      await state.hookOffsets.persist(hookKey, nextCursor);
    }
  };

  return async (sessionId: string, hookLog: string, options: { recordHooks?: boolean } = {}) => {
    const key = claudeHookStateKey(sessionId, hookLog);
    const current = inFlight.get(key);
    if (current) {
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
          await ingestOnce(sessionId, hookLog, options);
        } while (entry.rescan);
      } finally {
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, entry);
    return entry.promise;
  };
}
