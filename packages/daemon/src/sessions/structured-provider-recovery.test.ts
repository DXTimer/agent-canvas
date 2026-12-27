import { expect, test } from "bun:test";
import type {
  FilesystemContextRecord,
  ProviderSessionBinding,
  SessionRecord,
} from "@agent-canvas/shared";
import { recoverStructuredProviderSessions } from "./structured-provider-recovery";

const context: FilesystemContextRecord = {
  id: "context-1",
  hostId: "host-1",
  path: "/tmp/context-1",
  type: "controlled_workspace",
  label: "Context",
  managedBy: "agent-canvas",
  createdAt: "2026-09-17T00:00:00.000Z",
  lastUsedAt: "2026-09-17T00:00:00.000Z",
};

function session(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "session-1",
    hostId: "host-1",
    contextId: context.id,
    runtimeAdapter: "codex-cli",
    transport: "codex-app-server",
    status: "needs_attention",
    adapterSessionId: "thread-1",
    prompt: "",
    title: "Workflow executor",
    launchOptions: { runtimeMode: "approval-required" },
    createdAt: context.createdAt,
    updatedAt: context.lastUsedAt,
    ...overrides,
  };
}

test("recovers only active Codex app-server sessions with a native thread id", () => {
  const resumed: string[] = [];
  const errors: string[] = [];
  const resume = (
    record: SessionRecord,
    _context: FilesystemContextRecord,
  ): ProviderSessionBinding => {
    resumed.push(record.id);
    return {
      sessionId: record.id,
      providerInstanceId: "codex-app-server",
      adapterSessionId: record.adapterSessionId,
      status: "starting",
    };
  };
  const count = recoverStructuredProviderSessions({
    sessions: [
      session(),
      session({ id: "finished", status: "finished" }),
      session({ id: "other-transport", transport: "codex-pty" }),
      session({ id: "no-thread", adapterSessionId: undefined }),
    ],
    contexts: [context],
    isMaestroSession: () => false,
    resume,
    reportError: (message) => errors.push(message),
  });
  expect(count).toBe(1);
  expect(resumed).toEqual(["session-1"]);
  expect(errors).toEqual([]);
});

test("reports missing contexts and resume failures without stopping other sessions", () => {
  const resumed: string[] = [];
  const errors: string[] = [];
  const count = recoverStructuredProviderSessions({
    sessions: [
      session({ id: "missing-context", contextId: "gone" }),
      session({ id: "resume-fails" }),
      session({ id: "after-failure" }),
    ],
    contexts: [context],
    isMaestroSession: () => false,
    resume: (record: SessionRecord) => {
      if (record.id === "resume-fails") throw new Error("spawn failed");
      resumed.push(record.id);
      return {
        sessionId: record.id,
        providerInstanceId: "codex-app-server",
        adapterSessionId: record.adapterSessionId,
        status: "starting",
      };
    },
    reportError: (message) => errors.push(message),
  });
  expect(count).toBe(1);
  expect(resumed).toEqual(["after-failure"]);
  expect(errors).toEqual([
    "Structured session missing-context cannot resume: context is unavailable.",
    "Structured session resume-fails resume after daemon restart failed.",
  ]);
});

test("Root attempts are recovered by the Root conductor rather than resumed as worker threads", () => {
  const resumed: string[] = [];
  const maestroSessionIds = new Set(["root-answered", "root-clarification", "root-interrupted"]);
  const count = recoverStructuredProviderSessions({
    sessions: [
      session({ id: "root-answered", status: "running" }),
      session({ id: "root-clarification", status: "needs_attention" }),
      session({ id: "root-interrupted", status: "starting" }),
      session({ id: "worker", status: "running" }),
    ],
    contexts: [context],
    isMaestroSession: (sessionId: string) => maestroSessionIds.has(sessionId),
    resume: (record: SessionRecord) => {
      resumed.push(record.id);
      return {
        sessionId: record.id,
        providerInstanceId: "codex-app-server",
        adapterSessionId: record.adapterSessionId,
        status: "starting",
      };
    },
  });
  expect(resumed).toEqual(["worker"]);
  expect(count).toBe(1);
});

test("resumes all supported structured transports without replaying a prompt", () => {
  const seen: string[] = [];
  const count = recoverStructuredProviderSessions({
    sessions: ["codex-app-server", "claude-sdk", "acp", "opencode-sdk"].map((transport) =>
      session({ id: transport, transport: transport as SessionRecord["transport"] }),
    ),
    contexts: [context],
    isMaestroSession: () => false,
    resume: (record) => {
      seen.push(record.id);
      return { sessionId: record.id, providerInstanceId: record.id, status: "starting" };
    },
  });
  expect(count).toBe(3);
  expect(seen).toEqual(["codex-app-server", "claude-sdk", "opencode-sdk"]);
});

test("deferred recovery rechecks startup ownership and lets later Stop win", () => {
  const original = { ...session(), providerInstanceId: "original" };
  for (const current of [
    undefined,
    { ...original, status: "stopped" as const },
    { ...original, adapterSessionId: "new-native" },
    { ...original, providerInstanceId: "other" },
  ]) {
    let calls = 0;
    expect(
      recoverStructuredProviderSessions({
        sessions: [original],
        contexts: [context],
        isMaestroSession: () => false,
        getCurrentSession: () => current,
        resume: () => {
          calls++;
          throw new Error("must not resume");
        },
      }),
    ).toBe(0);
    expect(calls).toBe(0);
  }
  const newer = session({ id: "created-after-listen" });
  const resumed: string[] = [];
  expect(
    recoverStructuredProviderSessions({
      sessions: [original],
      contexts: [context],
      isMaestroSession: () => false,
      getCurrentSession: (id) => (id === original.id ? original : newer),
      resume: (record) => {
        resumed.push(record.id);
        return { sessionId: record.id, providerInstanceId: "original", status: "starting" };
      },
    }),
  ).toBe(1);
  expect(resumed).toEqual([original.id]);
});
