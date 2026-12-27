import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { MIGRATIONS } from "../db/migrations";
import { canonicalRootTurnHistory, canonicalSessionEvents } from "./canonical-read-views";
import { projectConversationEvent } from "./conversation-store";

test("recent conversation migration preserves rows and removes the all-history sort", () => {
  const db = new Database(":memory:");
  try {
    initializeDaemonDatabase(db);
    db.exec("DROP INDEX conversation_items_recent; DROP INDEX conversation_items_root_turns");
    const event = {
      type: "turn_started",
      sessionId: "session",
      providerInstanceId: "claude",
      providerKind: "claude-code",
      timestamp: "2026-10-06T00:00:00Z",
      turnId: "turn",
      runtimeGenerationId: "generation",
    } as RuntimeEvent;
    projectConversationEvent(db, event, 1);
    const before = db.prepare("SELECT * FROM conversation_items").all();
    const upgrade = MIGRATIONS.find((m) => m.id === "0104-conversation-recent-reads")!;
    upgrade.up(db);
    upgrade.up(db);
    expect(db.prepare("SELECT * FROM conversation_items").all()).toEqual(before);
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT last_sequence, event_json FROM conversation_items WHERE session_id = ? ORDER BY last_sequence DESC LIMIT ?",
      )
      .all("session", 2000) as { detail: string }[];
    expect(plan.some((row) => row.detail.includes("conversation_items_recent"))).toBe(true);
    expect(plan.some((row) => row.detail.includes("TEMP B-TREE"))).toBe(false);
    expect(canonicalSessionEvents(db, "session")).toEqual([event]);
  } finally {
    db.close();
  }
});

test("root turn history seeks boundaries in the current generation outside the live replay tail", () => {
  const db = new Database(":memory:");
  try {
    initializeDaemonDatabase(db);
    const base = {
      sessionId: "session",
      providerInstanceId: "claude",
      providerKind: "claude-code",
      timestamp: "2026-10-06T00:00:00Z",
    } as const;
    let sequence = 0;
    for (let n = 0; n < 70; n++)
      projectConversationEvent(
        db,
        { ...base, type: "turn_started", turnId: `turn-${n}`, runtimeGenerationId: "generation" },
        ++sequence,
      );
    projectConversationEvent(
      db,
      {
        ...base,
        type: "turn_started",
        turnId: "child",
        runtimeGenerationId: "generation",
        parentThreadId: "parent",
      },
      ++sequence,
    );
    projectConversationEvent(
      db,
      { ...base, type: "turn_started", turnId: "other-generation", runtimeGenerationId: "other" },
      ++sequence,
    );
    projectConversationEvent(
      db,
      {
        ...base,
        sessionId: "elsewhere",
        type: "turn_started",
        turnId: "other-session",
        runtimeGenerationId: "generation",
      },
      ++sequence,
    );
    projectConversationEvent(db, { ...base, type: "turn_started", turnId: "legacy" }, ++sequence);
    for (let n = 0; n < 2100; n++)
      projectConversationEvent(
        db,
        {
          ...base,
          type: "message_chunk",
          role: "assistant",
          text: "large unrelated payload".repeat(50),
          itemId: `message-${n}`,
          runtimeGenerationId: "generation",
        },
        ++sequence,
      );
    expect(canonicalSessionEvents(db, "session").some((e) => e.type === "turn_started")).toBe(
      false,
    );
    let query = "";
    const prepare = db.prepare.bind(db);
    const history = canonicalRootTurnHistory(
      {
        prepare(sql) {
          query = sql;
          return prepare(sql);
        },
      },
      "session",
      "generation",
    );
    expect(history.map((turn) => turn.turnId)).toEqual(
      Array.from({ length: 64 }, (_, n) => `turn-${n + 6}`),
    );
    expect(history.every((turn) => turn.runtimeGenerationId === "generation")).toBe(true);
    expect(canonicalRootTurnHistory(db, "session")).toEqual([
      { turnId: "legacy", timestamp: base.timestamp },
    ]);
    const plan = prepare(`EXPLAIN QUERY PLAN ${query}`).all("session", "generation", 64) as {
      detail: string;
    }[];
    expect(plan.some((row) => row.detail.includes("conversation_items_root_turns"))).toBe(true);
    expect(plan.some((row) => row.detail.includes("TEMP B-TREE"))).toBe(false);
  } finally {
    db.close();
  }
});
