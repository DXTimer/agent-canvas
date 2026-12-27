import { expect, test } from "bun:test";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { runtimeEventChunks } from "./runtime-event-chunks";
import { mergeConversationItem } from "./conversation-store";
import {
  limitRuntimeEvent,
  runtimeEventBytes,
  RUNTIME_EVENT_MAX_BYTES,
} from "../system/payload-limits";

const base = {
  sessionId: "s",
  providerInstanceId: "codex",
  providerKind: "codex-cli" as const,
  timestamp: "now",
  turnId: "turn",
  itemId: "item",
  nativeItemId: "native-item",
  eventId: "event",
};
test("large authoritative snapshot survives bounded frames with exact Unicode and empty prior replacement", () => {
  const text = 'Line\\" 😀漢字\n'.repeat(8000);
  const event = {
    ...base,
    type: "message_chunk",
    role: "assistant",
    contentMode: "snapshot",
    text,
  } as const;
  const chunks = [...runtimeEventChunks(event)].map(limitRuntimeEvent);
  expect(chunks.length).toBeGreaterThan(5);
  expect(chunks.every((chunk) => runtimeEventBytes(chunk) <= RUNTIME_EVENT_MAX_BYTES)).toBe(true);
  expect(new Set(chunks.map((chunk) => chunk.eventId)).size).toBe(chunks.length);
  expect(
    chunks.every((chunk) => chunk.itemId === "item" && chunk.nativeItemId === "native-item"),
  ).toBe(true);
  let item: RuntimeEvent = { ...event, text: "obsolete streaming text" };
  for (const chunk of chunks) item = mergeConversationItem(item, chunk);
  expect(item).toMatchObject({ text, contentMode: "snapshot" });
});
test("large tool output is complete before its terminal lifecycle transition", () => {
  const output = "result 😀\n".repeat(7000);
  const event = {
    ...base,
    type: "tool_call",
    toolCallId: "call",
    name: "shell",
    status: "completed",
    outputMode: "snapshot",
    output,
  } as const;
  const chunks = [...runtimeEventChunks(event)].map(limitRuntimeEvent);
  expect(
    chunks
      .slice(0, -1)
      .every((chunk) => chunk.type === "tool_call" && chunk.status === "in_progress"),
  ).toBe(true);
  expect(chunks.at(-1)).toMatchObject({ status: "completed" });
  let item: RuntimeEvent | undefined;
  for (const chunk of chunks) item = mergeConversationItem(item, chunk);
  expect(item?.type === "tool_call" && item.output === output).toBe(true);
  expect(item).toMatchObject({ status: "completed" });
});
