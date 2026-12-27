import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeEvent, RuntimeUserInputResponse } from "@agent-canvas/shared";
import { migrateConversationAnswers } from "../db/conversation-answers-migration";
import {
  conversationAnswer,
  enrichConversationAnswerResolution,
  saveConversationAnswer,
} from "./conversation-answers";
import {
  limitRuntimeEvent,
  runtimeEventBytes,
  RUNTIME_EVENT_MAX_BYTES,
} from "../system/payload-limits";

test("120k answer persists across database reopen while transport keeps exact resolution and explicit preview", () => {
  const directory = mkdtempSync(join(tmpdir(), "canvas-answer-receipt-"));
  const path = join(directory, "receipt.sqlite");
  const response: RuntimeUserInputResponse = {
    prompt: "Long answer",
    answeredAt: "2026-09-20T00:00:00Z",
    questions: [
      {
        id: "question",
        header: "Choice",
        question: "Explain",
        answers: ["x".repeat(119_980) + "END OF ANSWER"],
      },
    ],
  };
  let db = new Database(path);
  try {
    migrateConversationAnswers(db);
    saveConversationAnswer(db, {
      sessionId: "session",
      requestId: "request",
      response,
      identity: {
        threadId: "thread",
        turnId: "turn",
        parentThreadId: "parent",
        parentTurnId: "parent-turn",
      },
    });
    db.close();
    db = new Database(path);
    expect(conversationAnswer(db, "session", "request")).toEqual(response);
    expect(conversationAnswer(db, "other", "request")).toBeUndefined();
    expect(
      saveConversationAnswer(db, {
        sessionId: "session",
        requestId: "request",
        response: { ...response, answeredAt: "later" },
      }),
    ).toEqual(response);
    expect(() =>
      saveConversationAnswer(db, {
        sessionId: "session",
        requestId: "request",
        response: { ...response, prompt: "changed" },
      }),
    ).toThrow("already has a submitted answer");
    const bare: RuntimeEvent = {
      sessionId: "session",
      providerKind: "codex-cli",
      providerInstanceId: "codex",
      timestamp: response.answeredAt,
      type: "user_input_resolved",
      requestId: "request",
      threadId: "thread",
      turnId: "turn",
    };
    expect(
      enrichConversationAnswerResolution(db, {
        ...bare,
        threadId: "wrong-later-thread",
        turnId: undefined,
      }).response,
    ).toBeUndefined();
    const enriched = enrichConversationAnswerResolution(db, {
      ...bare,
      parentThreadId: "parent",
    });
    expect(enriched).toMatchObject({
      threadId: "thread",
      turnId: "turn",
      parentThreadId: "parent",
      parentTurnId: "parent-turn",
    });
    const bounded = limitRuntimeEvent(enriched);
    expect(bounded).toMatchObject({
      type: "user_input_resolved",
      requestId: "request",
      threadId: "thread",
      turnId: "turn",
      response: { truncated: true },
    });
    expect(runtimeEventBytes(bounded)).toBeLessThan(RUNTIME_EVENT_MAX_BYTES);
    expect(
      conversationAnswer(db, "session", "request")?.questions[0]?.answers[0]?.endsWith(
        "END OF ANSWER",
      ),
    ).toBe(true);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("answer receipts fence reused native request IDs by generation and child thread", () => {
  const db = new Database(":memory:");
  try {
    migrateConversationAnswers(db);
    const response: RuntimeUserInputResponse = {
      prompt: "Choice",
      answeredAt: "now",
      questions: [],
    };
    const first = { providerInstanceId: "provider", runtimeGenerationId: "one", threadId: "root" };
    const second = { ...first, runtimeGenerationId: "two" };
    const child = { ...second, threadId: "child", parentThreadId: "root" };
    for (const [identity, prompt] of [
      [first, "First"],
      [second, "Second"],
      [child, "Child"],
    ] as const)
      saveConversationAnswer(db, {
        sessionId: "s",
        requestId: "reused",
        identity,
        response: { ...response, prompt },
      });
    expect(conversationAnswer(db, "s", "reused", first)?.prompt).toBe("First");
    expect(conversationAnswer(db, "s", "reused", second)?.prompt).toBe("Second");
    expect(conversationAnswer(db, "s", "reused", child)?.prompt).toBe("Child");
    expect(conversationAnswer(db, "s", "reused", { runtimeGenerationId: "two" })).toBeUndefined();
    const event: RuntimeEvent = {
      type: "user_input_resolved",
      sessionId: "s",
      requestId: "reused",
      providerKind: "codex-cli",
      timestamp: "now",
      ...child,
    };
    expect(enrichConversationAnswerResolution(db, event).response?.prompt).toBe("Child");
    expect(
      enrichConversationAnswerResolution(db, { ...event, runtimeGenerationId: "old" }).response,
    ).toBeUndefined();
  } finally {
    db.close();
  }
});
