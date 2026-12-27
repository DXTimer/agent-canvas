import { expect, test } from "bun:test";
import { isRmuxServerCommand, sessionIdFromRmuxSocketName } from "./rmux-session-discovery";

test("recognizes only Agent Canvas UUID rmux socket names", () => {
  expect(sessionIdFromRmuxSocketName("agent-canvas-8b703fef-f7d9-43d4-be23-6b59c6a9782f")).toBe(
    "8b703fef-f7d9-43d4-be23-6b59c6a9782f",
  );
  expect(sessionIdFromRmuxSocketName("agent-canvas-arbitrary-name")).toBeUndefined();
  expect(
    sessionIdFromRmuxSocketName("unrelated-8b703fef-f7d9-43d4-be23-6b59c6a9782f"),
  ).toBeUndefined();
});

test("accepts only rmux server executable names for targeted termination", () => {
  expect(isRmuxServerCommand("/opt/homebrew/bin/rmux-daemon")).toBe(true);
  expect(isRmuxServerCommand("/opt/homebrew/bin/rmux")).toBe(true);
  expect(isRmuxServerCommand("/usr/bin/zsh")).toBe(false);
});
