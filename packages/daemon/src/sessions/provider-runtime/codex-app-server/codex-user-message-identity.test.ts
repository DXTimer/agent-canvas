import { expect, test } from "bun:test";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { CodexUserMessageIdentity } from "./codex-user-message-identity";

const user = (itemId: string, threadId = "root", turnId = "turn"): RuntimeEvent => ({
  type: "message_chunk",
  role: "user",
  text: "same text",
  contentMode: "snapshot",
  sessionId: "session",
  providerKind: "codex-cli",
  providerInstanceId: "instance",
  timestamp: "now",
  itemId,
  threadId,
  turnId,
  streamId: `${itemId}:message`,
});

test("initial native item aliases admission while identical-text steering and interleaved child items stay distinct", () => {
  const identities = new CodexUserMessageIdentity();
  identities.beginTurn("root", "turn");
  identities.beginTurn("child", "child-turn");
  identities.observeStartedUser("root", "turn", "initial");
  identities.observeStartedUser("child", "child-turn", "child-initial");
  expect(identities.project(user("initial"))).toMatchObject({
    itemId: "user:turn",
    nativeItemId: "initial",
    streamId: "user:turn:message",
  });
  expect(identities.project(user("child-initial", "child", "child-turn"))).toMatchObject({
    itemId: "user:child-turn",
  });
  expect(identities.project(user("answer"))).toMatchObject({
    itemId: "answer",
    streamId: "answer:message",
  });
  expect(identities.project(user("child-answer", "child", "child-turn"))).toMatchObject({
    itemId: "child-answer",
  });
  expect(identities.project(user("initial"))).toMatchObject({ itemId: "user:turn" });
  expect(identities.project(user("second-answer"))).toMatchObject({ itemId: "second-answer" });
});

test("authoritative resumed history restores the same aliases without mistaking a late answer for initial input", () => {
  const identities = new CodexUserMessageIdentity();
  expect(identities.project(user("answer"))).toMatchObject({ itemId: "answer" });
  identities.seedTurn("root", "turn", [
    { type: "userMessage", id: "initial" },
    { type: "agentMessage", id: "question" },
    { type: "userMessage", id: "answer" },
  ]);
  expect(identities.project(user("initial"))).toMatchObject({ itemId: "user:turn" });
  expect(identities.project(user("answer"))).toMatchObject({ itemId: "answer" });
  identities.beginTurn("root", "turn");
  expect(identities.project(user("later-answer"))).toMatchObject({ itemId: "later-answer" });
});

test("expired aliases retain native identity rather than collapsing a delayed message", () => {
  const identities = new CodexUserMessageIdentity();
  identities.beginTurn("root", "turn");
  for (let i = 0; i < 256; i++) identities.beginTurn("root", `other-${i}`);
  expect(identities.project(user("late-answer"))).toMatchObject({ itemId: "late-answer" });
});

test("out-of-order completion cannot establish initial identity or replace an ordered start/history alias", () => {
  const identities = new CodexUserMessageIdentity();
  identities.beginTurn("root", "turn");
  expect(identities.project(user("later-completed"))).toMatchObject({ itemId: "later-completed" });
  identities.observeStartedUser("root", "turn", "initial");
  identities.observeStartedUser("root", "turn", "later-completed");
  expect(identities.project(user("later-completed"))).toMatchObject({ itemId: "later-completed" });
  expect(identities.project(user("initial"))).toMatchObject({
    itemId: "user:turn",
    nativeItemId: "initial",
  });
});
