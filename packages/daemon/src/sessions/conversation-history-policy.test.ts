import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { migrateLeanConversationHistory } from "../db/lean-conversation-history-migration";
import { createLoopbackDbClient } from "../db/worker/db-client";
import { conversationHistory, projectConversationEvent } from "./conversation-store";
import { canonicalAssistantOutput, canonicalReviewEvents } from "./canonical-read-views";
import { retainConversationEvent } from "./conversation-history-policy";
import { createPersistentRuntimeEventBuffer } from "./runtime-event-persistence";
import {
  RUNTIME_REPLAY_SESSION_BYTES,
  RUNTIME_REPLAY_TOTAL_BYTES,
} from "./runtime-event-persistence";
import { listSessionUsageEventsAfter } from "./store";

const base = {
  sessionId: "s",
  providerInstanceId: "p",
  providerKind: "codex-cli" as const,
  runtimeGenerationId: "g",
  threadId: "thread",
  turnId: "turn",
  timestamp: "2026-10-06T00:00:00Z",
};
const message = (text: string): Extract<RuntimeEvent, { type: "message_chunk" }> => ({
  ...base,
  eventId: crypto.randomUUID(),
  type: "message_chunk",
  role: "assistant",
  itemId: "reply",
  contentMode: "snapshot",
  text,
});
const finish = (text: string): Extract<RuntimeEvent, { type: "turn_finished" }> => ({
  ...base,
  eventId: crypto.randomUUID(),
  type: "turn_finished",
  stopReason: "end_turn",
  assistantTextSnapshot: text,
});

test("usage recovery pages retained facts without advancing over an unread fact", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    db.transaction(() => {
      for (let sequence = 1; sequence <= 600; sequence++)
        db.prepare("INSERT INTO conversation_items VALUES(?,?,?,?,?)").run(
          "s",
          `usage-${sequence}`,
          sequence,
          sequence,
          JSON.stringify({ ...base, type: "usage", usage: { id: `usage-${sequence}` } }),
        );
      db.prepare("INSERT INTO conversation_state(session_id,last_sequence) VALUES(?,?)").run(
        "s",
        605,
      );
    })();
    const first = listSessionUsageEventsAfter(db, "s", 0);
    expect(first.events).toHaveLength(512);
    expect(first.nextSequence).toBe(512);
    const second = listSessionUsageEventsAfter(db, "s", first.nextSequence);
    expect(second.events).toHaveLength(88);
    expect(second.nextSequence).toBe(605);
  } finally {
    db.close();
  }
});

test("retain inspection and actionable evidence while discarding routine progress history", () => {
  expect(retainConversationEvent({ ...base, type: "session_status", status: "running" })).toBe(
    false,
  );
  expect(retainConversationEvent({ ...base, type: "session_status", status: "failed" })).toBe(true);
  expect(retainConversationEvent({ ...base, type: "notice", text: "Connected" })).toBe(false);
  expect(
    retainConversationEvent({ ...base, type: "notice", text: "Warning", level: "warning" }),
  ).toBe(true);
  expect(
    retainConversationEvent({
      ...base,
      type: "notice",
      text: "Native request resolved",
      resolvedProviderRequestId: "request",
    }),
  ).toBe(true);
  expect(
    retainConversationEvent({ ...base, type: "error", message: "Failure", fatal: false }),
  ).toBe(true);
  expect(
    retainConversationEvent({ ...base, type: "message_chunk", role: "thought", text: "Reasoning" }),
  ).toBe(true);
  expect(
    retainConversationEvent({
      ...base,
      type: "tool_call",
      toolCallId: "tool",
      name: "Read",
      status: "completed",
      input: { path: "a" },
      output: "contents",
    }),
  ).toBe(true);
});

test("one stored final reply supports history pages, review and output readers, including a page containing only completion", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    const text = "Retained answer 🦋".repeat(100);
    projectConversationEvent(db, message(text), 1);
    projectConversationEvent(db, finish(text), 2);
    const rows = db
      .prepare("SELECT event_json FROM conversation_items ORDER BY first_sequence")
      .all() as { event_json: string }[];
    const stored = JSON.parse(rows[1]!.event_json);
    expect(stored.assistantTextSnapshot).toBeUndefined();
    expect(typeof stored.assistantTextItemKey).toBe("string");
    expect(conversationHistory(db, "s", undefined, 1).events[0]!.event).toMatchObject({
      assistantTextSnapshot: text,
    });
    expect(canonicalAssistantOutput(db, "s")).toBe(text);
    expect(canonicalReviewEvents(db, "s").events.at(-1)?.body).toBe(text);
  } finally {
    db.close();
  }
});

test("late correction preserves the original final reply with copy on write", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    projectConversationEvent(db, message("Original final answer"), 1);
    projectConversationEvent(db, finish("Original final answer"), 2);
    projectConversationEvent(db, message("Corrected native message"), 3);
    expect(canonicalAssistantOutput(db, "s")).toBe("Original final answer");
    const final = conversationHistory(db, "s").events.find(
      (item) => item.event.type === "turn_finished",
    )!.event;
    expect(final).toMatchObject({ assistantTextSnapshot: "Original final answer" });
  } finally {
    db.close();
  }
});

test("different and explicitly empty final snapshots retain their authoritative meaning", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    projectConversationEvent(db, message("Provisional answer"), 1);
    projectConversationEvent(db, finish("Authoritative answer"), 2);
    expect(canonicalAssistantOutput(db, "s")).toBe("Authoritative answer");
    projectConversationEvent(db, finish(""), 3);
    expect(canonicalAssistantOutput(db, "s")).toBe("");
  } finally {
    db.close();
  }
});

test("restart resets from complete retained snapshots and later deltas continue the same message", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    const client = createLoopbackDbClient(db);
    const before = createPersistentRuntimeEventBuffer(db, client, 2);
    for (const text of ["Hello", " ", "world"])
      await before.commit({ ...message(text), contentMode: "delta" });
    const restarted = createPersistentRuntimeEventBuffer(db, client, 2);
    const reset = await restarted.replay("s", 1);
    expect(reset.reset).toBe(true);
    expect(reset.events).toHaveLength(1);
    expect(reset.events[0]!.event).toMatchObject({ text: "Hello world", contentMode: "snapshot" });
    expect(reset.lastSequence).toBe(3);
    await restarted.commit({ ...message("!"), contentMode: "delta" });
    const incremental = await restarted.replay("s", 3);
    expect(incremental.reset).toBe(false);
    expect(incremental.events[0]!.event).toMatchObject({ text: "!", contentMode: "delta" });
    expect((await restarted.list("s"))[0]).toMatchObject({ text: "Hello world!" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM runtime_events").get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
});

test("migration preserves heads, receipts and meaningful facts; compaction is idempotent", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    projectConversationEvent(db, message("Retained final"), 1);
    // Model an old inline final and routine status written before the policy.
    db.prepare("INSERT INTO conversation_items VALUES (?, ?, ?, ?, ?)").run(
      "s",
      "old-final",
      2,
      2,
      JSON.stringify(finish("Retained final")),
    );
    db.prepare("INSERT INTO conversation_items VALUES (?, ?, ?, ?, ?)").run(
      "s",
      "old-status",
      3,
      3,
      JSON.stringify({ ...base, type: "session_status", status: "running" }),
    );
    db.prepare("UPDATE conversation_state SET last_sequence = 3 WHERE session_id = 's'").run();
    migrateLeanConversationHistory(db);
    migrateLeanConversationHistory(db);
    expect(conversationHistory(db, "s").events).toHaveLength(2);
    expect(conversationHistory(db, "s").lastSequence).toBe(3);
    expect(conversationHistory(db, "s").events.at(-1)!.event).toMatchObject({
      assistantTextSnapshot: "Retained final",
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM conversation_event_receipts").get()).toEqual({
      n: 1,
    });
  } finally {
    db.close();
  }
});

test("hidden turns do not return through legacy replay on a snapshot reset", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    const event = message("Hidden answer");
    projectConversationEvent(db, event, 1);
    db.prepare(
      "INSERT INTO runtime_events(session_id,seq,timestamp,event_json) VALUES(?,?,?,?)",
    ).run("s", 1, base.timestamp, JSON.stringify(event));
    db.prepare("INSERT INTO conversation_hidden_turns VALUES(?,?,?,?)").run(
      "s",
      "thread",
      "turn",
      base.timestamp,
    );
    const buffer = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db));
    expect((await buffer.replay("s")).events).toEqual([]);
  } finally {
    db.close();
  }
});

test("replay byte eviction forces a complete snapshot rather than an incomplete delta range", async () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    const buffer = createPersistentRuntimeEventBuffer(db, createLoopbackDbClient(db));
    projectConversationEvent(db, message("Complete retained answer"), 100);
    // Adopt bypasses admission here to exercise oversized cache entries without
    // persisting huge fixture bodies. Eviction must not delete semantic history.
    buffer.adopt(message("x".repeat(RUNTIME_REPLAY_SESSION_BYTES + 1)), 100);
    expect(buffer.size("s")).toBe(0);
    expect((await buffer.replay("s", 99)).reset).toBe(true);
    expect((await buffer.replay("s", 99)).events[0]?.event).toMatchObject({
      text: "Complete retained answer",
    });
    const text = "x".repeat(RUNTIME_REPLAY_SESSION_BYTES / 2);
    for (let n = 0; n < RUNTIME_REPLAY_TOTAL_BYTES / text.length + 2; n++)
      buffer.adopt({ ...message(text), sessionId: `s-${n}` }, 1);
    expect(buffer.size("s-0")).toBe(0);
    expect(buffer.size("s-17")).toBe(1);
  } finally {
    db.close();
  }
});
