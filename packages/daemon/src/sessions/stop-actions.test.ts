import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { NormalizedEventRecord, SessionRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createSessionStopActions } from "./stop-actions";
import { insertEvent, insertSession, listEvents, listSessions, updateSessionStatus } from "./store";

const runningSession = (): SessionRecord => ({
  id: "session-1",
  hostId: "host-1",
  contextId: "ctx-1",
  runtimeAdapter: "codex-cli",
  status: "running",
  title: "Active work",
  prompt: "do it",
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:05:00.000Z",
});

test("session stop preserves the session row and records stopped status", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  insertSession(sqlite, runningSession());

  let cleanupCount = 0;
  let closeReason = "";
  let settleAttempts = 0;
  const actions = createSessionStopActions({
    getSession: (sessionId) => listSessions(sqlite).find((session) => session.id === sessionId),
    remoteHostForSession: async () => null,
    fetchSignedJson: async <T>() => ({}) as T,
    cleanupRuntimeAdapter: () => {
      cleanupCount += 1;
    },
    closeTerminalClients: (_sessionId, _code, reason) => {
      closeReason = reason ?? "";
    },
    updateSessionStatus: (sessionId, status) =>
      updateSessionStatus(
        sqlite,
        sessionId,
        status,
        "2026-07-01T00:10:00.000Z",
        "2026-07-01T00:10:00.000Z",
      ),
    recordEvent: async (sessionId, type, summary) => {
      const event: NormalizedEventRecord = {
        id: "event-1",
        sessionId,
        type,
        level: "info",
        summary,
        timestamp: "2026-07-01T00:10:00.000Z",
      };
      insertEvent(sqlite, event);
      return event;
    },
    settleStoppedConversation: async (session) => {
      settleAttempts++;
      expect(session.status).toBe("stopped");
      expect(listEvents(sqlite, session.id).map((event) => event.type)).toEqual([
        "session_stopped",
      ]);
      if (settleAttempts === 1) throw new Error("Conversation persistence unavailable");
    },
  });

  // A stopped lifecycle row alone is not enough to acknowledge a durable stop.
  // Retrying completes conversation settlement without duplicating that row.
  await expect(actions.stopLocalSession("session-1")).rejects.toThrow(
    "Conversation persistence unavailable",
  );
  const response = await actions.stopLocalSession("session-1");
  const stored = listSessions(sqlite).find((session) => session.id === "session-1");

  expect(cleanupCount).toBe(2);
  expect(settleAttempts).toBe(2);
  expect(closeReason).toBe("Session stopped");
  expect(response.session.status).toBe("stopped");
  expect(stored?.status).toBe("stopped");
  expect(stored?.stoppedAt).toBe("2026-07-01T00:10:00.000Z");
  expect(listEvents(sqlite, "session-1").map((event) => event.type)).toEqual(["session_stopped"]);
  sqlite.close();
});

test("session stop awaits native cleanup and leaves status and conversation intact on rejection", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  insertSession(sqlite, {
    ...runningSession(),
    runtimeAdapter: "claude-code",
    externalClaudeBackground: { backgroundId: "native-1", configDir: "/tmp/claude-profile" },
  });
  const stages: string[] = [];
  const gate = Promise.withResolvers<void>();
  const actions = createSessionStopActions({
    getSession: (id) => listSessions(sqlite).find((session) => session.id === id),
    remoteHostForSession: async () => null,
    fetchSignedJson: async <T>() => ({}) as T,
    cleanupRuntimeAdapter: async () => {
      stages.push("cleanup");
      await gate.promise;
    },
    closeTerminalClients: () => {
      stages.push("close");
    },
    updateSessionStatus: (id, status) => {
      stages.push("status");
      updateSessionStatus(sqlite, id, status, "2026-07-01T00:10:00Z", "2026-07-01T00:10:00Z");
    },
    recordEvent: async () => {
      stages.push("event");
      return undefined;
    },
    settleStoppedConversation: async () => {
      stages.push("settle");
    },
  });
  try {
    const stopping = actions.stopLocalSession("session-1");
    const failure = stopping.catch((error: unknown) => error);
    await Promise.resolve();
    expect(stages).toEqual(["cleanup"]);
    expect(listSessions(sqlite)[0]?.status).toBe("running");
    gate.reject(new Error("Native worker is still running"));
    expect(await failure).toEqual(new Error("Native worker is still running"));
    expect(stages).toEqual(["cleanup"]);
    expect(listSessions(sqlite)[0]?.status).toBe("running");
    expect(listEvents(sqlite, "session-1")).toEqual([]);
  } finally {
    sqlite.close();
  }
});

test("session stop publishes stopped only after asynchronous native cleanup succeeds", async () => {
  let session = runningSession();
  const stages: string[] = [];
  const gate = Promise.withResolvers<void>();
  const actions = createSessionStopActions({
    getSession: () => session,
    remoteHostForSession: async () => null,
    fetchSignedJson: async <T>() => ({}) as T,
    cleanupRuntimeAdapter: () => gate.promise,
    closeTerminalClients: () => {
      stages.push("close");
    },
    updateSessionStatus: (_id, status) => {
      session = { ...session, status };
      stages.push("status");
    },
    recordEvent: async () => {
      stages.push("event");
      return undefined;
    },
    settleStoppedConversation: async () => {
      stages.push("settle");
    },
  });
  const stopping = actions.stopLocalSession(session.id);
  expect(stages).toEqual([]);
  expect(session.status).toBe("running");
  gate.resolve();
  const result = await stopping;
  expect(stages).toEqual(["close", "status", "event", "settle"]);
  expect(result.session.status).toBe("stopped");
});
