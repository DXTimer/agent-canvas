import { describe, expect, test } from "bun:test";
import type { FilesystemContextRecord, SessionRecord } from "@agent-canvas/shared";
import type { LiveTerminalBackend } from "../terminal/backends";
import { createRuntimeAdapterHandlers } from "./runtime-adapter-handlers";
import { createCodexRuntimeAdapterHandler } from "./codex-runtime-adapter-handler";

function sessionRecord(): SessionRecord {
  return {
    id: "session-1",
    hostId: "host-1",
    contextId: "context-1",
    runtimeAdapter: "claude-code",
    status: "running",
    title: "Claude session",
    prompt: "Initial prompt",
    adapterSessionId: "claude-native-1",
    launchOptions: { runtimeMode: "full-access" },
    createdAt: "2026-08-15T00:00:00.000Z",
    updatedAt: "2026-08-15T00:00:00.000Z",
  };
}

function contextRecord(): FilesystemContextRecord {
  return {
    id: "context-1",
    hostId: "host-1",
    path: "/tmp/project",
    type: "arbitrary_directory",
    label: "project",
    createdAt: "2026-08-15T00:00:00.000Z",
    lastUsedAt: "2026-08-15T00:00:00.000Z",
  };
}

function terminal() {
  const writes: string[] = [];
  let killed = false;
  const backend: LiveTerminalBackend = {
    source: "test-terminal",
    write: (data) => writes.push(Buffer.isBuffer(data) ? data.toString("utf8") : data),
    resize: () => undefined,
    kill: () => {
      killed = true;
    },
    onData: () => undefined,
    onExit: () => undefined,
  };
  return { backend, writes, killed: () => killed };
}

function harness(authenticationRequired: boolean) {
  const session = sessionRecord();
  const context = contextRecord();
  const live = terminal();
  const liveTerminalSessions = new Map([[session.id, live.backend]]);
  const claudeAuthenticationRequiredSessions = new Set<string>(
    authenticationRequired ? [session.id] : [],
  );
  const claudeAuthenticationRecoverySessions = new Set<string>();
  const starts: Array<Record<string, unknown>> = [];
  const events: string[] = [];
  const handlers = createRuntimeAdapterHandlers({
    runtimeDir: "/tmp/runtime",
    liveTerminalSessions,
    claudeAuthenticationRequiredSessions,
    claudeAuthenticationRecoverySessions,
    listContexts: () => [context],
    updateSessionAdapterParentSessionId: () => undefined,
    emitRuntimeEvent: async (_sessionId, event) => {
      if (event.type === "notice") events.push(event.text);
    },
    startClaudePtySession: (_session, _context, options) => starts.push(options ?? {}),
    findClaudeHookSessionId: () => undefined,
    findClaudeResumeId: () => undefined,
    startCodexPtySession: () => undefined,
    findCodexSessionId: () => undefined,
    resolveRuntimeAdapterSessionId: () => "",
  });
  return {
    session,
    handler: handlers["claude-code"]!,
    live,
    liveTerminalSessions,
    claudeAuthenticationRequiredSessions,
    claudeAuthenticationRecoverySessions,
    starts,
    events,
  };
}

test("Codex PTY continuation submits through the backend's complete-line channel", async () => {
  const session = { ...sessionRecord(), runtimeAdapter: "codex-cli" as const };
  const live = terminal();
  const submissions: string[] = [];
  live.backend.writeLine = (text) => submissions.push(text);
  const handler = createCodexRuntimeAdapterHandler({
    runtimeDir: "/tmp/runtime",
    liveTerminalSessions: new Map([[session.id, live.backend]]),
    listContexts: () => [contextRecord()],
    updateSessionAdapterParentSessionId: () => {},
    emitRuntimeEvent: () => {},
    startCodexPtySession: () => {},
    findCodexSessionId: () => undefined,
    resolveRuntimeAdapterSessionId: () => "",
  });
  await handler.followUp(session, "Continue after recovery");
  expect(submissions).toEqual(["Continue after recovery"]);
  expect(live.writes).toEqual([]);
});

describe("Claude PTY follow-up authentication recovery", () => {
  test("writes and submits directly to an authenticated live terminal", async () => {
    const test = harness(false);

    await test.handler.followUp(test.session, "Continue");

    expect(test.live.writes).toEqual(["Continue\r"]);
    expect(test.live.killed()).toBeFalse();
    expect(test.starts).toHaveLength(0);
  });

  test("recycles an auth-stale terminal and resumes the native session", async () => {
    const test = harness(true);

    await test.handler.followUp(test.session, "Continue");

    expect(test.live.writes).toHaveLength(0);
    expect(test.live.killed()).toBeTrue();
    expect(test.liveTerminalSessions.has(test.session.id)).toBeFalse();
    expect(test.claudeAuthenticationRequiredSessions.has(test.session.id)).toBeFalse();
    expect(test.claudeAuthenticationRecoverySessions.has(test.session.id)).toBeTrue();
    expect(test.starts).toEqual([
      {
        prompt: "Continue",
        resumeId: "claude-native-1",
        launchOptions: { runtimeMode: "full-access" },
      },
    ]);
    expect(test.events).toContain("Restarting auth-stale Claude Code PTY session claude-native-1.");
  });
});
