import { test, expect } from "bun:test";
import type { ConversationPage, RuntimeEvent } from "@agent-canvas/shared";
import { compactLiveConversationEvent, reconcileConversationHistory, conversationItemIdentity, refreshConversationHistory } from "./conversation-history";
import { deriveSessionTimeline } from "./session-timeline-model";
const event = (text: string, contentMode: "delta" | "snapshot" = "delta", itemId = "answer"): RuntimeEvent => ({ type: "message_chunk", sessionId: "session", providerInstanceId: "codex", providerKind: "codex-cli", timestamp: "2026-09-20", threadId: "thread", turnId: "turn", itemId, role: "assistant", text, contentMode });
const page = (events: ConversationPage["events"], lastSequence: number): ConversationPage => ({ protocolVersion: 1, events, hasMore: false, lastSequence });
test("refresh retains loaded older events and their pagination cursor without growing duplicate pages", () => {
  const old = { ...page([{ firstSequence: 1, sequence: 1, event: event("old", "snapshot", "old") }], 1), beforeSequence: 1, hasMore: true };
  const recent = page([{ firstSequence: 10, sequence: 10, event: event("recent", "snapshot", "recent") }], 10);
  const initial = { pages: [recent, old], watermark: 10 };
  const refreshed = refreshConversationHistory(initial, page([{ firstSequence: 11, sequence: 11, event: event("new", "snapshot", "new") }], 11));
  const repeated = refreshConversationHistory(refreshed, page([{ firstSequence: 12, sequence: 12, event: event("newer", "snapshot", "newer") }], 12));
  expect(repeated.pages).toHaveLength(1);
  expect(repeated.pages[0]?.beforeSequence).toBe(1);
  expect(repeated.pages[0]?.hasMore).toBe(true);
  expect(deriveSessionTimeline(reconcileConversationHistory(repeated, [])).entries.map((item) => item.kind === "message" ? item.text : "")).toEqual(["old", "recent", "new", "newer"]);
});
test("refresh replaces an updated item snapshot instead of replaying its earlier version", () => {
  const initial = { pages: [page([{ firstSequence: 1, sequence: 2, event: event("draft", "snapshot") }], 2)], watermark: 2 };
  const refreshed = refreshConversationHistory(initial, page([{ firstSequence: 1, sequence: 4, event: event("final", "snapshot") }], 4));
  expect(refreshed.pages[0]?.events).toHaveLength(1);
  expect(deriveSessionTimeline(reconcileConversationHistory(refreshed, [])).entries[0]).toMatchObject({ text: "final" });
});
test("history watermark excludes every live delta represented by its compact snapshot", () => {
  const history = { pages: [page([{ firstSequence: 1, sequence: 3, event: event("hahaha", "snapshot") }], 3)], watermark: 3 };
  const merged = reconcileConversationHistory(history, [1, 2, 3, 4].map((sequence) => ({ sequence, event: event("ha") })));
  expect(deriveSessionTimeline(merged).entries[0]).toMatchObject({ text: "hahahaha" });
});
test("older page watermark only fences its own updated item and preserves stable insertion order", () => {
  const history = { pages: [page([{ firstSequence: 10, sequence: 11, event: event("new", "snapshot", "newer") }], 11), page([{ firstSequence: 1, sequence: 13, event: event("older updated", "snapshot", "older") }], 13)], watermark: 11 };
  const merged = reconcileConversationHistory(history, [
    { sequence: 12, event: event(" delta", "delta", "newer") },
    { sequence: 13, event: event(" updated", "delta", "older") },
    { sequence: 14, event: event("!", "delta", "older") },
  ]);
  const entries = deriveSessionTimeline(merged).entries;
  expect(entries[0]).toMatchObject({ text: "older updated!" });
  expect(entries[1]).toMatchObject({ text: "new delta" });
});

test("live item compaction keeps repeated deltas and snapshot replacements with insertion identity", () => {
  let item = compactLiveConversationEvent(undefined, { sequence: 3, event: event("ha") });
  for (let sequence = 4; sequence < 1004; sequence++) item = compactLiveConversationEvent(item, { sequence, event: event("ha") });
  expect(item.firstSequence).toBe(3);
  expect(item.event).toMatchObject({ text: "ha".repeat(1001), contentMode: "delta" });
  item = compactLiveConversationEvent(item, { sequence: 1004, event: event("final", "snapshot") });
  item = compactLiveConversationEvent(item, { sequence: 1005, event: event("!") });
  expect(item.event).toMatchObject({ text: "final!", contentMode: "snapshot" });
  const merged = reconcileConversationHistory({pages: [], watermark: 0}, [{sequence:4, event:event("second", "snapshot", "other")},item]);
  expect(deriveSessionTimeline(merged).entries.map((entry) => entry.kind === "message" ? entry.text : "")).toEqual(["final!", "second"]);
});

test("a status-only tool update preserves accumulated delta mode for the baseline", () => {
  const tool: RuntimeEvent = { ...event(""), type:"tool_call", toolCallId:"tool", name:"shell", status:"in_progress", output:"new", outputMode:"delta" };
  const update: RuntimeEvent = { ...tool, status:"completed", output:undefined, outputMode:undefined };
  const accumulated = compactLiveConversationEvent({sequence:2,event:tool},{sequence:3,event:update});
  expect(accumulated.event).toMatchObject({output:"new",outputMode:"delta",status:"completed"});
});


test("hook snapshots compact across initial turn assignment without replaying stale progress", () => {
  const hook: RuntimeEvent = { ...event(""), type: "hook_activity", hookId: "native-hook", eventName: "Stop", status: "running", turnId: undefined };
  const identity = conversationItemIdentity(hook, 1);
  const completed: RuntimeEvent = { ...hook, turnId: "turn", status: "completed", exitCode: 0 };
  expect(conversationItemIdentity(completed, 1001)).toBe(identity);
  let item = compactLiveConversationEvent(undefined, { sequence: 1, event: hook });
  for (let sequence = 2; sequence <= 1000; sequence++) item = compactLiveConversationEvent(item, { sequence, event: hook });
  item = compactLiveConversationEvent(item, { sequence: 1001, event: completed });
  expect(item.firstSequence).toBe(1);
  if (item.firstSequence === undefined) throw new Error("Hook insertion identity is missing");
  const merged = reconcileConversationHistory({ pages: [page([{ ...item, firstSequence: item.firstSequence }], 1001)], watermark: 1001 }, [{ sequence: 500, event: hook }]);
  expect(deriveSessionTimeline(merged).entries).toHaveLength(1);
  expect(deriveSessionTimeline(merged).entries[0]).toMatchObject({ kind: "hook_activity", status: "completed" });
});
