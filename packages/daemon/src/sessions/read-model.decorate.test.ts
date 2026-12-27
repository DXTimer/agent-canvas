import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { SessionRecord } from "@agent-canvas/shared";
import { deriveSessionBucket } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createSessionReadModel } from "./read-model";
import {
  getSession as getSessionFromStore,
  insertSession,
  insertRuntimeEvent,
  listRuntimeEvents,
  pruneRuntimeEvents,
  updateSessionStatus,
  insertProviderInstance,
} from "./store";

// `transport` and `runtimeAttachment` never reach the sessions table: the read
// model derives them on every serialized session. An emit site that broadcasts
// the row its own write returned therefore ships a session with both fields
// missing, and the control client — which replaces its copy of a session
// wholesale on a `session_status` delta — loses them until the next refetch.
// Losing `runtimeAttachment` is what re-rendered a live session's terminal as a
// read-only replay pane, so the pane swallowed every keystroke.

const HOST_ID = "host-1";

function readModelWithSession(overrides: Partial<SessionRecord> = {}) {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const session: SessionRecord = {
    id: "session-1",
    hostId: HOST_ID,
    placement: { ownerHostId: HOST_ID, epoch: 0 },
    contextId: "context-1",
    runtimeAdapter: "claude-code",
    status: "running",
    title: "Pick a favorite color",
    prompt: "ask me a question",
    createdAt: "2026-09-10T10:00:00.000Z",
    updatedAt: "2026-09-10T10:00:00.000Z",
    ...overrides,
  } as SessionRecord;
  insertSession(db, session);

  const readModel = createSessionReadModel({
    db,
    localHostId: HOST_ID,
    liveTerminalSessions: new Map(),
    terminalBackendKind: "rmux",
    findClaudeHookSessionId: () => "",
    findClaudeResumeId: () => "resume-1",
    findCodexSessionId: () => "",
    pairedRemoteHosts: () => [],
    fetchSignedJson: (async () => {
      throw new Error("no fleet fan-out in this test");
    }) as never,
    markHostFetchFailed: () => undefined,
    getProviderBinding: () => undefined,
  });

  return { db, readModel };
}

test("a raw store row carries neither derived field", () => {
  const { db } = readModelWithSession();
  const raw = getSessionFromStore(db, "session-1", HOST_ID);
  expect(raw?.transport).toBeUndefined();
  expect(raw?.runtimeAttachment).toBeUndefined();
});

test("decorateSession stamps the same derived fields getSession does", () => {
  const { db, readModel } = readModelWithSession();
  const raw = getSessionFromStore(db, "session-1", HOST_ID);
  if (!raw) throw new Error("session missing from the store");

  const decorated = readModel.decorateSession(raw);
  expect(decorated.runtimeAttachment).toBeDefined();
  expect(decorated).toEqual(readModel.getSession("session-1") as SessionRecord);
});

test("read-model status restores a pruned wait and preserves the external attachment across lifecycle writes", () => {
  const externalClaudeBackground = {
    backgroundId: "background-1",
    configDir: "/tmp/claude-native-home",
  };
  const { db, readModel } = readModelWithSession({
    externalClaudeBackground,
    adapterSessionId: "native-session",
  });
  try {
    insertRuntimeEvent(db, {
      sessionId: "session-1",
      providerInstanceId: "claude-code",
      providerKind: "claude-code",
      timestamp: "2026-09-10T10:00:01.000Z",
      type: "runtime_observation",
      source: "claude-hooks",
      attention: { id: "required-question", kind: "input", state: "waiting" },
    });
    insertRuntimeEvent(db, {
      sessionId: "session-1",
      providerInstanceId: "claude-code",
      providerKind: "claude-code",
      timestamp: "2026-09-10T10:00:02.000Z",
      type: "notice",
      text: "Unrelated child activity",
    });
    pruneRuntimeEvents(db, "session-1", 1);
    updateSessionStatus(db, "session-1", "running", "2026-09-10T10:00:03.000Z", null);
    expect(
      listRuntimeEvents(db, "session-1").some((event) => event.type === "runtime_observation"),
    ).toBe(false);
    const restored = readModel.getSession("session-1")!;
    expect(restored.externalClaudeBackground).toEqual(externalClaudeBackground);
    expect(
      deriveSessionBucket(
        restored,
        [],
        undefined,
        Date.parse("2026-09-10T10:05:00.000Z"),
        [],
        listRuntimeEvents(db, restored.id),
      ),
    ).toBe("input");
    insertRuntimeEvent(db, {
      sessionId: "session-1",
      providerInstanceId: "claude-code",
      providerKind: "claude-code",
      threadId: "native-session",
      timestamp: "2026-09-10T10:05:01.000Z",
      type: "runtime_observation",
      source: "claude-agents",
      activity: "idle",
      attention: { id: "provider-wait", kind: "other", state: "resolved" },
    });
    expect(
      deriveSessionBucket(
        readModel.getSession("session-1")!,
        [],
        undefined,
        Date.parse("2026-09-10T10:05:02.000Z"),
      ),
    ).toBe("idle");
  } finally {
    db.close();
  }
});

test("disabled bound profiles retain their safe name without exposing configuration", () => {
  const { db, readModel } = readModelWithSession();
  try {
    insertProviderInstance(db, {
      id: "claude-code",
      hostId: HOST_ID,
      kind: "claude-code",
      transport: "claude-pty",
      label: "Personal",
      enabled: false,
      config: { env: { ANTHROPIC_API_KEY: "private" } },
      createdAt: "",
      updatedAt: "",
    });
    const session = readModel.getSession("session-1")!;
    expect(session.providerProfile).toEqual({
      id: "claude-code",
      label: "Personal",
      enabled: false,
    });
    expect(session.transport).toBe("claude-pty");
    expect(JSON.stringify(session)).not.toContain("private");
  } finally {
    db.close();
  }
});
