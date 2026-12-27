import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { hideRewoundConversationTurns } from "./conversation-operations";
import { conversationHistory, projectConversationEvent } from "./conversation-store";

test("successive fork rewinds hide canonical removed turns across earlier root threads", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    const base = {
      sessionId: "s",
      providerInstanceId: "claude-sdk",
      providerKind: "claude-code" as const,
      timestamp: new Date().toISOString(),
    };
    const events: RuntimeEvent[] = [
      { ...base, type: "turn_started", threadId: "original", turnId: "first" },
      { ...base, type: "turn_started", threadId: "original", turnId: "removed-in-first-rewind" },
      {
        ...base,
        type: "message_chunk",
        threadId: "child-of-first",
        parentThreadId: "original",
        parentTurnId: "first",
        turnId: "child",
        role: "assistant",
        text: "child",
      },
      { ...base, type: "turn_started", threadId: "fork", turnId: "new-turn" },
      { ...base, type: "turn_started", threadId: "unrelated-root", turnId: "legacy" },
    ];
    events.forEach((event, index) => projectConversationEvent(db, event, index + 1));
    hideRewoundConversationTurns(db, {
      sessionId: "s",
      threadId: "original",
      beforeTurnIds: ["first", "removed-in-first-rewind"],
      retainedTurnIds: ["first"],
    });
    hideRewoundConversationTurns(db, {
      sessionId: "s",
      threadId: "fork",
      beforeTurnIds: ["first", "new-turn"],
      retainedTurnIds: [],
    });
    expect(conversationHistory(db, "s").events.map((item) => item.event.turnId)).toEqual([
      "legacy",
    ]);
    projectConversationEvent(
      db,
      { ...base, type: "notice", level: "warning", threadId: "child-of-first", text: "late child" },
      6,
    );
    expect(conversationHistory(db, "s").events).toHaveLength(1);
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM conversation_items").get() as { n: number }).n,
    ).toBe(6);
  } finally {
    db.close();
  }
});

test("rewind hides native descendants while retaining unknown legacy ancestry and all audit records", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  try {
    const base = {
      sessionId: "s",
      providerInstanceId: "codex",
      providerKind: "codex-cli",
      timestamp: new Date().toISOString(),
    } as const;
    const events: RuntimeEvent[] = [
      { ...base, type: "turn_started", threadId: "root", turnId: "keep" },
      { ...base, type: "turn_started", threadId: "root", turnId: "remove" },
      {
        ...base,
        type: "message_chunk",
        threadId: "child",
        parentThreadId: "root",
        parentTurnId: "remove",
        turnId: "c",
        itemId: "c",
        role: "assistant",
        text: "child",
      },
      {
        ...base,
        type: "message_chunk",
        threadId: "grandchild",
        parentThreadId: "child",
        turnId: "g",
        itemId: "g",
        role: "assistant",
        text: "grandchild",
      },
      {
        ...base,
        type: "message_chunk",
        threadId: "legacy-child",
        parentThreadId: "root",
        turnId: "l",
        itemId: "l",
        role: "assistant",
        text: "unknown ancestry",
      },
    ];
    events.forEach((event, index) => projectConversationEvent(db, event, index + 1));
    hideRewoundConversationTurns(db, {
      sessionId: "s",
      threadId: "root",
      retainedTurnIds: ["keep"],
    });
    expect(conversationHistory(db, "s").events.map((item) => item.event.threadId)).toEqual([
      "root",
      "legacy-child",
    ]);
    projectConversationEvent(
      db,
      { ...base, type: "notice", level: "warning", threadId: "child", text: "late child output" },
      6,
    );
    expect(conversationHistory(db, "s").events).toHaveLength(2);
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM conversation_items").get() as { n: number }).n,
    ).toBe(6);
  } finally {
    db.close();
  }
});
