import { expect, test } from "bun:test";
import type { SessionRecord } from "@agent-canvas/shared";
import { runtimeAttachmentForSession } from "./runtime-attachment";

const options = {
  liveTerminalSessions: new Map(),
  terminalBackendKind: "rmux",
  findClaudeHookSessionId: () => "",
  findClaudeResumeId: () => "",
  findCodexSessionId: () => "",
};

function structuredSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "session-1",
    hostId: "host-1",
    contextId: "context-1",
    runtimeAdapter: "claude-code",
    transport: "claude-sdk",
    status: "running",
    title: "Structured session",
    prompt: "do work",
    adapterSessionId: "native-session-1",
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:01:00.000Z",
    ...overrides,
  };
}

test("an active structured provider is attached even though it has no terminal", () => {
  expect(runtimeAttachmentForSession(structuredSession(), options)).toEqual({
    state: "attached",
    backend: "claude-sdk",
    recoverable: true,
  });
});

test("a stopped structured provider with a native id is detached and resumable", () => {
  expect(
    runtimeAttachmentForSession(structuredSession({ status: "stopped" }), options),
  ).toMatchObject({
    state: "detached",
    backend: "claude-sdk",
    recoverable: true,
  });
});

test("an idle Codex app-server session can resume its native thread", () => {
  expect(
    runtimeAttachmentForSession(
      structuredSession({
        runtimeAdapter: "codex-cli",
        transport: "codex-app-server",
        status: "finished",
      }),
      options,
    ),
  ).toMatchObject({
    state: "detached",
    backend: "codex-app-server",
    recoverable: true,
  });
});

test("an incompatible live rmux session is detached but not resumable", () => {
  expect(
    runtimeAttachmentForSession(structuredSession({ transport: "claude-pty" }), {
      ...options,
      unrecoverableTerminalSessions: new Set(["session-1"]),
    }),
  ).toMatchObject({
    state: "detached",
    backend: "rmux",
    recoverable: false,
  });
});
