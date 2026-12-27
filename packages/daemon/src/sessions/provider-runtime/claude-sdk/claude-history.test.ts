import { test, expect } from "bun:test";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeHumanTurn, mapClaudeFork } from "./claude-history";
const message = (uuid: string, type: SessionMessage["type"], content: unknown): SessionMessage => ({
  uuid,
  type,
  session_id: "native",
  message: { content },
  parent_tool_use_id: null,
  parent_agent_id: null,
});
test("Claude fork canonicalizes by verified native order and exact bodies, preserving equal messages", () => {
  const original = [
    message("a", "user", "same"),
    message("b", "assistant", "same"),
    message("c", "user", "same"),
  ];
  const fork = original.map((value, index) => ({ ...value, uuid: `new-${index}` }));
  expect(mapClaudeFork(original, fork, { a: "canonical-a" })).toEqual({
    "new-0": "canonical-a",
    "new-1": "b",
    "new-2": "c",
  });
  expect(() => mapClaudeFork(original, fork.slice(1), {})).toThrow("uncertain");
  expect(() =>
    mapClaudeFork(
      original,
      [fork[0]!, { ...fork[1]!, message: { content: "different" } }, fork[2]!],
      {},
    ),
  ).toThrow("uncertain");
  expect(claudeHumanTurn(message("tool", "user", [{ type: "tool_result", content: "same" }]))).toBe(
    false,
  );
});
