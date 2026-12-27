import { runtimeDiagnostic, type EmitRuntimeFact } from "./provider-runtime/runtime-facts";
import type { FilesystemContextRecord, SessionRecord } from "@agent-canvas/shared";
import type { LiveTerminalBackend } from "../terminal/backends";
import { readCodexTerminalLog } from "../terminal/runtime-log-readers";
import type { CodexPtySessionOptions } from "./codex-pty-session-runner";
import type { RuntimeAdapterHandler } from "./runtime-adapter-dispatch";

export function createCodexRuntimeAdapterHandler({
  runtimeDir,
  liveTerminalSessions,
  listContexts,
  updateSessionAdapterParentSessionId,
  emitRuntimeEvent,
  startCodexPtySession,
  findCodexSessionId,
  resolveRuntimeAdapterSessionId,
}: {
  runtimeDir: string;
  liveTerminalSessions: Map<string, LiveTerminalBackend>;
  listContexts: () => FilesystemContextRecord[];
  updateSessionAdapterParentSessionId: (sessionId: string, adapterParentSessionId: string) => void;
  emitRuntimeEvent: EmitRuntimeFact;
  startCodexPtySession: (
    session: SessionRecord,
    context: FilesystemContextRecord,
    options: CodexPtySessionOptions,
  ) => void;
  findCodexSessionId: (session: SessionRecord) => string | undefined;
  resolveRuntimeAdapterSessionId: (session: SessionRecord) => string;
}): RuntimeAdapterHandler {
  return {
    async start(session, context, request) {
      startCodexPtySession(session, context, {
        kind: "start",
        prompt: request.prompt,
        launchOptions: request.launchOptions,
      });
    },
    async resume(session, context) {
      const adapterSessionId = resolveRuntimeAdapterSessionId(session);
      if (!adapterSessionId) {
        await emitRuntimeEvent(session.id, {
          type: "runtime_observation",
          source: "codex-pty",
          activity: "unavailable",
          reason: "Native runtime is unavailable.",
        });
        await emitRuntimeEvent(
          session.id,
          runtimeDiagnostic(
            "This Codex session has no known adapter-native session id to resume.",
            {
              level: "warning",
              body: "Wait for Codex session-file discovery to finish, or use the live terminal while it is attached.",
            },
            false,
          ),
        );
        return;
      }
      startCodexPtySession(session, context, {
        kind: "resume",
        adapterSessionId,
        launchOptions: session.launchOptions,
      });
    },
    async followUp(session, text) {
      const liveTerminal = liveTerminalSessions.get(session.id);
      if (liveTerminal) {
        // Submit after the rmux compositor has accepted the complete prompt,
        // matching the live Claude path and the backend's line primitive.
        if (liveTerminal.writeLine) liveTerminal.writeLine(text);
        else liveTerminal.write(`${text}\r`);
        await emitRuntimeEvent(
          session.id,
          runtimeDiagnostic("Follow-up sent to the live Codex CLI terminal.", undefined, false),
        );
        return;
      }

      const context = listContexts().find((candidate) => candidate.id === session.contextId);
      if (!context) {
        await emitRuntimeEvent(session.id, {
          type: "runtime_observation",
          source: "codex-pty",
          activity: "unavailable",
          reason: "Native runtime is unavailable.",
        });
        await emitRuntimeEvent(
          session.id,
          runtimeDiagnostic(
            "This Codex session has no available context.",
            {
              level: "warning",
              body: "The filesystem context may have been removed or is outside the allowed roots.",
            },
            false,
          ),
        );
        return;
      }

      const adapterSessionId = resolveRuntimeAdapterSessionId(session);
      if (!adapterSessionId) {
        await emitRuntimeEvent(session.id, {
          type: "runtime_observation",
          source: "codex-pty",
          activity: "unavailable",
          reason: "Native runtime is unavailable.",
        });
        await emitRuntimeEvent(
          session.id,
          runtimeDiagnostic(
            "This Codex session has no known adapter-native session id to resume.",
            {
              level: "warning",
              body: "Wait for Codex session-file discovery to finish, or use the live terminal while it is attached.",
            },
            false,
          ),
        );
        return;
      }

      startCodexPtySession(session, context, {
        kind: "resume",
        prompt: text,
        adapterSessionId,
        launchOptions: session.launchOptions,
      });
    },
    async fork(parentSession, childSession, context, request) {
      const adapterParentSessionId = resolveRuntimeAdapterSessionId(parentSession);
      if (!adapterParentSessionId) {
        await emitRuntimeEvent(childSession.id, {
          type: "runtime_observation",
          source: "codex-pty",
          activity: "unavailable",
          reason: "Native runtime is unavailable.",
        });
        await emitRuntimeEvent(
          childSession.id,
          runtimeDiagnostic(
            "This Codex session has no known adapter-native session id to fork.",
            {
              level: "warning",
              body: "Wait for Codex session-file discovery to finish before forking.",
            },
            false,
          ),
        );
        return;
      }
      updateSessionAdapterParentSessionId(childSession.id, adapterParentSessionId);
      startCodexPtySession(childSession, context, {
        kind: "fork",
        prompt: request.prompt?.trim() || childSession.prompt,
        adapterParentSessionId,
        launchOptions: childSession.launchOptions ?? parentSession.launchOptions,
      });
    },
    resolveAdapterSessionId(session) {
      return session.adapterSessionId || findCodexSessionId(session) || "";
    },
    async cleanup(session) {
      const liveTerminal = liveTerminalSessions.get(session.id);
      if (liveTerminal) {
        if (liveTerminal.stop) await liveTerminal.stop();
        else liveTerminal.kill();
        liveTerminalSessions.delete(session.id);
      }
    },
    terminalLog(session) {
      return readCodexTerminalLog(runtimeDir, session.id);
    },
  };
}
