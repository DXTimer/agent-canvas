import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import {
  migrateConversation,
  migrateConversationSubmissionIndexes,
} from "../db/conversation-migration";
import {
  conversationActiveTurn,
  conversationHistory,
  pendingConversationQuestions,
  projectConversationEvent,
  saveConversationSubmission,
  listConversationSubmissions,
  getConversationSubmission,
  getConversationSubmissionByTurn,
  listPendingConversationSubmissions,
  findUnboundConversationSubmission,
} from "./conversation-store";

function database() {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE runtime_events(session_id TEXT, seq INTEGER, event_json TEXT)");
  migrateConversation(db);
  migrateConversationSubmissionIndexes(db);
  db.exec(
    "CREATE TABLE conversation_hidden_turns(session_id TEXT, thread_id TEXT, turn_id TEXT, hidden_at TEXT, PRIMARY KEY(session_id,thread_id,turn_id))",
  );
  return db;
}
const base = {
  sessionId: "s",
  providerInstanceId: "codex",
  providerKind: "codex-cli" as const,
  timestamp: "2026-09-20T00:00:00Z",
  threadId: "root",
  turnId: "t",
};

test("pending questions seek the item-key prefix without scanning session history", () => {
  const db = new Database(":memory:");
  try {
    initializeDaemonDatabase(db);
    const question = {
      ...base,
      type: "user_input_request" as const,
      requestId: "MixedCase:[1]*?",
      prompt: "Choose",
    };
    projectConversationEvent(db, question, 1);
    projectConversationEvent(db, { ...question, sessionId: "other" }, 2);
    let query = "";
    const observed = {
      exec: (sql: string) => db.exec(sql),
      prepare(sql: string) {
        query = sql;
        return db.prepare(sql);
      },
    };
    expect(pendingConversationQuestions(observed, "s")).toEqual([question]);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all("s") as { detail: string }[];
    const questionLookup = plan.find(({ detail }) => detail.startsWith("SEARCH q "));
    // Checking the executed query's access path avoids a machine-dependent
    // timing assertion while ruling out a scan of every event in the session.
    expect(questionLookup?.detail).toContain("session_id=? AND item_key>? AND item_key<?");
    projectConversationEvent(
      db,
      { ...base, type: "user_input_resolved", requestId: question.requestId },
      3,
    );
    expect(pendingConversationQuestions(db, "s")).toEqual([]);
    expect(pendingConversationQuestions(db, "other")).toHaveLength(1);
  } finally {
    db.close();
  }
});

test("canonical initial prompts retain native identity without replacing later same-turn answers", () => {
  const db = database();
  try {
    const prompt = {
      ...base,
      type: "message_chunk",
      role: "user",
      itemId: "user:t",
      streamId: "user:t:message",
      contentMode: "snapshot",
      text: "prompt",
    } as const;
    projectConversationEvent(db, prompt, 1);
    projectConversationEvent(
      db,
      { ...prompt, nativeItemId: "initial-native", submissionId: "initial-submission" },
      2,
    );
    projectConversationEvent(
      db,
      { ...prompt, itemId: "answer-native", streamId: "answer-native:message", text: "answer" },
      3,
    );
    projectConversationEvent(db, prompt, 4);
    expect(conversationHistory(db, "s").events).toMatchObject([
      {
        firstSequence: 1,
        sequence: 4,
        event: {
          itemId: "user:t",
          nativeItemId: "initial-native",
          submissionId: "initial-submission",
          text: "prompt",
        },
      },
      { firstSequence: 3, sequence: 3, event: { itemId: "answer-native", text: "answer" } },
    ]);
  } finally {
    db.close();
  }
});

test("hook progress folds by exact hook identity across turn assignment and cannot finish the root", () => {
  const db = database();
  try {
    projectConversationEvent(db, { ...base, type: "turn_started" }, 1);
    const hook = {
      ...base,
      type: "hook_activity" as const,
      hookId: "native-hook",
      eventName: "Stop",
      status: "running" as const,
    };
    projectConversationEvent(db, { ...hook, turnId: undefined }, 2);
    projectConversationEvent(db, hook, 3);
    projectConversationEvent(db, { ...hook, status: "failed", exitCode: 1 }, 4);
    projectConversationEvent(db, { ...hook, threadId: "child", parentThreadId: "root" }, 5);
    const hooks = conversationHistory(db, "s").events.filter(
      ({ event }) => event.type === "hook_activity",
    );
    expect(hooks).toHaveLength(2);
    expect(hooks.find(({ event }) => event.threadId === "root")).toMatchObject({
      firstSequence: 2,
      sequence: 4,
      event: { status: "failed", exitCode: 1 },
    });
    expect(conversationActiveTurn(db, "s")).toBe("t");
  } finally {
    db.close();
  }
});

test("equal deltas survive; identity snapshots replace; duplicate receipts do not append", () => {
  const db = database();
  try {
    const chunk = {
      ...base,
      type: "message_chunk",
      role: "assistant",
      itemId: "m",
      contentMode: "delta",
      text: "same",
    } as const;
    projectConversationEvent(db, { ...chunk, eventId: "a" }, 1);
    projectConversationEvent(db, { ...chunk, eventId: "b" }, 2);
    projectConversationEvent(db, { ...chunk, eventId: "b" }, 3);
    let history = conversationHistory(db, "s");
    expect(history.lastSequence).toBe(3);
    expect(history.events).toHaveLength(1);
    expect(
      (history.events[0]!.event as Extract<RuntimeEvent, { type: "message_chunk" }>).text,
    ).toBe("samesame");
    projectConversationEvent(db, { ...chunk, contentMode: "snapshot", text: "final" }, 4);
    history = conversationHistory(db, "s");
    expect(
      (history.events[0]!.event as Extract<RuntimeEvent, { type: "message_chunk" }>).text,
    ).toBe("final");
    expect(history.events[0]!.firstSequence).toBe(1);
    expect(history.events[0]!.sequence).toBe(4);
    projectConversationEvent(db, { ...chunk, contentMode: "snapshot", text: "" }, 5);
    expect(
      (
        conversationHistory(db, "s").events[0]!.event as Extract<
          RuntimeEvent,
          { type: "message_chunk" }
        >
      ).text,
    ).toBe("");
  } finally {
    db.close();
  }
});

test("history outlives the live window and pages by first appearance with current snapshots", () => {
  const db = database();
  try {
    for (let i = 1; i <= 2200; i++)
      projectConversationEvent(
        db,
        {
          ...base,
          type: "message_chunk",
          role: "assistant",
          itemId: `m${i}`,
          text: String(i),
          contentMode: "snapshot",
        },
        i,
      );
    projectConversationEvent(
      db,
      {
        ...base,
        type: "message_chunk",
        role: "assistant",
        itemId: "m1",
        text: "latest",
        contentMode: "snapshot",
      },
      2201,
    );
    const seen: RuntimeEvent[] = [];
    let before: number | undefined;
    do {
      const page = conversationHistory(db, "s", before, 199);
      expect(page.lastSequence).toBe(2201);
      seen.push(...page.events.map((e) => e.event));
      before = page.beforeSequence;
    } while (before !== undefined);
    expect(seen).toHaveLength(2200);
    expect(new Set(seen.map((e) => e.itemId)).size).toBe(2200);
    expect(seen.find((e) => e.itemId === "m1")).toMatchObject({ text: "latest" });
  } finally {
    db.close();
  }
});

test("child and stale turn completions cannot clear the active root or another turn's question", () => {
  const db = database();
  try {
    projectConversationEvent(db, { ...base, type: "turn_started" }, 1);
    projectConversationEvent(
      db,
      { ...base, type: "user_input_request", requestId: "q", prompt: "Question" },
      2,
    );
    projectConversationEvent(
      db,
      {
        ...base,
        parentThreadId: "root",
        threadId: "child",
        type: "turn_finished",
        stopReason: "completed",
      },
      3,
    );
    projectConversationEvent(
      db,
      { ...base, turnId: "older", type: "turn_finished", stopReason: "completed" },
      4,
    );
    for (const [offset, turnId] of [undefined, ""].entries()) {
      projectConversationEvent(
        db,
        { ...base, turnId, type: "turn_started" } as RuntimeEvent,
        5 + offset * 2,
      );
      projectConversationEvent(
        db,
        { ...base, turnId, type: "turn_finished", stopReason: "completed" },
        6 + offset * 2,
      );
      expect(conversationActiveTurn(db, "s")).toBe("t");
      expect(pendingConversationQuestions(db, "s")).toHaveLength(1);
    }
    expect(conversationActiveTurn(db, "s")).toBe("t");
    expect(pendingConversationQuestions(db, "s")).toHaveLength(1);
    projectConversationEvent(db, { ...base, type: "turn_finished", stopReason: "completed" }, 9);
    expect(conversationActiveTurn(db, "s")).toBeUndefined();
    expect(pendingConversationQuestions(db, "s")).toHaveLength(1);
  } finally {
    db.close();
  }
});

test("rewound turns disappear from active pagination while their audit items remain durable", async () => {
  const db = database();
  try {
    const { createLoopbackDbClient } = await import("../db/worker/db-client");
    for (const [index, turnId] of ["kept", "removed"].entries())
      projectConversationEvent(
        db,
        {
          ...base,
          turnId,
          type: "message_chunk",
          role: "assistant",
          itemId: `item:${turnId}`,
          contentMode: "snapshot",
          text: turnId,
        },
        index + 1,
      );
    await createLoopbackDbClient(db).call("hide_rewound_conversation_turns", {
      sessionId: "s",
      threadId: "root",
      retainedTurnIds: ["kept"],
    });
    expect(conversationHistory(db, "s").events.map(({ event }) => event.turnId)).toEqual(["kept"]);
    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM conversation_items").get() as { count: number })
        .count,
    ).toBe(2);
    expect(conversationHistory(db, "s").lastSequence).toBe(2);
  } finally {
    db.close();
  }
});

test("message-mode questions survive completion and stopped sessions until explicitly resolved", () => {
  const db = database();
  try {
    projectConversationEvent(
      db,
      {
        ...base,
        eventId: "async",
        type: "user_input_request",
        requestId: "async",
        responseMode: "message",
        prompt: "Choose",
      },
      1,
    );
    projectConversationEvent(
      db,
      { ...base, eventId: "done", type: "turn_finished", stopReason: "completed" },
      2,
    );
    projectConversationEvent(
      db,
      { ...base, eventId: "stop", type: "session_status", status: "stopped" },
      3,
    );
    expect(pendingConversationQuestions(db, "s")).toHaveLength(1);
    projectConversationEvent(
      db,
      { ...base, eventId: "answer", type: "user_input_resolved", requestId: "async" },
      4,
    );
    expect(pendingConversationQuestions(db, "s")).toHaveLength(0);
  } finally {
    db.close();
  }
});

test("late recovered questions from rewound native descendants do not fence retained work", () => {
  const db = database();
  try {
    db.prepare("INSERT INTO conversation_hidden_turns VALUES (?, ?, ?, ?)").run(
      "s",
      "child",
      "*",
      "now",
    );
    projectConversationEvent(
      db,
      {
        ...base,
        threadId: "child",
        parentThreadId: "root",
        type: "user_input_request",
        responseMode: "message",
        requestId: "hidden-child",
        prompt: "old?",
      },
      1,
    );
    projectConversationEvent(
      db,
      {
        ...base,
        type: "user_input_request",
        responseMode: "message",
        requestId: "retained-root",
        prompt: "new?",
      },
      2,
    );
    expect(
      pendingConversationQuestions(db, "s").map((event) =>
        event.type === "user_input_request" ? event.requestId : "",
      ),
    ).toEqual(["retained-root"]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM conversation_items").get()).toEqual({ n: 2 });
  } finally {
    db.close();
  }
});

test("long conversations read bounded recent submissions while old pending, active and paged inputs remain recoverable", () => {
  const db = database();
  try {
    db.transaction(() => {
      for (let i = 0; i < 2500; i++) {
        const timestamp = new Date(1_700_000_000_000 + i).toISOString();
        saveConversationSubmission(db, {
          id: `submission-${i}`,
          sessionId: "s",
          input: { text: `original-${i}:` + "x".repeat(8000) },
          state: i === 1 ? "delivery_unknown" : i === 2 ? "queued" : "sent",
          ...(i === 1 || i === 2 ? {} : { providerTurnId: `turn-${i}` }),
          createdAt: timestamp,
          updatedAt: timestamp,
        });
      }
    })();
    projectConversationEvent(db, { ...base, type: "turn_started", turnId: "turn-0" }, 1);
    const visible = listConversationSubmissions(db, "s");
    expect(visible).toHaveLength(23);
    expect(visible.map((s) => s.id)).toContain("submission-0");
    expect(visible.map((s) => s.id)).toContain("submission-1");
    expect(visible.map((s) => s.id)).toContain("submission-2");
    expect(JSON.stringify(visible).length).toBeLessThan(200_000);
    expect(getConversationSubmission(db, "s", "submission-3")?.input.text).toStartWith(
      "original-3:",
    );
    expect(getConversationSubmissionByTurn(db, "s", "turn-3")?.id).toBe("submission-3");
    expect(getConversationSubmission(db, "other-session", "submission-3")).toBeUndefined();
    expect(listPendingConversationSubmissions(db, "s").map((s) => s.id)).toEqual([
      "submission-1",
      "submission-2",
    ]);
    expect(findUnboundConversationSubmission(db, "s", true)).toBeUndefined();
    for (let i = 3; i <= 5; i++)
      projectConversationEvent(
        db,
        {
          ...base,
          type: "message_chunk",
          role: "user",
          itemId: `message-${i}`,
          turnId: `turn-${i}`,
          text: "provider-expanded input",
          ...(i === 3 ? { submissionId: "submission-3" } : {}),
        },
        i,
      );
    projectConversationEvent(
      db,
      {
        ...base,
        type: "message_chunk",
        role: "user",
        itemId: "child",
        parentThreadId: "root",
        threadId: "child",
        turnId: "turn-6",
        text: "child message",
      },
      6,
    );
    const page = conversationHistory(db, "s", 6, 2);
    expect(page.submissions?.map((s) => s.id)).toEqual(["submission-4", "submission-5"]);
    expect(page.submissions?.[0]?.input.text).toStartWith("original-4:");
    expect(conversationHistory(db, "s", undefined, 1).submissions).toEqual([]);
    const plans = [
      "EXPLAIN QUERY PLAN SELECT record_json FROM conversation_submissions WHERE session_id = 's' AND submission_id = 'submission-3'",
      "EXPLAIN QUERY PLAN SELECT record_json FROM conversation_submissions WHERE session_id = 's' AND json_extract(record_json, '$.providerTurnId') = 'turn-3' LIMIT 1",
      "EXPLAIN QUERY PLAN SELECT record_json FROM conversation_submissions WHERE session_id = 's' AND json_extract(record_json, '$.state') IN ('queued','dispatching','delivery_unknown')",
    ].map((sql) => JSON.stringify(db.prepare(sql).all()));
    expect(plans[0]).toContain("sqlite_autoindex_conversation_submissions_1");
    expect(plans[1]).toContain("conversation_submissions_turn");
    expect(plans[2]).toContain("conversation_submissions_state");
  } finally {
    db.close();
  }
});
