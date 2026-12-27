import type { RuntimeAttachment, SessionRecord } from "@agent-canvas/shared";
import type { LiveTerminalBackend } from "../terminal/backends";

type RuntimeAttachmentOptions = {
  liveTerminalSessions: ReadonlyMap<string, LiveTerminalBackend>;
  terminalBackendKind: string;
  findClaudeHookSessionId: (sessionId: string) => string;
  findClaudeResumeId: (sessionId: string) => string;
  findCodexSessionId: (session: SessionRecord) => string;
  unrecoverableTerminalSessions?: ReadonlySet<string>;
};

export function runtimeAttachmentForSession(
  session: SessionRecord,
  options: RuntimeAttachmentOptions,
): RuntimeAttachment {
  const structuredTransport =
    session.transport === "claude-sdk" ||
    session.transport === "codex-app-server" ||
    session.transport === "opencode-sdk";
  if (structuredTransport) {
    const active =
      session.status === "starting" ||
      session.status === "running" ||
      session.status === "needs_attention";
    if (active) {
      return { state: "attached", backend: session.transport, recoverable: true };
    }
    return {
      state: session.adapterSessionId ? "detached" : "none",
      backend: session.transport,
      recoverable: Boolean(session.adapterSessionId),
      reason: session.adapterSessionId
        ? "No live provider connection is attached; resume will reload the native session."
        : "No live provider connection is attached and no native session id is known yet.",
    };
  }

  const terminalAdapter =
    session.runtimeAdapter === "claude-code" || session.runtimeAdapter === "codex-cli";
  if (!terminalAdapter) {
    return { state: "none", recoverable: false, reason: "Runtime adapter has no live terminal." };
  }

  if (options.unrecoverableTerminalSessions?.has(session.id)) {
    return {
      state: "detached",
      backend: options.terminalBackendKind,
      recoverable: false,
      reason:
        "The terminal is still running under an incompatible rmux protocol. Stop it or restart it with the current runtime.",
    };
  }

  const liveTerminal = options.liveTerminalSessions.get(session.id);
  if (liveTerminal) {
    return { state: "attached", backend: liveTerminal.source, recoverable: true };
  }

  const adapterSessionId = adapterSessionIdForAttachment(session, options);
  return {
    state: "detached",
    backend: options.terminalBackendKind,
    recoverable: Boolean(adapterSessionId),
    reason: adapterSessionId
      ? "No live terminal is attached; sending a follow-up will resume the native session."
      : "No live terminal is attached and no native session id is known yet.",
  };
}

function adapterSessionIdForAttachment(
  session: SessionRecord,
  options: Pick<
    RuntimeAttachmentOptions,
    "findClaudeHookSessionId" | "findClaudeResumeId" | "findCodexSessionId"
  >,
) {
  if (session.adapterSessionId) return session.adapterSessionId;
  if (session.runtimeAdapter === "claude-code") {
    return (
      options.findClaudeHookSessionId(session.id) ||
      options.findClaudeResumeId(session.id) ||
      session.id
    );
  }
  if (session.runtimeAdapter === "codex-cli") return options.findCodexSessionId(session);
  return "";
}
