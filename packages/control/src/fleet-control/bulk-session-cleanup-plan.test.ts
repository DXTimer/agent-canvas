import { describe, expect, test } from "bun:test";
import type { FilesystemContextRecord, SessionRecord } from "@agent-canvas/shared";
import { buildBulkSessionCleanupPlan } from "./bulk-session-cleanup-plan";

const session = (id: string, contextId: string, status: SessionRecord["status"] = "stopped") =>
  ({ id, contextId, status }) as SessionRecord;
const context = (
  id: string,
  overrides: Partial<FilesystemContextRecord> = {},
): FilesystemContextRecord =>
  ({
    id,
    hostId: "host-1",
    path: `/tmp/${id}`,
    type: "repo_worktree",
    label: id,
    managedBy: "agent-canvas",
    createdAt: "2026-07-20T00:00:00.000Z",
    lastUsedAt: "2026-07-20T00:00:00.000Z",
    ...overrides,
  }) as FilesystemContextRecord;

describe("bulk session cleanup planning", () => {
  test("deduplicates cleanable managed workspaces", () => {
    const plan = buildBulkSessionCleanupPlan({
      selectedSessionIds: ["one", "two"],
      sessions: [session("one", "ctx"), session("two", "ctx")],
      contexts: [context("ctx")],
    });

    expect(plan.cleanupTargets).toEqual([
      {
        contextId: "ctx",
        contextHint: {
          contextId: "ctx",
          hostId: "host-1",
          path: "/tmp/ctx",
          type: "repo_worktree",
          managedBy: "agent-canvas",
          createdAt: "2026-07-20T00:00:00.000Z",
        },
        ownerSessionId: "one",
        referencingSessionIds: ["one", "two"],
      },
    ]);
    expect(plan.deleteAndCleanupTargets).toEqual(plan.cleanupTargets);
  });

  test("retains workspaces shared with unselected sessions", () => {
    const plan = buildBulkSessionCleanupPlan({
      selectedSessionIds: ["one"],
      sessions: [session("one", "ctx"), session("not-selected", "ctx")],
      contexts: [context("ctx")],
    });

    expect(plan.cleanupTargets).toHaveLength(0);
    expect(plan.deleteAndCleanupTargets).toHaveLength(0);
  });

  test("retains a historical lineage copy referenced by an unselected session", () => {
    const sharedCopy = {
      contextId: "shared-copy",
      hostId: "mini",
      path: "/tmp/shared-copy",
      type: "repo_worktree" as const,
      managedBy: "agent-canvas" as const,
    };
    const selected = {
      ...session("selected", "selected-current"),
      contextSnapshot: {
        contextId: "selected-current",
        label: "Selected",
        path: "/tmp/selected-current",
        type: "repo_worktree" as const,
        workspaceCopies: [sharedCopy],
      },
    } as SessionRecord;
    const unselected = {
      ...session("unselected", "unselected-current"),
      contextSnapshot: {
        contextId: "unselected-current",
        label: "Unselected",
        path: "/tmp/unselected-current",
        type: "repo_worktree" as const,
        workspaceCopies: [sharedCopy],
      },
    } as SessionRecord;

    const plan = buildBulkSessionCleanupPlan({
      selectedSessionIds: [selected.id],
      sessions: [selected, unselected],
      contexts: [],
    });

    expect(plan.cleanupTargets).toEqual([]);
    expect(plan.deleteAndCleanupTargets).toEqual([]);
  });

  test("fans cleanup across every managed copy in a relocated session lineage", () => {
    const relocated = {
      ...session("one", "return-copy"),
      contextSnapshot: {
        contextId: "return-copy",
        label: "Return copy",
        path: "/tmp/return-copy",
        type: "repo_worktree" as const,
        workspaceCopies: [
          {
            contextId: "user-source",
            hostId: "macbook",
            path: "/Users/me/project",
            type: "repo_main" as const,
            managedBy: "user" as const,
          },
          {
            contextId: "mini-copy",
            hostId: "mini",
            path: "/tmp/mini-copy",
            type: "repo_worktree" as const,
            managedBy: "agent-canvas" as const,
            ownerSessionId: "workspace-owner",
          },
          {
            contextId: "return-copy",
            hostId: "macbook",
            path: "/tmp/return-copy",
            type: "repo_worktree" as const,
            managedBy: "agent-canvas" as const,
          },
        ],
      },
    } as SessionRecord;
    const plan = buildBulkSessionCleanupPlan({
      selectedSessionIds: ["one"],
      sessions: [relocated],
      contexts: [],
    });

    expect(plan.cleanupTargets.map((target) => target.contextId)).toEqual([
      "mini-copy",
      "return-copy",
    ]);
    expect(plan.deleteAndCleanupTargets).toEqual(plan.cleanupTargets);
    expect(plan.cleanupTargets[0]?.ownerSessionId).toBe("workspace-owner");
  });

  test("does not queue a lineage copy that a durable cleanup already removed", () => {
    const target = context("target");
    const plan = buildBulkSessionCleanupPlan({
      selectedSessionIds: ["one"],
      sessions: [session("one", "target")],
      contexts: [target],
      workspaceCleanups: [
        {
          id: "cleanup-1",
          idempotencyKey: "cleanup-1",
          contextId: "target",
          hostId: target.hostId,
          repositoryKey: "repo",
          path: target.path,
          phase: "cleaned",
          message: "Workspace removed.",
          attempt: 1,
          createdAt: "2026-07-20T00:00:00.000Z",
          updatedAt: "2026-07-20T00:01:00.000Z",
        },
      ],
    });

    expect(plan.cleanupTargets).toEqual([]);
    expect(plan.deleteAndCleanupTargets).toEqual([]);
  });

  test("standalone cleanup excludes active, unmanaged, and physical repo contexts", () => {
    const plan = buildBulkSessionCleanupPlan({
      selectedSessionIds: ["running", "user-owned", "main-repo"],
      sessions: [
        session("running", "active", "running"),
        session("user-owned", "user"),
        session("main-repo", "main"),
      ],
      contexts: [
        context("active"),
        context("user", { managedBy: "user" }),
        context("main", { type: "repo_main" }),
      ],
    });

    expect(plan.selectedContextCount).toBe(3);
    expect(plan.cleanupTargets).toHaveLength(0);
    expect(plan.deleteAndCleanupTargets).toHaveLength(1);
    expect(plan.deleteAndCleanupTargets[0]?.contextId).toBe("active");
  });
});
