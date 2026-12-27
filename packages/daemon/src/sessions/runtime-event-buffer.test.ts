import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { RuntimeEvent, SessionRecord, SseDelta } from "@agent-canvas/shared";
import { createMemoryJsonlCursorStore } from "../terminal/jsonl-cursor-store";
import { initializeDaemonDatabase } from "../db/schema";
import { createSessionDeletionActions, type SessionDeletionDatabase } from "./deletion-actions";
import { insertSession } from "./store";
import { handleSessionHttpRoute } from "./http-routes";
import { createRuntimeEventBuffer } from "./runtime-event-buffer";

const evt = (overrides: Partial<RuntimeEvent> = {}): RuntimeEvent =>
  ({
    sessionId: "session-1",
    providerInstanceId: "claude-code",
    providerKind: "claude-code",
    timestamp: "2026-07-05T00:00:00.000Z",
    type: "message_chunk",
    role: "assistant",
    text: "hi",
    ...overrides,
  }) as RuntimeEvent;

const textOf = (event: RuntimeEvent) => (event.type === "message_chunk" ? event.text : "");

test("runtime event buffer keeps per-session events in append order", () => {
  const buffer = createRuntimeEventBuffer();
  buffer.append(evt({ text: "a" }));
  buffer.append(evt({ text: "b" }));
  buffer.append(evt({ sessionId: "session-2", text: "c" }));

  expect(buffer.list("session-1").map(textOf)).toEqual(["a", "b"]);
  expect(buffer.list("session-2").map(textOf)).toEqual(["c"]);
  expect(buffer.list("missing")).toEqual([]);
});

test("runtime event buffer caps a session and evicts oldest first", () => {
  const cap = 5;
  const buffer = createRuntimeEventBuffer(cap);
  const total = cap + 4;
  for (let i = 0; i < total; i += 1) buffer.append(evt({ text: String(i) }));

  const events = buffer.list("session-1");
  expect(events).toHaveLength(cap);
  // Oldest (0..3) dropped; newest retained in order.
  expect(events.map(textOf)).toEqual(["4", "5", "6", "7", "8"]);
  expect(buffer.size("session-1")).toBe(cap);
});

test("runtime event buffer clears a session on demand", () => {
  const buffer = createRuntimeEventBuffer();
  buffer.append(evt({ text: "a" }));
  buffer.append(evt({ sessionId: "session-2", text: "b" }));

  buffer.clear("session-1");

  expect(buffer.list("session-1")).toEqual([]);
  expect(buffer.size("session-1")).toBe(0);
  // Unrelated sessions are untouched.
  expect(buffer.list("session-2").map(textOf)).toEqual(["b"]);
});

test("list returns a copy so callers cannot mutate the buffer", () => {
  const buffer = createRuntimeEventBuffer();
  buffer.append(evt({ text: "a" }));
  const snapshot = buffer.list("session-1");
  snapshot.push(evt({ text: "mutant" }));
  expect(buffer.list("session-1").map(textOf)).toEqual(["a"]);
});

test("the onEvent consumer buffers every event it sees, per session", () => {
  // Mirrors the index.ts providerService.onEvent wiring: one subscriber that
  // appends each canonical RuntimeEvent to the per-session buffer.
  const buffer = createRuntimeEventBuffer();
  const emitter = new EventEmitter();
  emitter.on("event", (event: RuntimeEvent) => buffer.append(event));

  const stream: RuntimeEvent[] = [
    evt({ type: "turn_started", turnId: "t1" } as Partial<RuntimeEvent>),
    evt({ text: "one" }),
    evt({ text: "two" }),
    evt({ sessionId: "session-2", text: "other" }),
    evt({ type: "turn_finished", stopReason: "end_turn" } as Partial<RuntimeEvent>),
  ];
  for (const event of stream) emitter.emit("event", event);

  expect(buffer.list("session-1")).toHaveLength(4);
  expect(buffer.list("session-1").map((e) => e.type)).toEqual([
    "turn_started",
    "message_chunk",
    "message_chunk",
    "turn_finished",
  ]);
  expect(buffer.list("session-2")).toHaveLength(1);
});

const sessionRecord = (): SessionRecord => ({
  id: "session-1",
  hostId: "host-1",
  contextId: "ctx-1",
  runtimeAdapter: "codex-cli",
  status: "running",
  title: "Work",
  prompt: "go",
  createdAt: "2026-07-05T00:00:00.000Z",
  updatedAt: "2026-07-05T00:00:00.000Z",
});

test("deleting a session clears its runtime event buffer", async () => {
  const sqlite = new Database(":memory:");
  initializeDaemonDatabase(sqlite);
  const record = sessionRecord();
  insertSession(sqlite, record);

  const buffer = createRuntimeEventBuffer();
  const deltas: SseDelta[] = [];
  buffer.append(evt({ text: "a" }));
  buffer.append(evt({ text: "b" }));
  buffer.append(evt({ sessionId: "session-2", text: "keep" }));

  const root = mkdtempSync(join(tmpdir(), "agent-canvas-rtevt-"));
  const rawEventDir = join(root, "raw-events");
  const runtimeDir = join(root, "runtime");
  mkdirSync(rawEventDir, { recursive: true });
  mkdirSync(join(runtimeDir, "codex-cli", record.id), { recursive: true });
  writeFileSync(join(rawEventDir, `${record.id}.jsonl`), "{}\n");

  const actions = createSessionDeletionActions({
    db: sqlite as unknown as SessionDeletionDatabase,
    rawEventDir,
    runtimeDir,
    hookOffsets: createMemoryJsonlCursorStore(),
    hookSeen: new Map(),
    transcriptSeen: new Map(),
    transcriptOffsets: createMemoryJsonlCursorStore(),
    getSession: (sessionId) => (sessionId === record.id ? record : undefined),
    remoteHostForSession: async () => null,
    fetchSignedJson: async <T>() => ({ ok: true }) as T,
    cleanupRuntimeAdapter: () => undefined,
    forgetSessionBinding: () => undefined,
    clearRuntimeEvents: async (sessionId) => buffer.clear(sessionId),
    closeTerminalClients: () => undefined,
    emitDelta: (delta) => deltas.push(delta),
    now: () => "2026-07-05T00:10:00.000Z",
  });

  await actions.deleteLocalSession(record.id);

  expect(buffer.list("session-1")).toEqual([]);
  // A sibling session's buffer survives the delete.
  expect(buffer.list("session-2").map(textOf)).toEqual(["keep"]);
  expect(deltas.at(-1)).toEqual({ kind: "session_deleted", sessionId: record.id });
});

test("GET /api/sessions/:id/runtime-events returns ordered events from the buffer", async () => {
  const buffer = createRuntimeEventBuffer();
  buffer.append(evt({ text: "first" }));
  buffer.append(evt({ text: "second" }));
  buffer.append(evt({ text: "third" }));

  let status = 0;
  let body = "";
  const response = {
    writeHead: (code: number) => {
      status = code;
    },
    end: (payload: string) => {
      body = payload;
    },
  } as unknown as ServerResponse;

  const handled = await handleSessionHttpRoute({
    request: { method: "GET" } as IncomingMessage,
    response,
    url: new URL("http://local/api/sessions/session-1/runtime-events"),
    actions: {
      listRuntimeEvents: async (sessionId: string) => {
        const events = buffer
          .list(sessionId)
          .map((event, index) => ({ sequence: index + 1, event }));
        return { events, lastSequence: events.length, reset: true };
      },
    } as unknown as Parameters<typeof handleSessionHttpRoute>[0]["actions"],
  });

  expect(handled).toBe(true);
  expect(status).toBe(200);
  const parsed = JSON.parse(body) as {
    events: { sequence: number; event: RuntimeEvent }[];
    lastSequence: number;
    reset: boolean;
  };
  expect(parsed.events.map((item) => textOf(item.event))).toEqual(["first", "second", "third"]);
  expect(parsed.lastSequence).toBe(3);
  expect(parsed.reset).toBe(true);
});

test("GET runtime-events validates and forwards afterSequence", async () => {
  let observedAfterSequence: number | undefined;
  const response = {
    writeHead: () => undefined,
    end: () => undefined,
  } as unknown as ServerResponse;
  const actions = {
    listRuntimeEvents: async (_sessionId: string, afterSequence?: number) => {
      observedAfterSequence = afterSequence;
      return { events: [], lastSequence: afterSequence ?? 0, reset: false };
    },
  } as unknown as Parameters<typeof handleSessionHttpRoute>[0]["actions"];

  await handleSessionHttpRoute({
    request: { method: "GET" } as IncomingMessage,
    response,
    url: new URL("http://local/api/sessions/session-1/runtime-events?afterSequence=42"),
    actions,
  });
  expect(observedAfterSequence).toBe(42);

  await expect(
    handleSessionHttpRoute({
      request: { method: "GET" } as IncomingMessage,
      response,
      url: new URL("http://local/api/sessions/session-1/runtime-events?afterSequence=4.2"),
      actions,
    }),
  ).rejects.toMatchObject({ status: 400 });
});

describe("session-count bound", () => {
  // The per-session cap bounded one session; nothing bounded how many sessions
  // held a buffer, and the only eviction was on delete. Memory therefore grew
  // with sessions-ever-viewed and never came back.

  const event = (sessionId: string, index: number): RuntimeEvent =>
    ({
      type: "message_chunk",
      sessionId,
      providerInstanceId: "p1",
      providerKind: "claude-code",
      timestamp: new Date(Date.UTC(2026, 7, 31, 0, 0, index)).toISOString(),
      role: "assistant",
      text: `chunk ${index}`,
    }) as RuntimeEvent;

  test("holds no more sessions than its bound, evicting the least recently used", () => {
    const evicted: string[] = [];
    const buffer = createRuntimeEventBuffer(10, {
      maxSessions: 3,
      onEvict: (id) => evicted.push(id),
    });

    for (const id of ["a", "b", "c"]) buffer.append(event(id, 1));
    // Touch "a" so "b" becomes the least recently used.
    buffer.list("a");
    buffer.append(event("d", 1));

    expect(buffer.sessions()).toBe(3);
    expect(evicted).toEqual(["b"]);
    expect(buffer.size("b")).toBe(0);
    expect(buffer.size("a")).toBe(1);
  });

  test("reading keeps a watched session alive", () => {
    const buffer = createRuntimeEventBuffer(10, { maxSessions: 2 });
    buffer.append(event("watched", 1));
    buffer.append(event("noisy", 1));

    // The watched session is read while another keeps appending. The read comes
    // last each round, which is what a client actually does: it is looking at
    // this session now, whatever else the fleet is doing.
    for (let index = 2; index < 10; index += 1) {
      buffer.append(event("noisy", index));
      buffer.list("watched");
    }
    buffer.append(event("third", 1));

    // "noisy" is evicted, not the one being read.
    expect(buffer.size("watched")).toBe(1);
    expect(buffer.size("noisy")).toBe(0);
  });

  test("a session's own cap still applies", () => {
    const buffer = createRuntimeEventBuffer(3, { maxSessions: 5 });
    for (let index = 0; index < 10; index += 1) buffer.append(event("a", index));
    expect(buffer.size("a")).toBe(3);
    expect(buffer.sessions()).toBe(1);
  });
});
