import { expect, test } from "bun:test";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { normalizeRuntimeEventHistory } from "./relocation-history";

test("portable history preserves native root snapshots without replaying child text", () => {
  const base = {
    sessionId: "session",
    providerKind: "codex-cli" as const,
    providerInstanceId: "codex",
    timestamp: "2026-09-20T00:00:00.000Z",
    threadId: "root",
    turnId: "turn",
  };
  const events: RuntimeEvent[] = [
    { ...base, type: "turn_started" },
    { ...base, type: "message_chunk", role: "user", text: "Question" },
    { ...base, type: "message_chunk", role: "thought", text: "Thinking" },
    {
      ...base,
      type: "message_chunk",
      role: "assistant",
      itemId: "item",
      streamId: "text",
      text: "Ans",
    },
    {
      ...base,
      type: "message_chunk",
      role: "assistant",
      itemId: "item",
      streamId: "text",
      contentMode: "snapshot",
      text: "Answer",
    },
    {
      ...base,
      type: "message_chunk",
      role: "assistant",
      parentThreadId: "root",
      threadId: "child",
      text: "Child",
    },
    {
      ...base,
      type: "turn_finished",
      stopReason: "completed",
      assistantTextSnapshot: "Final answer",
    },
  ];
  expect(normalizeRuntimeEventHistory(events)).toEqual([
    { role: "user", text: "Question" },
    { role: "system", text: "Thinking" },
    { role: "assistant", text: "Final answer" },
  ]);
});
