import { describe, expect, test } from "bun:test";
import type { FilesystemContextRecord } from "./projects";
import {
  appendSessionWorkspaceCopy,
  planSessionWorkspaceLineageCleanup,
  RELOCATED_WORKSPACE_CONTEXT_TYPE,
} from "./projects";

describe("session workspace lineage cleanup planning", () => {
  test("relocated capsules use the cleanup-eligible controlled workspace type", () => {
    expect(RELOCATED_WORKSPACE_CONTEXT_TYPE).toBe("controlled_workspace");
  });
  test("appends each relocation target without losing earlier copies", () => {
    const source = {
      contextId: "source",
      hostId: "macbook",
      path: "/source",
      type: "repo_worktree" as const,
      managedBy: "agent-canvas" as const,
    };
    const target = {
      contextId: "target",
      hostId: "mini",
      path: "/target",
      type: "repo_worktree" as const,
      managedBy: "agent-canvas" as const,
    };
    expect(appendSessionWorkspaceCopy([source], target)).toEqual([source, target]);
    expect(
      appendSessionWorkspaceCopy([{ ...source, removedAt: "2026-08-02T00:00:00.000Z" }], {
        ...source,
        path: "/replacement-must-not-win",
      }),
    ).toEqual([{ ...source, removedAt: "2026-08-02T00:00:00.000Z" }]);
    expect(
      appendSessionWorkspaceCopy([{ ...source, ownerSessionId: undefined }], {
        ...source,
        ownerSessionId: "session-1",
      }),
    ).toEqual([{ ...source, ownerSessionId: "session-1" }]);
  });

  test("targets every managed relocation copy and protects unknown ownership", () => {
    const result = planSessionWorkspaceLineageCleanup({
      session: {
        contextId: "target",
        contextSnapshot: {
          workspaceCopies: [
            {
              contextId: "source",
              hostId: "macbook",
              path: "/managed/source",
              type: "repo_worktree",
              managedBy: "agent-canvas",
            },
            {
              contextId: "target",
              hostId: "mini",
              path: "/managed/target",
              type: "controlled_workspace",
              managedBy: "agent-canvas",
            },
            {
              contextId: "legacy",
              hostId: "old-host",
              path: "/unknown/legacy",
              type: "repo_worktree",
            },
          ],
        },
      },
    });

    expect(result.targets.map((target) => target.contextId)).toEqual(["source", "target"]);
    expect(result.protectedCopies).toEqual([
      { copy: expect.objectContaining({ contextId: "legacy" }), reason: "unmanaged" },
    ]);
  });

  test("uses an observed current context for legacy sessions without guessing ownership", () => {
    const current = {
      id: "current",
      hostId: "host-1",
      path: "/managed/current",
      type: "repo_worktree",
      label: "current",
      managedBy: "agent-canvas",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastUsedAt: "2026-01-01T00:00:00.000Z",
    } satisfies FilesystemContextRecord;
    const result = planSessionWorkspaceLineageCleanup({
      session: { contextId: current.id },
      contexts: [current],
    });
    expect(result.targets).toEqual([
      { contextId: current.id, contextHint: expect.objectContaining({ hostId: "host-1" }) },
    ]);
  });
});
