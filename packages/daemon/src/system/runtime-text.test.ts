import { expect, test } from "bun:test";
import { createRuntimeTextAccumulator } from "./runtime-text";

test("native streams stay distinct, snapshots replace only their item, and replay is idempotent", () => {
  const text = createRuntimeTextAccumulator();
  text.reset("turn");
  const base = {
    type: "message_chunk",
    role: "assistant",
    threadId: "root",
    turnId: "turn",
    itemId: "item",
  };
  text.add({ ...base, streamId: "one", text: "Hel", eventId: "delta" });
  text.add({ ...base, streamId: "one", text: "Hel", eventId: "delta" });
  text.add({ ...base, streamId: "two", text: " world" });
  text.add({ ...base, streamId: "one", contentMode: "snapshot", text: "Hello" });
  text.add({ ...base, turnId: "stale", text: "wrong turn" });
  text.add({ ...base, parentToolUseId: "child", text: "wrong child" });
  expect(text.text()).toBe("Hello world");
  text.add({ type: "turn_finished", turnId: "turn", assistantTextSnapshot: "" });
  text.add({ ...base, text: "late provisional" });
  expect(text.text()).toBe("");
  text.reset("next");
  text.add({ ...base, turnId: "next", text: "fresh" });
  expect(text.text()).toBe("fresh");
});

test("text folding scopes occurrence receipts to provider and runtime generation", () => {
  const text = createRuntimeTextAccumulator();
  const event = {
    type: "message_chunk",
    role: "assistant",
    itemId: "item",
    eventId: "native",
    text: "same",
    providerInstanceId: "one",
    runtimeGenerationId: "one",
  };
  text.add(event);
  text.add(event);
  text.add({ ...event, runtimeGenerationId: "two" });
  text.add({ ...event, providerInstanceId: "two" });
  expect(text.text()).toBe("samesamesame");
});
