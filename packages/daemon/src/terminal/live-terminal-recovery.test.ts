import { expect, test } from "bun:test";
import type { BareRuntimeEvent, SessionRecord } from "@agent-canvas/shared";
import { createLiveTerminalRecovery } from "./live-terminal-recovery";

const orphanId = "8b703fef-f7d9-43d4-be23-6b59c6a9782f";

test("startup exposes a detached structured worker as resumable instead of probing a terminal", () => {
  const session: SessionRecord = {
    id: "worker",
    hostId: "local",
    contextId: "repo",
    runtimeAdapter: "codex-cli",
    transport: "codex-app-server",
    adapterSessionId: "native-thread",
    status: "needs_attention",
    title: "Worker",
    prompt: "Choose format",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const observations: BareRuntimeEvent[] = [];
  const recovery = createLiveTerminalRecovery({
    runtimeDir: "/tmp/structured-recovery",
    liveTerminalSessions: new Map(),
    listRecoverySessions: () => [session],
    sessionExists: () => true,
    listContexts: () => [],
    emitRuntimeEvent: (_id, event) => {
      observations.push(event);
    },
    registerClaudeTerminal: () => {},
    registerCodexTerminal: () => {},
    unrecoverableTerminalSessions: new Set(),
    recoverOrphanSession: () => undefined,
    discoverRmuxSessionIds: () => [],
    probeRmux: () => {
      throw new Error("Structured providers have no terminal");
    },
  });
  recovery.recoverLiveTerminalSessions();
  expect(session.status).toBe("needs_attention");
  expect(observations[0]).toMatchObject({
    type: "runtime_observation",
    activity: "unavailable",
    source: "codex-app-server",
  });
  expect(session.adapterSessionId).toBe("native-thread");
});

test("discovers a missing incompatible rmux session and surfaces it as non-resumable", () => {
  const sessions: SessionRecord[] = [];
  const unrecoverable = new Set<string>();
  const events: BareRuntimeEvent[] = [];
  const recovery = createLiveTerminalRecovery({
    runtimeDir: "/tmp/agent-canvas-test-runtime",
    liveTerminalSessions: new Map(),
    listRecoverySessions: () => sessions,
    sessionExists: (sessionId) => sessions.some((session) => session.id === sessionId),
    listContexts: () => [],
    emitRuntimeEvent: (_id, event) => {
      events.push(event);
    },
    registerClaudeTerminal: () => undefined,
    registerCodexTerminal: () => undefined,
    unrecoverableTerminalSessions: unrecoverable,
    recoverOrphanSession: (sessionId) => {
      const session: SessionRecord = {
        id: sessionId,
        hostId: "host-1",
        contextId: `recovered:${sessionId}`,
        runtimeAdapter: "claude-code",
        status: "running",
        title: "pull-latest-main",
        prompt: "recovered",
        createdAt: "2026-07-30T00:00:00.000Z",
        updatedAt: "2026-07-31T12:00:00.000Z",
      };
      sessions.push(session);
      return session;
    },
    discoverRmuxSessionIds: () => [orphanId],
    probeRmux: () => ({ state: "incompatible", detail: "protocol version mismatch" }),
  });

  recovery.recoverLiveTerminalSessions();

  expect(sessions).toHaveLength(1);
  expect(sessions[0]).toMatchObject({ id: orphanId, status: "running" });
  expect(unrecoverable.has(orphanId)).toBe(true);
  expect(events).toEqual([
    {
      type: "runtime_observation",
      source: "claude-agents",
      activity: "unavailable",
      reason:
        "The live rmux server is incompatible with the installed client: protocol version mismatch",
    },
  ]);
});
