import { runtimeDiagnostic, type EmitRuntimeFact } from "./provider-runtime/runtime-facts";
import type {
  FilesystemContextRecord,
  RuntimeAdapter,
  SessionLaunchOptions,
  SessionRecord,
} from "@agent-canvas/shared";
import type { LiveTerminalBackend } from "../terminal/backends";
import { readClaudeTerminalLog } from "../terminal/runtime-log-readers";
import type { CodexPtySessionOptions } from "./codex-pty-session-runner";
import { createCodexRuntimeAdapterHandler } from "./codex-runtime-adapter-handler";
import type { RuntimeAdapterHandler } from "./runtime-adapter-dispatch";

type RuntimeAdapterHandlerActions = {
  runtimeDir: string;
  liveTerminalSessions: Map<string, LiveTerminalBackend>;
  claudeAuthenticationRequiredSessions: Set<string>;
  claudeAuthenticationRecoverySessions: Set<string>;
  listContexts: () => FilesystemContextRecord[];
  updateSessionAdapterParentSessionId: (sessionId: string, adapterParentSessionId: string) => void;
  emitRuntimeEvent: EmitRuntimeFact;
  startClaudePtySession: (
    session: SessionRecord,
    context: FilesystemContextRecord,
    options?: {
      prompt?: string;
      resumeId?: string;
      fork?: boolean;
      launchOptions?: SessionLaunchOptions;
    },
  ) => void;
  findClaudeHookSessionId: (sessionId: string) => string | undefined;
  findClaudeResumeId: (sessionId: string) => string | undefined;
  startCodexPtySession: (
    session: SessionRecord,
    context: FilesystemContextRecord,
    options: CodexPtySessionOptions,
  ) => void;
  findCodexSessionId: (session: SessionRecord) => string | undefined;
  resolveRuntimeAdapterSessionId: (session: SessionRecord) => string;
};

export function createRuntimeAdapterHandlers({
  runtimeDir,
  liveTerminalSessions,
  claudeAuthenticationRequiredSessions,
  claudeAuthenticationRecoverySessions,
  listContexts,
  updateSessionAdapterParentSessionId,
  emitRuntimeEvent,
  startClaudePtySession,
  findClaudeHookSessionId,
  findClaudeResumeId,
  startCodexPtySession,
  findCodexSessionId,
  resolveRuntimeAdapterSessionId,
}: RuntimeAdapterHandlerActions): Partial<Record<RuntimeAdapter, RuntimeAdapterHandler>> {
  const claudeCodeRuntimeAdapter: RuntimeAdapterHandler = {
    async start(session, context, request) {
      if (request.mode === "real") {
        startClaudePtySession(session, context, {
          prompt: request.prompt,
          launchOptions: request.launchOptions,
        });
        return;
      }

      await emitRuntimeEvent(session.id, {
        type: "runtime_observation",
        source: "claude-agents",
        activity: "unavailable",
        reason: "Native runtime is unavailable.",
      });
      await emitRuntimeEvent(
        session.id,
        runtimeDiagnostic(
          "Claude Code requires real mode to start an interactive PTY.",
          {
            level: "warning",
            body: "Start Claude Code in real mode.",
          },
          false,
        ),
      );
    },
    async resume(session, context) {
      const resumeId =
        session.adapterSessionId ||
        findClaudeHookSessionId(session.id) ||
        findClaudeResumeId(session.id) ||
        session.id;
      if (!resumeId) {
        await emitRuntimeEvent(session.id, {
          type: "runtime_observation",
          source: "claude-agents",
          activity: "unavailable",
          reason: "Native runtime is unavailable.",
        });
        await emitRuntimeEvent(
          session.id,
          runtimeDiagnostic(
            "This Claude Code session has no known resume id.",
            {
              level: "warning",
              body: "Wait for Claude hooks to report a session_id, or open the terminal trace to find a resume command.",
            },
            false,
          ),
        );
        return;
      }
      startClaudePtySession(session, context, {
        resumeId,
        launchOptions: session.launchOptions,
      });
    },
    async followUp(session, text) {
      const liveTerminal = liveTerminalSessions.get(session.id);
      if (liveTerminal && !claudeAuthenticationRequiredSessions.has(session.id)) {
        // Programmatic turns use the backend's line-submission primitive when
        // available. Rmux writes the complete UTF-8 prompt first, then submits
        // C-m after a short compositor-settle delay; the real Claude full-screen
        // composer otherwise leaves some resumed-session prompts unsubmitted.
        if (liveTerminal.writeLine) liveTerminal.writeLine(text);
        else liveTerminal.write(`${text}\r`);
        await emitRuntimeEvent(
          session.id,
          runtimeDiagnostic("Follow-up sent to the live Claude Code terminal.", undefined, false),
        );
        return;
      }

      const context = listContexts().find((candidate) => candidate.id === session.contextId);
      const resumeId =
        session.adapterSessionId ||
        findClaudeHookSessionId(session.id) ||
        findClaudeResumeId(session.id) ||
        session.id;
      if (liveTerminal && context && resumeId) {
        // Claude caches a failed Keychain lookup for the lifetime of the
        // process. Once the user has completed /login, typing into that same
        // process only repeats "Login expired". Recycle just that PTY and use
        // Claude's native resume id so the conversation and worktree survive.
        claudeAuthenticationRequiredSessions.delete(session.id);
        claudeAuthenticationRecoverySessions.add(session.id);
        liveTerminalSessions.delete(session.id);
        try {
          liveTerminal.kill();
        } catch {
          // Starting the replacement is still the best recovery path.
        }
        await emitRuntimeEvent(
          session.id,
          runtimeDiagnostic(
            `Restarting auth-stale Claude Code PTY session ${resumeId}.`,
            undefined,
            false,
          ),
        );
        startClaudePtySession(session, context, {
          prompt: text,
          resumeId,
          launchOptions: session.launchOptions,
        });
        return;
      }
      if (context && resumeId) {
        await emitRuntimeEvent(
          session.id,
          runtimeDiagnostic(`Resuming Claude Code PTY session ${resumeId}.`, undefined, false),
        );
        startClaudePtySession(session, context, {
          prompt: text,
          resumeId,
          launchOptions: session.launchOptions,
        });
        return;
      }

      await emitRuntimeEvent(session.id, {
        type: "runtime_observation",
        source: "claude-agents",
        activity: "unavailable",
        reason: "Native runtime is unavailable.",
      });
      await emitRuntimeEvent(
        session.id,
        runtimeDiagnostic(
          "This Claude Code session is not currently attached and has no known resume id.",
          {
            level: "warning",
            body: "Open the terminal trace to find a resume command, or start a new linked session.",
          },
          false,
        ),
      );
    },
    async fork(parentSession, childSession, context, request) {
      const resumeId =
        resolveRuntimeAdapterSessionId(parentSession) || findClaudeResumeId(parentSession.id);
      if (!resumeId) {
        await emitRuntimeEvent(childSession.id, {
          type: "runtime_observation",
          source: "claude-agents",
          activity: "unavailable",
          reason: "Native runtime is unavailable.",
        });
        await emitRuntimeEvent(
          childSession.id,
          runtimeDiagnostic(
            "This Claude Code session has no known adapter-native session id to fork.",
            {
              level: "warning",
              body: "Wait for Claude hooks to report a session_id, or open the terminal trace to find a resume command.",
            },
            false,
          ),
        );
        return;
      }
      updateSessionAdapterParentSessionId(childSession.id, resumeId);
      startClaudePtySession(childSession, context, {
        prompt: request.prompt?.trim() || childSession.prompt,
        resumeId,
        fork: true,
        launchOptions: childSession.launchOptions ?? parentSession.launchOptions,
      });
    },
    resolveAdapterSessionId(session) {
      return (
        session.adapterSessionId ||
        findClaudeHookSessionId(session.id) ||
        findClaudeResumeId(session.id) ||
        session.id
      );
    },
    async cleanup(session) {
      claudeAuthenticationRequiredSessions.delete(session.id);
      claudeAuthenticationRecoverySessions.delete(session.id);
      const liveTerminal = liveTerminalSessions.get(session.id);
      if (!liveTerminal) return;
      if (liveTerminal.stop) await liveTerminal.stop();
      else liveTerminal.kill();
      liveTerminalSessions.delete(session.id);
    },
    terminalLog(session) {
      return readClaudeTerminalLog(runtimeDir, session.id);
    },
  };

  const codexCliRuntimeAdapter = createCodexRuntimeAdapterHandler({
    runtimeDir,
    liveTerminalSessions,
    listContexts,
    updateSessionAdapterParentSessionId,
    emitRuntimeEvent,
    startCodexPtySession,
    findCodexSessionId,
    resolveRuntimeAdapterSessionId,
  });

  return {
    "claude-code": claudeCodeRuntimeAdapter,
    "codex-cli": codexCliRuntimeAdapter,
  };
}
