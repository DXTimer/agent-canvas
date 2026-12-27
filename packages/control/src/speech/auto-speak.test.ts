import { expect, test } from "bun:test";

import type { TimelineEntry } from "../data/session-timeline-model";
import { pendingAutoSpeak } from "./auto-speak";

const assistant = (text: string): TimelineEntry => ({ kind: "message", role: "assistant", text });
const user = (text: string): TimelineEntry => ({ kind: "message", role: "user", text });
const tool = (): TimelineEntry => ({
  kind: "tool_call",
  toolCallId: "call-1",
  name: "Bash",
  status: "completed",
});

test("the streaming last message is held back until the turn finishes", () => {
  const entries = [user("do it"), assistant("Working on")];

  // The prompt at index 0 is settled and stepped over; the reply still streaming
  // at the tail is not offered.
  expect(pendingAutoSpeak(entries, true, 0)).toEqual({ speak: [], nextIndex: 1 });
  expect(pendingAutoSpeak(entries, false, 0)).toEqual({
    speak: [{ index: 1, text: "Working on" }],
    nextIndex: 2,
  });
});

test("a message with something appended after it is settled mid-turn", () => {
  const entries = [assistant("Reading the file."), tool()];

  expect(pendingAutoSpeak(entries, true, 0)).toEqual({
    speak: [{ index: 0, text: "Reading the file." }],
    nextIndex: 1,
  });
});

test("user prompts, tool calls, and blank replies are stepped over silently", () => {
  const entries = [user("go"), tool(), assistant("   "), assistant("Done.")];

  expect(pendingAutoSpeak(entries, false, 0)).toEqual({
    speak: [{ index: 3, text: "Done." }],
    nextIndex: 4,
  });
});

test("the cursor keeps an already-spoken reply from being read twice", () => {
  const entries = [assistant("First."), assistant("Second.")];
  const first = pendingAutoSpeak(entries, false, 0);

  expect(first.speak.map((item) => item.index)).toEqual([0, 1]);
  expect(pendingAutoSpeak(entries, false, first.nextIndex)).toEqual({
    speak: [],
    nextIndex: 2,
  });
});

test("a cursor past the end of a replaced timeline does not read backwards", () => {
  expect(pendingAutoSpeak([assistant("Only one.")], false, 9)).toEqual({
    speak: [],
    nextIndex: 1,
  });
});
