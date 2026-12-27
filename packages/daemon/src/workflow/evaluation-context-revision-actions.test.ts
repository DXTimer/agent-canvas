import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FilesystemContextRecord } from "@agent-canvas/shared";
import { readWorkspaceProbe } from "./agent-runtime";
import { createWorkflowEvaluationContextRevisionActions } from "./evaluation-context-revision-actions";

const execFileAsync = promisify(execFile);

function context(overrides: Partial<FilesystemContextRecord> = {}): FilesystemContextRecord {
  return {
    id: "context-1",
    hostId: "host-local",
    path: "/work/context-1",
    type: "repo_main",
    label: "Context 1",
    repo: { remote: "https://example.test/repository.git" },
    createdAt: "2026-09-09T00:00:00.000Z",
    lastUsedAt: "2026-09-09T00:00:00.000Z",
    ...overrides,
  };
}

test("context revision reads reselect and re-probe the exact local context on every call", async () => {
  let contexts = [context()];
  const revisions = ["a".repeat(40), "b".repeat(40)];
  const probedPaths: string[] = [];
  const approvedPaths: string[] = [];
  const actions = createWorkflowEvaluationContextRevisionActions({
    localHostId: "host-local",
    listContexts: () => contexts,
    assertLocalPathApproved: (path) => approvedPaths.push(path),
    readWorkspaceProbe: async (path) => {
      probedPaths.push(path);
      return { checkout: { kind: "git", headSha: revisions.shift()! }, dirtyPaths: [] };
    },
  });

  await expect(actions.read({ hostId: "host-local", contextId: "context-1" })).resolves.toEqual({
    hostId: "host-local",
    contextId: "context-1",
    eligible: true,
    contextRevisionId: "a".repeat(40),
  });
  await expect(
    actions.read({ hostId: "host-local", contextId: "context-1" }),
  ).resolves.toMatchObject({ eligible: true, contextRevisionId: "b".repeat(40) });
  contexts = [];
  await expect(actions.read({ hostId: "host-local", contextId: "context-1" })).resolves.toEqual({
    hostId: "host-local",
    contextId: "context-1",
    eligible: false,
    reason: "context_unavailable",
  });
  contexts = [context({ hostId: "host-other" })];
  await expect(
    actions.read({ hostId: "host-local", contextId: "context-1" }),
  ).resolves.toMatchObject({ eligible: false, reason: "context_unavailable" });
  expect(probedPaths).toEqual(["/work/context-1", "/work/context-1"]);
  expect(approvedPaths).toEqual(probedPaths);
});

test("context revision reads fail closed without leaking a revision", async () => {
  const cases = [
    {
      name: "wrong host",
      hostId: "host-remote",
      probe: { checkout: { kind: "git" as const, headSha: "a".repeat(40) }, dirtyPaths: [] },
      reason: "host_unavailable",
    },
    {
      name: "non repository",
      hostId: "host-local",
      probe: { checkout: { kind: "directory" as const }, dirtyPaths: [] },
      reason: "context_not_repository",
    },
    {
      name: "dirty repository",
      hostId: "host-local",
      probe: {
        checkout: { kind: "git" as const, headSha: "a".repeat(40) },
        dirtyPaths: [" M file.ts"],
      },
      reason: "context_dirty",
    },
    {
      name: "invalid revision",
      hostId: "host-local",
      probe: { checkout: { kind: "git" as const, headSha: "client-branch-name" }, dirtyPaths: [] },
      reason: "revision_unavailable",
    },
  ] as const;

  for (const item of cases) {
    const actions = createWorkflowEvaluationContextRevisionActions({
      localHostId: "host-local",
      listContexts: () => [context()],
      assertLocalPathApproved: () => undefined,
      readWorkspaceProbe: async () => item.probe,
    });
    const result = await actions.read({ hostId: item.hostId, contextId: "context-1" });
    expect(result, item.name).toEqual({
      hostId: item.hostId,
      contextId: "context-1",
      eligible: false,
      reason: item.reason,
    });
    expect("contextRevisionId" in result, item.name).toBe(false);
  }

  const denied = createWorkflowEvaluationContextRevisionActions({
    localHostId: "host-local",
    listContexts: () => [context()],
    assertLocalPathApproved: () => {
      throw new Error("path unavailable");
    },
    readWorkspaceProbe: async () => {
      throw new Error("must not probe");
    },
  });
  await expect(denied.read({ hostId: "host-local", contextId: "context-1" })).resolves.toEqual({
    hostId: "host-local",
    contextId: "context-1",
    eligible: false,
    reason: "context_unavailable",
  });
});

test("the real workspace probe resolves a clean managed Git context revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-canvas-context-revision-"));
  try {
    await execFileAsync("git", ["-C", root, "init", "--quiet"]);
    await writeFile(join(root, "fixture.txt"), "trusted revision\n", "utf8");
    await execFileAsync("git", ["-C", root, "add", "fixture.txt"]);
    await execFileAsync("git", [
      "-C",
      root,
      "-c",
      "user.name=Agent Canvas Test",
      "-c",
      "user.email=agent-canvas@example.test",
      "commit",
      "--quiet",
      "-m",
      "fixture",
    ]);
    const { stdout } = await execFileAsync("git", ["-C", root, "rev-parse", "HEAD"]);
    const expectedRevision = stdout.trim();
    const actions = createWorkflowEvaluationContextRevisionActions({
      localHostId: "host-local",
      listContexts: () => [
        context({
          path: root,
          type: "controlled_workspace",
          managedBy: "agent-canvas",
          repo: undefined,
        }),
      ],
      assertLocalPathApproved: () => undefined,
      readWorkspaceProbe,
    });

    await expect(actions.read({ hostId: "host-local", contextId: "context-1" })).resolves.toEqual({
      hostId: "host-local",
      contextId: "context-1",
      eligible: true,
      contextRevisionId: expectedRevision,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
