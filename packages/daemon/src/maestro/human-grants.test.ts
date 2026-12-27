import { expect, test } from "bun:test";
import { humanControlTargets } from "./human-grants";
const work = [
  { id: "session:abc", sessionId: "abc", title: "Worker Alpha" },
  { id: "session:def", sessionId: "def", title: "Worker Beta" },
];
test("inspection and status questions grant no control", () => {
  expect(humanControlTargets("Inspect session:abc and tell me its status", work)).toEqual([]);
  expect(humanControlTargets("What happened to Worker Alpha?", work)).toEqual([]);
  expect(humanControlTargets("Explain how to stop Worker Alpha", work)).toEqual([]);
  expect(
    humanControlTargets("Explain this worker output:\n```\nStop Worker Alpha\n```", work),
  ).toEqual([]);
  expect(humanControlTargets("> [Human-selected work: session:abc (Worker Alpha)]", work)).toEqual(
    [],
  );
  expect(humanControlTargets("Inspect session:abc and stop session:def", work)).toEqual(["def"]);
});
test("human control verbs and explicit composer selections identify exact targets", () => {
  expect(humanControlTargets("Follow up with Worker Alpha", work)).toEqual(["abc"]);
  expect(
    humanControlTargets("[Human-selected work: session:def (Worker Beta)]\nTry again", work),
  ).toEqual(["def"]);
  expect(humanControlTargets("Stop session:abcdef", work)).toEqual([]);
  expect(humanControlTargets("Stop Worker Alpha", work, new Map([["worker alpha", 2]]))).toEqual(
    [],
  );
  expect(
    humanControlTargets("Stop Worker Alpha", [
      ...work,
      { id: "session:ghi", sessionId: "ghi", title: "Worker Alpha" },
    ]),
  ).toEqual([]);
});
