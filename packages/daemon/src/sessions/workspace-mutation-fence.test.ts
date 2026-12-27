import { expect, test } from "bun:test";
import { createWorkspaceMutationFence } from "./workspace-mutation-fence";

test("workspace review serializes mutation and fences new provider input until release", async () => {
  const fence = createWorkspaceMutationFence();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen: string[] = [];
  const first = fence.run("/tmp/worktree", async () => {
    seen.push("first");
    await held;
  });
  const second = fence.run("/tmp/worktree/../worktree", async () => {
    seen.push("second");
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(() => fence.assertInputAllowed("/tmp/worktree")).toThrow("review operation");
  expect(() => fence.assertInputAllowed("/tmp/another")).not.toThrow();
  expect(seen).toEqual(["first"]);
  release();
  await Promise.all([first, second]);
  expect(seen).toEqual(["first", "second"]);
  expect(() => fence.assertInputAllowed("/tmp/worktree")).not.toThrow();
});
test("failed review operations release their admission fence", async () => {
  const fence = createWorkspaceMutationFence();
  await expect(
    fence.run("/tmp/worktree", async () => {
      throw new Error("restore rejected");
    }),
  ).rejects.toThrow("restore rejected");
  expect(() => fence.assertInputAllowed("/tmp/worktree")).not.toThrow();
});
