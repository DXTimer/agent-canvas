import { expect, test } from "bun:test";
import type { FilesystemContextRecord, SessionRecord } from "@agent-canvas/shared";
import { createSessionResumeActions } from "./resume-actions";

const context: FilesystemContextRecord = {
  id: "ctx-1",
  hostId: "host-1",
  path: "/repo",
  type: "repo_main",
  label: "repo",
  createdAt: "2026-07-01T00:00:00.000Z",
  lastUsedAt: "2026-07-01T00:00:00.000Z",
};

function detachedSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "session-1",
    hostId: "host-1",
    contextId: context.id,
    runtimeAdapter: "claude-code",
    status: "stopped",
    title: "Resume me",
    prompt: "original task",
    adapterSessionId: "native-session-1",
    runtimeAttachment: {
      state: "detached",
      backend: "rmux",
      recoverable: true,
    },
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:05:00.000Z",
    ...overrides,
  };
}

test("session resume invokes the promptless runtime operation in place", async () => {
  let session = detachedSession();
  const calls: Array<{ sessionId: string; contextId: string }> = [];
  let resolved = 0;
  const actions = createSessionResumeActions({
    getSession: (sessionId) => (sessionId === session.id ? session : undefined),
    listContexts: () => [context],
    workspaceExists: () => true,
    remoteHostForSession: async () => null,
    fetchSignedJson: async <T>() => ({}) as T,
    assertLocalWritable: () => {},
    assertHostWritable: () => {},
    resolveSessionAttention: () => {
      resolved += 1;
    },
    resumeRuntime: (record, runtimeContext) => {
      calls.push({ sessionId: record.id, contextId: runtimeContext.id });
      session = { ...session, status: "starting" };
    },
  });

  const response = await actions.resumeLocalSession(session.id);

  expect(calls).toEqual([{ sessionId: session.id, contextId: context.id }]);
  expect(resolved).toBe(1);
  expect(response.session.status).toBe("starting");
});

test("session resume rejects an attached runtime", async () => {
  const session = detachedSession({
    runtimeAttachment: { state: "attached", backend: "rmux-control", recoverable: true },
  });
  let resumed = false;
  const actions = createSessionResumeActions({
    getSession: () => session,
    listContexts: () => [context],
    workspaceExists: () => true,
    remoteHostForSession: async () => null,
    fetchSignedJson: async <T>() => ({}) as T,
    assertLocalWritable: () => {},
    assertHostWritable: () => {},
    resolveSessionAttention: () => {},
    resumeRuntime: () => {
      resumed = true;
    },
  });

  await expect(actions.resumeLocalSession(session.id)).rejects.toThrow(
    "Only a recoverable detached session can be resumed in place.",
  );
  expect(resumed).toBe(false);
});

test("session resume refuses a workspace that is no longer on disk", async () => {
  const session = detachedSession();
  let resumed = false;
  const actions = createSessionResumeActions({
    getSession: () => session,
    listContexts: () => [context],
    workspaceExists: (path) => path !== context.path,
    remoteHostForSession: async () => null,
    fetchSignedJson: async <T>() => ({}) as T,
    assertLocalWritable: () => {},
    assertHostWritable: () => {},
    resolveSessionAttention: () => {},
    resumeRuntime: () => {
      resumed = true;
    },
  });

  await expect(actions.resumeLocalSession(session.id)).rejects.toThrow(
    "Session workspace no longer exists: /repo",
  );
  expect(resumed).toBe(false);
});
