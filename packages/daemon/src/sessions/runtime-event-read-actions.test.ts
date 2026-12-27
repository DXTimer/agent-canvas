import { expect, test } from "bun:test";
import type {
  HostRecord,
  RuntimeEvent,
  RuntimeEventsResponse,
  SessionRecord,
} from "@agent-canvas/shared";
import { createRuntimeEventReadActions } from "./runtime-event-read-actions";

const session: SessionRecord = {
  id: "session-1",
  hostId: "host-1",
  contextId: "ctx-1",
  runtimeAdapter: "claude-code",
  status: "running",
  title: "Work",
  prompt: "go",
  createdAt: "2026-07-13T00:00:00.000Z",
  updatedAt: "2026-07-13T00:00:00.000Z",
};

const remote: HostRecord = {
  id: "remote-1",
  name: "Remote",
  address: "http://remote.test",
  daemonVersion: "1.0.0",
  capabilities: [
    { id: "coding.runtime-events.v2", label: "Canonical events", available: true, values: ["2"] },
  ],
  lastSeen: "2026-07-13T00:00:00.000Z",
  status: "online",
};

const event: RuntimeEvent = {
  sessionId: session.id,
  providerInstanceId: "claude-sdk",
  providerKind: "claude-code",
  timestamp: "2026-07-13T00:00:00.000Z",
  type: "message_chunk",
  role: "assistant",
  text: "hello",
};

const response: RuntimeEventsResponse = {
  events: [{ sequence: 4, event }],
  lastSequence: 4,
  reset: false,
};

test("runtime event reads stay local for locally owned sessions", async () => {
  let remoteLookupCalled = false;
  const actions = createRuntimeEventReadActions({
    getSession: (sessionId) => (sessionId === session.id ? session : undefined),
    remoteHostForSession: async () => {
      remoteLookupCalled = true;
      return remote;
    },
    fetchSignedJson: async <T>() => response as T,
    replayLocal: (_sessionId, afterSequence) => ({
      ...response,
      lastSequence: afterSequence ?? 0,
    }),
  });

  const result = await actions.replayRuntimeEvents(session.id, 3);

  expect(result.lastSequence).toBe(3);
  expect(remoteLookupCalled).toBe(false);
});

test("runtime event reads proxy to the owning remote host with the cursor", async () => {
  let requestedUrl = "";
  const actions = createRuntimeEventReadActions({
    getSession: () => undefined,
    remoteHostForSession: async () => remote,
    fetchSignedJson: async <T>(_host: HostRecord, url: string) => {
      requestedUrl = url;
      return response as T;
    },
    replayLocal: () => response,
  });

  const result = await actions.replayRuntimeEvents(session.id, 3);

  expect(requestedUrl).toBe(
    "http://remote.test/api/sessions/session-1/runtime-events?afterSequence=3",
  );
  expect(result).toEqual(response);
});

test("runtime event reads reject an unknown session", async () => {
  const actions = createRuntimeEventReadActions({
    getSession: () => undefined,
    remoteHostForSession: async () => null,
    fetchSignedJson: async <T>() => response as T,
    replayLocal: () => response,
  });

  await expect(actions.replayRuntimeEvents("missing")).rejects.toMatchObject({ status: 404 });
});
