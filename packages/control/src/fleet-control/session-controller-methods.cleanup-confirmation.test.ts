import { expect, test } from "bun:test";
import type { BulkCleanupTarget } from "./bulk-session-cleanup-plan";
import { deleteAndCleanupConfirmation } from "./session-controller-methods";

const target = (contextId: string, hostId: string): BulkCleanupTarget => ({
  contextId,
  contextHint: {
    contextId,
    hostId,
    path: `/tmp/${contextId}`,
    type: "repo_worktree",
    managedBy: "agent-canvas",
  },
  ownerSessionId: "session-1",
  referencingSessionIds: ["session-1"],
});

test("delete-and-cleanup confirmation names the fleet-wide destructive scope", () => {
  const message = deleteAndCleanupConfirmation(2, [
    target("macbook-copy", "macbook"),
    target("mini-copy", "mini"),
  ]);

  expect(message).toContain("2 eligible managed workspace copies across 2 hosts");
  expect(message).toContain("Dirty files, staged or untracked changes");
  expect(message).toContain("local-only commits in every removed managed host copy");
  expect(message).toContain("permanently discarded");
});
