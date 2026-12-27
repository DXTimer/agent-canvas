import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { migrateConversation } from "../db/conversation-migration";
import { projectConversationEvent } from "./conversation-store";
import { conversationHasActiveChildWork } from "./conversation-child-work";

test("durable native children and paused background work outlive root completion", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE runtime_events(session_id TEXT, seq INTEGER, event_json TEXT)");
  migrateConversation(db);
  db.exec(
    "CREATE TABLE conversation_hidden_turns(session_id TEXT, thread_id TEXT, turn_id TEXT, hidden_at TEXT, PRIMARY KEY(session_id,thread_id,turn_id))",
  );
  const base = {
    sessionId: "s",
    providerInstanceId: "p",
    providerKind: "claude-code" as const,
    timestamp: "2026-09-20T00:00:00Z",
  };
  try {
    projectConversationEvent(
      db,
      { ...base, type: "turn_started", threadId: "root", turnId: "root-turn" },
      1,
    );
    expect(conversationHasActiveChildWork(db, "s")).toBe(false);
    projectConversationEvent(
      db,
      {
        ...base,
        type: "turn_started",
        threadId: "child",
        parentThreadId: "root",
        turnId: "child-turn",
      },
      2,
    );
    projectConversationEvent(
      db,
      {
        ...base,
        type: "turn_finished",
        threadId: "root",
        turnId: "root-turn",
        stopReason: "end_turn",
      },
      3,
    );
    expect(conversationHasActiveChildWork(db, "s")).toBe(true);
    projectConversationEvent(
      db,
      {
        ...base,
        type: "turn_finished",
        threadId: "child",
        parentThreadId: "root",
        turnId: "child-turn",
        stopReason: "end_turn",
      },
      4,
    );
    expect(conversationHasActiveChildWork(db, "s")).toBe(false);
    projectConversationEvent(
      db,
      {
        ...base,
        type: "child_work_status",
        threadId: "root:task:a",
        parentThreadId: "root",
        workId: "a",
        workKind: "background",
        status: "in_progress",
      },
      5,
    );
    projectConversationEvent(
      db,
      {
        ...base,
        type: "child_work_status",
        threadId: "root:task:a",
        parentThreadId: "root",
        workId: "a",
        workKind: "background",
        status: "paused",
      },
      6,
    );
    expect(conversationHasActiveChildWork(db, "s")).toBe(true);
    projectConversationEvent(
      db,
      {
        ...base,
        type: "child_work_status",
        threadId: "root:task:b",
        parentThreadId: "root",
        workId: "b",
        workKind: "background",
        status: "completed",
      },
      7,
    );
    expect(conversationHasActiveChildWork(db, "s")).toBe(true);
    projectConversationEvent(
      db,
      {
        ...base,
        type: "child_work_status",
        threadId: "root:task:a",
        parentThreadId: "root",
        workId: "a",
        workKind: "background",
        status: "inactive",
      },
      8,
    );
    expect(conversationHasActiveChildWork(db, "s")).toBe(false);
    projectConversationEvent(
      db,
      {
        ...base,
        type: "child_work_status",
        threadId: "hidden-child",
        parentThreadId: "root",
        workId: "hidden",
        workKind: "background",
        status: "paused",
      },
      9,
    );
    db.prepare("INSERT INTO conversation_hidden_turns VALUES (?, ?, ?, ?)").run(
      "s",
      "hidden-child",
      "*",
      base.timestamp,
    );
    expect(conversationHasActiveChildWork(db, "s")).toBe(false);
  } finally {
    db.close();
  }
});
