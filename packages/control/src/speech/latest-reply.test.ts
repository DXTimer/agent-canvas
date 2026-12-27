import { expect, test } from "bun:test";

import type { TimelineEntry } from "../data/session-timeline-model";
import { latestSpokenReply } from "./latest-reply";
import { messageSpeechKey } from "./use-speech";

const message = (role: "user" | "assistant" | "thought", text: string): TimelineEntry =>
  ({ kind: "message", role, text }) as TimelineEntry;

const toolCall = (): TimelineEntry =>
  ({ kind: "tool_call", name: "Read", status: "completed" }) as unknown as TimelineEntry;

test("the newest assistant reply wins", () => {
  const entries = [
    message("assistant", "First."),
    message("user", "Go on."),
    message("assistant", "Second."),
  ];

  expect(latestSpokenReply("s1", entries)).toEqual({
    key: messageSpeechKey("s1", 2),
    text: "Second.",
  });
});

// The key has to be the one the rich view would use, or starting playback from
// the terminal and switching tabs would look like two different playbacks.
test("the key matches the entry's own index, not its position among replies", () => {
  const entries = [toolCall(), message("user", "Hi"), toolCall(), message("assistant", "Done.")];

  expect(latestSpokenReply("s1", entries)?.key).toBe(messageSpeechKey("s1", 3));
});

test("a trailing user message does not hide the reply above it", () => {
  const entries = [message("assistant", "The tests pass."), message("user", "thanks")];

  expect(latestSpokenReply("s1", entries)?.text).toBe("The tests pass.");
});

test("the agent's reasoning is not a reply", () => {
  const entries = [message("assistant", "The tests pass."), message("thought", "Considering…")];

  expect(latestSpokenReply("s1", entries)?.text).toBe("The tests pass.");
});

// A reply that reduces to nothing spoken is a silence, and stopping there would
// leave the control with nothing to play while a real answer sat just above it.
// A fenced block does NOT qualify: it is announced rather than read, so it still
// has something to say.
test("a reply with nothing speakable in it is skipped, not treated as the end", () => {
  const entries = [message("assistant", "The fix landed."), message("assistant", "---")];

  expect(latestSpokenReply("s1", entries)?.text).toBe("The fix landed.");
});

test("a reply that is only a code block is still worth playing", () => {
  const entries = [message("assistant", "```ts\nconst x = 1;\n```")];

  expect(latestSpokenReply("s1", entries)).not.toBeNull();
});

test("a timeline with no spoken reply at all yields nothing", () => {
  expect(latestSpokenReply("s1", [])).toBeNull();
  expect(latestSpokenReply("s1", [message("user", "hello"), toolCall()])).toBeNull();
  expect(latestSpokenReply("s1", [message("assistant", "---")])).toBeNull();
});
