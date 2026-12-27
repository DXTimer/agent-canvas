import {
  runtimeDiagnostic,
  type EmitRuntimeFact,
} from "../sessions/provider-runtime/runtime-facts";
import { join } from "node:path";
import { findCodexPtySessionReference } from "./codex-session-discovery";
import type { SessionRecord } from "@agent-canvas/shared";
import { writeTerminalLogChunk, type LiveTerminalBackend } from "./backends";
import { broadcastTerminalOutput, notifyTerminalBackendAttached } from "./client-connections";

type RuntimeFilesByAdapter = {
  claude: { sessionRuntimeDir: string; hookLog: string };
  codex: { runDir: string; terminalLog: string; codexHome?: string };
};

type TerminalConnectEvent = { summary: string; raw: Record<string, unknown> };

export type ClaudeAuthenticationState = "required" | "ready";

/**
 * Claude renders authentication status through a cursor-addressed TUI, so the
 * words in messages such as "Login expired" are commonly separated by ANSI
 * control sequences rather than spaces. Compacting the visible text lets the
 * daemon recognize the state without depending on a particular terminal width.
 */
export function detectClaudeAuthenticationState(
  text: string,
): ClaudeAuthenticationState | undefined {
  const compact = text
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .toLowerCase()
    .replace(/[^a-z/]+/g, "");
  const requiredAt = Math.max(
    compact.lastIndexOf("loginexpiredpleaserun/login"),
    compact.lastIndexOf("notloggedinrun/login"),
    compact.lastIndexOf("notloggedinpleaserun/login"),
  );
  const readyAt = Math.max(
    compact.lastIndexOf("loginsuccessful"),
    compact.lastIndexOf("claudemax"),
  );
  if (requiredAt < 0 && readyAt < 0) return undefined;
  return requiredAt > readyAt ? "required" : "ready";
}

export function createPtyTerminalRegistration({
  liveTerminalSessions,
  getSession,
  updateSessionAdapterSessionId,
  emitRuntimeEvent,
  ingestClaudeHookEvents,
  ingestCodexTerminalJsonLines,
  ingestCodexRollout,
  findCodexSessionId,
  discoverCodexSessionId,
  onChunk,
  onExit,
  onAttachmentLost,
}: {
  liveTerminalSessions: Map<string, LiveTerminalBackend>;
  getSession: (sessionId: string) => SessionRecord | undefined;
  updateSessionAdapterSessionId: (sessionId: string, adapterSessionId: string) => void;
  emitRuntimeEvent: EmitRuntimeFact;
  ingestClaudeHookEvents: (
    sessionId: string,
    hookLog: string,
    options?: { recordHooks?: boolean },
  ) => Promise<void> | void;
  ingestCodexTerminalJsonLines: (sessionId: string, text: string) => void;
  ingestCodexRollout?: (sessionId: string, nativeId: string, codexHome?: string) => Promise<void>;
  findCodexSessionId: (session: SessionRecord) => string;
  discoverCodexSessionId?: (session: SessionRecord, codexHome?: string) => Promise<string>;
  /**
   * The canonical-stream producer for every raw PTY chunk. The provider runs the
   * PTY heuristics on the chunk (mapPtyText) and the projection consumer derives
   * the `NormalizedEventRecord`; the needs-attention flip for approval/question
   * chunks is driven from that same event pipeline (in the
   * providerService.onEvent consumer), not here. This registration no longer
   * classifies or records the chunk directly.
   */
  onChunk?: (sessionId: string, chunk: string) => void;
  /**
   * The canonical-stream producer for terminal-process exit. The provider maps
   * the exit code to a `session_status` RuntimeEvent (finished/failed) and the
   * projection consumer derives the session_finished/session_failed record, so
   * the exit lifecycle is no longer recorded directly here.
   */
  onExit?: (sessionId: string, outcome: import("./terminal-backend-types").TerminalExit) => void;
  /** Called immediately, before transcript draining, when the worker survives. */
  onAttachmentLost?: (sessionId: string) => void;
}) {
  const registerClaudeTerminal = (
    session: SessionRecord,
    term: LiveTerminalBackend,
    runtimeFiles: RuntimeFilesByAdapter["claude"],
    connect: TerminalConnectEvent,
  ) => {
    /**
     * Hook ingestion is asynchronous now, and every caller here is an event
     * handler. Data forwarding stays synchronous; exit waits for the final
     * source records and their canonical commits before publishing its boundary.
     */
    const ingestHooks = (options?: { recordHooks?: boolean }) =>
      Promise.resolve(ingestClaudeHookEvents(session.id, runtimeFiles.hookLog, options)).catch(
        (error: unknown) => {
          console.error(`Claude hook ingestion failed for session ${session.id}.`, error);
        },
      );

    let transcriptFlushTimer: ReturnType<typeof setTimeout> | undefined;
    let hookIngestTimer: ReturnType<typeof setTimeout> | undefined;
    const refreshTranscript = () => {
      // Claude runs the Stop hook before its final assistant entry is guaranteed
      // to be visible in the JSONL transcript. Refresh only the latest transcript
      // path discovered from the hook stream after terminal output settles,
      // without rereading or replaying historical hook records.
      return ingestHooks();
    };
    const flushTranscript = () => {
      transcriptFlushTimer = undefined;
      return refreshTranscript();
    };
    const scheduleTranscriptFlush = () => {
      if (transcriptFlushTimer) clearTimeout(transcriptFlushTimer);
      transcriptFlushTimer = setTimeout(flushTranscript, 100);
      transcriptFlushTimer.unref?.();
    };
    /**
     * Coalesces hook ingestion across a burst of terminal output.
     *
     * This used to run a full pass per PTY chunk. A pass stats the hook log,
     * opens it, and reads whatever is new — and a chunk of terminal output is
     * not evidence that anything was appended to it, so the overwhelming
     * majority of those passes found nothing. On a CPU profile of a serving
     * daemon the hook ingestor was 43% of main-thread self time, of which the
     * `existsSync` at the top of the pass alone was 17%, all of it driven from
     * here.
     *
     * Debounced rather than removed, because hook records are what surface an
     * approval prompt: they still need to be read promptly once output settles.
     * The trailing edge fires after the burst, and the one-second timer below
     * remains the floor for a session that has gone quiet but whose background
     * agents are still writing. Terminal output itself is unaffected — it is
     * broadcast before any of this.
     */
    const scheduleHookIngest = () => {
      if (hookIngestTimer) return;
      hookIngestTimer = setTimeout(() => {
        hookIngestTimer = undefined;
        void ingestHooks();
      }, 50);
      hookIngestTimer.unref?.();
    };
    // Background Workflow agents can keep writing hook logs and child
    // transcripts after the parent turn has stopped producing terminal output.
    // Keep the existing incremental cursors warm independently of PTY data so
    // usage reaches Insights while the workflow is still running. A hook pass
    // also refreshes the latest transcript, so one pass covers both sources.
    const liveIngestionTimer = setInterval(() => {
      void ingestHooks();
    }, 1_000);
    liveIngestionTimer.unref?.();

    liveTerminalSessions.set(session.id, term);
    if (session.status !== "needs_attention")
      void Promise.resolve(
        emitRuntimeEvent(session.id, { type: "session_status", status: "running" }),
      ).catch((error: unknown) => console.error("Canonical runtime commit failed.", error));
    void Promise.resolve(
      emitRuntimeEvent(
        session.id,
        runtimeDiagnostic(
          connect.summary,
          {
            body: `Runtime files: ${runtimeFiles.sessionRuntimeDir}`,
            raw: connect.raw,
          },
          false,
        ),
      ),
    ).catch((error: unknown) => console.error("Canonical runtime commit failed.", error));

    term.onData((text, sequence) => {
      if (liveTerminalSessions.get(session.id) !== term) return;
      scheduleHookIngest();
      scheduleTranscriptFlush();
      writeTerminalLogChunk(
        join(runtimeFiles.sessionRuntimeDir, "terminal.log"),
        term.source,
        text,
      );
      broadcastTerminalOutput(session.id, text, sequence);
      // Hand the raw chunk to the canonical stream; classification, the record,
      // and the needs-attention flip all derive from it downstream.
      onChunk?.(session.id, text);
    });

    term.onExit((outcome) => {
      clearInterval(liveIngestionTimer);
      if (transcriptFlushTimer) clearTimeout(transcriptFlushTimer);
      if (hookIngestTimer) clearTimeout(hookIngestTimer);
      const wasCurrentTerminal = liveTerminalSessions.get(session.id) === term;
      if (wasCurrentTerminal) liveTerminalSessions.delete(session.id);
      if (!wasCurrentTerminal) return;
      if (outcome.attachmentLost) {
        onExit?.(session.id, outcome);
        onAttachmentLost?.(session.id);
      }
      void (async () => {
        await ingestHooks();
        await flushTranscript();
        if (!outcome.attachmentLost) onExit?.(session.id, outcome);
      })();
    });
    notifyTerminalBackendAttached(session.id);
  };

  const registerCodexTerminal = (
    session: SessionRecord,
    term: LiveTerminalBackend,
    runtimeFiles: RuntimeFilesByAdapter["codex"],
    connect: TerminalConnectEvent,
  ) => {
    liveTerminalSessions.set(session.id, term);
    if (session.status !== "needs_attention")
      void Promise.resolve(
        emitRuntimeEvent(session.id, { type: "session_status", status: "running" }),
      ).catch((error: unknown) => console.error("Canonical runtime commit failed.", error));
    void Promise.resolve(
      emitRuntimeEvent(
        session.id,
        runtimeDiagnostic(
          connect.summary,
          {
            body: `Runtime files: ${runtimeFiles.runDir}`,
            raw: connect.raw,
          },
          false,
        ),
      ),
    ).catch((error: unknown) => console.error("Canonical runtime commit failed.", error));

    // Production discovery scans files on the read worker. Coalesce requests
    // while it is busy and reject results from a replaced terminal/generation.
    let lastDiscoveryAttempt = 0;
    let discoveryPass: Promise<void> | undefined;
    let discovered = Boolean(session.adapterSessionId);
    let terminalExited = false;
    const discoveryStillCurrent = () => {
      const current = liveTerminalSessions.get(session.id);
      return current === term || (terminalExited && !current);
    };
    const discoverSessionId = async (force = false) => {
      if (discovered) return;
      if (discoveryPass) {
        if (!force) return;
        await discoveryPass;
        if (discovered) return;
      }
      const now = Date.now();
      if (!force && now - lastDiscoveryAttempt < 2_000) return;
      const latest = getSession(session.id);
      if (!latest || !discoveryStillCurrent()) return;
      if (latest.adapterSessionId) {
        discovered = true;
        return;
      }
      const generation = latest.runtimeSummary?.runtimeGenerationId;
      lastDiscoveryAttempt = now;
      const pass = Promise.resolve()
        .then(async () => {
          const adapterSessionId = discoverCodexSessionId
            ? await discoverCodexSessionId(latest, runtimeFiles.codexHome)
            : findCodexPtySessionReference(runtimeFiles.codexHome) || findCodexSessionId(latest);
          const current = getSession(session.id);
          if (
            adapterSessionId &&
            current &&
            !current.adapterSessionId &&
            discoveryStillCurrent() &&
            current.runtimeSummary?.runtimeGenerationId === generation
          ) {
            updateSessionAdapterSessionId(session.id, adapterSessionId);
            discovered = true;
          }
        })
        .catch((error: unknown) => {
          console.error(`Codex session discovery failed for session ${session.id}.`, error);
        });
      discoveryPass = pass;
      try {
        await pass;
      } finally {
        if (discoveryPass === pass) discoveryPass = undefined;
      }
    };
    const discoveryTimer = setTimeout(() => {
      if (!discovered) void discoverSessionId();
    }, 500);
    const discoveryRetryTimer = setTimeout(() => {
      void discoverSessionId(true);
    }, 2_500);
    discoveryTimer.unref?.();
    discoveryRetryTimer.unref?.();

    let rolloutPass: Promise<void> | undefined;
    const flushRollout = async (final = false) => {
      if (rolloutPass) {
        await rolloutPass;
        if (!final) return;
      }
      const latest = getSession(session.id);
      if (!latest?.adapterSessionId || !ingestCodexRollout) return;
      const pass = Promise.resolve()
        .then(() =>
          ingestCodexRollout(session.id, latest.adapterSessionId!, runtimeFiles.codexHome),
        )
        .catch((error: unknown) => {
          console.error(`Codex transcript ingestion failed for session ${session.id}.`, error);
        });
      rolloutPass = pass;
      try {
        await pass;
      } finally {
        if (rolloutPass === pass) rolloutPass = undefined;
      }
    };
    const rolloutTimer = setInterval(() => {
      void flushRollout();
    }, 500);
    rolloutTimer.unref?.();

    term.onData((text, sequence) => {
      if (liveTerminalSessions.get(session.id) !== term) return;
      writeTerminalLogChunk(runtimeFiles.terminalLog, term.source, text);
      broadcastTerminalOutput(session.id, text, sequence);
      if (!discovered) void discoverSessionId();
      ingestCodexTerminalJsonLines(session.id, text);
      // Hand the raw chunk to the canonical stream; classification, the record,
      // and the needs-attention flip all derive from it downstream.
      onChunk?.(session.id, text);
    });

    term.onExit((outcome) => {
      clearInterval(rolloutTimer);
      clearTimeout(discoveryTimer);
      clearTimeout(discoveryRetryTimer);
      const wasCurrentTerminal = liveTerminalSessions.get(session.id) === term;
      if (wasCurrentTerminal) liveTerminalSessions.delete(session.id);
      if (!wasCurrentTerminal) return;
      terminalExited = true;
      void discoverSessionId(true)
        .then(() => flushRollout(true))
        .then(() => onExit?.(session.id, outcome));
      if (outcome.attachmentLost) onAttachmentLost?.(session.id);
    });
    notifyTerminalBackendAttached(session.id);
  };

  return { registerClaudeTerminal, registerCodexTerminal };
}
