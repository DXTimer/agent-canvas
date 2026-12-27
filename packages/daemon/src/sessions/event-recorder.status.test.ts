import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { SessionRecord } from "@agent-canvas/shared";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { initializeDaemonDatabase } from "../db/schema";
import { createSessionEventRecorder, type EventRecorderDatabase } from "./event-recorder";
import { insertSession, listSessions } from "./store";

const runningSession = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "session-1",
  hostId: "host-1",
  contextId: "ctx-1",
  runtimeAdapter: "claude-code",
  status: "running",
  title: "Active work",
  prompt: "do it",
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:05:00.000Z",
  ...overrides,
});

test("unchanged session status does not write or emit a delta", () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  insertSession(sqlite, runningSession());
  const deltas: unknown[] = [];
  const recorder = createSessionEventRecorder({
    db: sqlite as unknown as EventRecorderDatabase,
    client: createLoopbackDbClient(sqlite),
    rawEventDir: "",
    getSession: (sessionId) => listSessions(sqlite).find((session) => session.id === sessionId),
    emitDelta: (delta) => deltas.push(delta),
    createAttentionFromEventAsync: async () => undefined,
    now: () => "2026-07-01T00:10:00.000Z",
  });

  expect(recorder.updateSessionStatus("session-1", "running")).toBe(false);
  expect(listSessions(sqlite)[0]?.updatedAt).toBe("2026-07-01T00:05:00.000Z");
  expect(deltas).toEqual([]);

  expect(recorder.updateSessionStatus("session-1", "finished")).toBe(true);
  expect(listSessions(sqlite)[0]?.status).toBe("finished");
  expect(deltas).toHaveLength(1);
});

test("an active status reopens a completed session even when the status is unchanged", () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  insertSession(
    sqlite,
    runningSession({
      disposition: "done",
      dispositionAt: "2026-07-01T00:05:00.000Z",
    }),
  );
  const deltas: unknown[] = [];
  const recorder = createSessionEventRecorder({
    db: sqlite as unknown as EventRecorderDatabase,
    client: createLoopbackDbClient(sqlite),
    rawEventDir: "",
    getSession: (sessionId) => listSessions(sqlite).find((session) => session.id === sessionId),
    emitDelta: (delta) => deltas.push(delta),
    createAttentionFromEventAsync: async () => undefined,
    now: () => "2026-07-01T00:10:00.000Z",
  });

  expect(recorder.updateSessionStatus("session-1", "running")).toBe(true);
  expect(listSessions(sqlite)[0]).toMatchObject({
    status: "running",
    disposition: "open",
    dispositionAt: undefined,
    updatedAt: "2026-07-01T00:10:00.000Z",
  });
  expect(deltas).toHaveLength(1);
});
