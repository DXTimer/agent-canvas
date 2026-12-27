import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { FilesystemContextRecord, SessionRecord } from "@agent-canvas/shared";
import { attachTerminalBackend, terminalBackendKind, type LiveTerminalBackend } from "./backends";
import { createCodexPtyRuntimeFiles } from "./codex-runtime-files";
import { latestClaudeHookLog } from "./claude-session-discovery";
import { probeRmuxSession, rmuxSessionCwd, type RmuxSessionProbe } from "./rmux-terminal-backend";
import { discoverAgentCanvasRmuxSessionIds } from "./rmux-session-discovery";
import { terminalRuntimeEnv } from "./runtime-args";
import {
  runtimeDiagnostic,
  type EmitRuntimeFact,
} from "../sessions/provider-runtime/runtime-facts";

type RegisterClaudeTerminal = (
  session: SessionRecord,
  term: LiveTerminalBackend,
  runtimeFiles: { sessionRuntimeDir: string; hookLog: string },
  connect: { summary: string; raw: Record<string, unknown> },
) => void;

type RegisterCodexTerminal = (
  session: SessionRecord,
  term: LiveTerminalBackend,
  runtimeFiles: { runDir: string; terminalLog: string },
  connect: { summary: string; raw: Record<string, unknown> },
) => void;

function terminalRuntimeAdapter(adapter: string) {
  return adapter === "claude-code" || adapter === "codex-cli";
}

export function createLiveTerminalRecovery({
  runtimeDir,
  liveTerminalSessions,
  listRecoverySessions,
  sessionExists,
  listContexts,
  emitRuntimeEvent,
  registerClaudeTerminal,
  registerCodexTerminal,
  unrecoverableTerminalSessions,
  recoverOrphanSession,
  discoverRmuxSessionIds = discoverAgentCanvasRmuxSessionIds,
  probeRmux = probeRmuxSession,
  inspectRmuxCwd = rmuxSessionCwd,
}: {
  runtimeDir: string;
  liveTerminalSessions: ReadonlyMap<string, LiveTerminalBackend>;
  listRecoverySessions: () => SessionRecord[];
  sessionExists: (sessionId: string) => boolean;
  listContexts: () => FilesystemContextRecord[];
  emitRuntimeEvent: EmitRuntimeFact;
  registerClaudeTerminal: RegisterClaudeTerminal;
  registerCodexTerminal: RegisterCodexTerminal;
  unrecoverableTerminalSessions: Set<string>;
  recoverOrphanSession: (sessionId: string, cwd?: string) => SessionRecord | undefined;
  discoverRmuxSessionIds?: () => string[];
  probeRmux?: (sessionId: string) => RmuxSessionProbe;
  inspectRmuxCwd?: (sessionId: string) => string | undefined;
}) {
  const isStructured = (session: SessionRecord) =>
    session.transport === "codex-app-server" ||
    session.transport === "claude-sdk" ||
    session.transport === "opencode-sdk";
  // Snapshot before serving: a newly launched provider must not be mistaken
  // for a persisted connection when deferred startup reconciliation runs.
  const structuredAtStartup = new Map(
    listRecoverySessions()
      .filter(isStructured)
      .map((session) => [session.id, session.updatedAt]),
  );
  const markSessionDetachedAfterRestart = (session: SessionRecord, reason: string) => {
    void Promise.resolve(
      emitRuntimeEvent(session.id, {
        type: "runtime_observation",
        source: session.runtimeAdapter === "codex-cli" ? "codex-pty" : "claude-agents",
        activity: "unavailable",
        reason,
      }),
    ).catch((error: unknown) => console.error("Canonical runtime commit failed.", error));
  };

  const recoverLiveTerminalSession = (session: SessionRecord) => {
    if (liveTerminalSessions.has(session.id)) return;

    const probe = probeRmux(session.id);
    if (probe.state === "incompatible") {
      unrecoverableTerminalSessions.add(session.id);
      markSessionDetachedAfterRestart(
        session,
        `The live rmux server is incompatible with the installed client: ${probe.detail}`,
      );
      return;
    }
    if (probe.state !== "compatible") {
      markSessionDetachedAfterRestart(
        session,
        "No matching rmux session was found for this Agent Canvas session.",
      );
      return;
    }
    unrecoverableTerminalSessions.delete(session.id);

    const context = listContexts().find((candidate) => candidate.id === session.contextId);
    if (!context) {
      markSessionDetachedAfterRestart(
        session,
        "The filesystem context for this session is no longer available.",
      );
      return;
    }

    let term: LiveTerminalBackend;
    try {
      term = attachTerminalBackend(session.id, {
        cols: 120,
        rows: 36,
        cwd: context.path,
        env: terminalRuntimeEnv(undefined, session.runtimeAdapter, context.path, (warning) =>
          emitRuntimeEvent(
            session.id,
            runtimeDiagnostic("Project mise environment unavailable.", {
              level: "warning",
              body: warning,
            }),
          ),
        ),
      });
    } catch (error) {
      markSessionDetachedAfterRestart(
        session,
        error instanceof Error ? error.message : String(error),
      );
      return;
    }

    if (session.runtimeAdapter === "claude-code") {
      const sessionRuntimeDir = join(runtimeDir, "claude-code", session.id);
      mkdirSync(sessionRuntimeDir, { recursive: true });
      registerClaudeTerminal(
        session,
        term,
        {
          sessionRuntimeDir,
          hookLog:
            latestClaudeHookLog(runtimeDir, session.id) ??
            join(sessionRuntimeDir, "hook-events.jsonl"),
        },
        {
          summary: "Reattached to the surviving live terminal.",
          raw: { source: term.source, backend: terminalBackendKind, recovered: true },
        },
      );
      return;
    }

    const runtimeFiles = createCodexPtyRuntimeFiles(runtimeDir, session, `recover-${Date.now()}`);
    registerCodexTerminal(session, term, runtimeFiles, {
      summary: "Reattached to the surviving live terminal.",
      raw: { source: term.source, backend: terminalBackendKind, recovered: true },
    });
  };

  const recoverLiveTerminalSessions = () => {
    for (const session of listRecoverySessions().filter(isStructured)) {
      if (structuredAtStartup.get(session.id) !== session.updatedAt) continue;
      structuredAtStartup.delete(session.id);
      void Promise.resolve(
        emitRuntimeEvent(session.id, {
          type: "runtime_observation",
          source:
            session.transport === "codex-app-server"
              ? "codex-app-server"
              : session.transport === "opencode-sdk"
                ? "opencode-sdk"
                : "claude-sdk",
          activity: "unavailable",
          reason:
            "The daemon lost its control connection; native recovery must establish the worker outcome.",
        }),
      ).catch((error: unknown) => console.error("Canonical runtime commit failed.", error));
    }
    if (terminalBackendKind !== "rmux") {
      const candidates = listRecoverySessions().filter(
        (session) => terminalRuntimeAdapter(session.runtimeAdapter) && !isStructured(session),
      );
      for (const session of candidates) {
        markSessionDetachedAfterRestart(
          session,
          `Terminal backend ${terminalBackendKind} cannot be reattached after daemon restart.`,
        );
      }
      return;
    }

    for (const sessionId of discoverRmuxSessionIds()) {
      if (sessionExists(sessionId)) continue;
      const probe = probeRmux(sessionId);
      if (probe.state === "missing") continue;
      const recovered = recoverOrphanSession(
        sessionId,
        probe.state === "compatible" ? inspectRmuxCwd(sessionId) : undefined,
      );
      if (!recovered) continue;
    }

    const candidates = listRecoverySessions().filter(
      (session) => terminalRuntimeAdapter(session.runtimeAdapter) && !isStructured(session),
    );
    for (const session of candidates) recoverLiveTerminalSession(session);
  };

  return {
    recoverLiveTerminalSession,
    recoverLiveTerminalSessions,
    markSessionDetachedAfterRestart,
  };
}
