import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { FilesystemContextRecord, SessionRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { buildSessionContextSnapshot } from "./context-snapshot";
import {
  getSession,
  insertSession,
  markSessionWorkspaceCopyRemoved,
  updateSessionContextSnapshotsForContext,
} from "./store";

test("session context snapshots seed the portable workspace-copy lineage", () => {
  const context = {
    id: "managed-context",
    hostId: "macbook",
    path: "/tmp/managed-context",
    type: "repo_worktree",
    label: "managed-context",
    managedBy: "agent-canvas",
    createdFromContextId: "base-context",
    createdAt: "2026-08-01T00:00:00.000Z",
    lastUsedAt: "2026-08-01T00:00:00.000Z",
  } satisfies FilesystemContextRecord;

  expect(buildSessionContextSnapshot(context).workspaceCopies).toEqual([
    {
      contextId: context.id,
      hostId: context.hostId,
      path: context.path,
      type: context.type,
      managedBy: "agent-canvas",
      createdFromContextId: "base-context",
      createdAt: context.createdAt,
    },
  ]);
});

test("context snapshot refresh preserves the append-only relocation lineage", () => {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  const session = {
    id: "session-1",
    hostId: "host-2",
    placement: { ownerHostId: "host-2", epoch: 2 },
    contextId: "target-context",
    runtimeAdapter: "claude-code",
    status: "stopped",
    title: "Relocated",
    prompt: "continue",
    contextSnapshot: {
      contextId: "target-context",
      label: "target",
      path: "/target",
      type: "controlled_workspace",
      workspaceCopies: [
        {
          contextId: "source-context",
          hostId: "host-1",
          path: "/source",
          type: "repo_worktree",
          managedBy: "agent-canvas",
        },
        {
          contextId: "target-context",
          hostId: "host-2",
          path: "/target",
          type: "controlled_workspace",
          managedBy: "agent-canvas",
        },
      ],
    },
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  } satisfies SessionRecord;
  insertSession(db, session);

  updateSessionContextSnapshotsForContext(db, "target-context", {
    contextId: "target-context",
    label: "refreshed",
    path: "/target",
    type: "controlled_workspace",
    workspaceCopies: [session.contextSnapshot.workspaceCopies![1]],
  });
  expect(getSession(db, session.id)?.contextSnapshot?.workspaceCopies).toHaveLength(2);

  markSessionWorkspaceCopyRemoved(db, session.id, "source-context", "2026-08-02T00:00:00.000Z");
  expect(
    getSession(db, session.id)?.contextSnapshot?.workspaceCopies?.find(
      (copy) => copy.contextId === "source-context",
    )?.removedAt,
  ).toBe("2026-08-02T00:00:00.000Z");
  db.close();
});
