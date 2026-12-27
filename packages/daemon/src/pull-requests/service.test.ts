import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type {
  FilesystemContextRecord,
  GitHubPullRequestRecord,
  RuntimeEvent,
  SessionRecord,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import type { GitHubPullRequestClient } from "./github-client";
import { createPullRequestService } from "./service";

const session: SessionRecord = {
  id: "session-1",
  hostId: "host-1",
  contextId: "context-1",
  runtimeAdapter: "codex-cli",
  status: "running",
  title: "PR work",
  prompt: "ship it",
  createdAt: "2026-08-10T00:00:00.000Z",
  updatedAt: "2026-08-10T00:00:00.000Z",
};

const context: FilesystemContextRecord = {
  id: "context-1",
  hostId: "host-1",
  path: "/repo",
  type: "repo_worktree",
  label: "repo",
  repo: { remote: "git@github.com:owner/repo.git", branch: "feature" },
  createdAt: session.createdAt,
  lastUsedAt: session.createdAt,
};

function pr(number: number, state: GitHubPullRequestRecord["state"] = "open") {
  return {
    id: `github-pr:node-${number}`,
    githubHost: "github.com",
    repositoryId: "1",
    repositoryFullName: "owner/repo",
    number,
    url: `https://github.com/owner/repo/pull/${number}`,
    title: `PR ${number}`,
    state,
    isDraft: false,
    headRef: `feature-${number}`,
    headSha: `sha-${number}`,
    baseRef: "main",
    createdAt: "2026-08-10T00:01:00.000Z",
    updatedAt: "2026-08-10T00:01:00.000Z",
    lastSyncedAt: "2026-08-10T00:01:00.000Z",
    ...(state === "merged" ? { mergedAt: "2026-08-10T00:04:00.000Z" } : {}),
  } satisfies GitHubPullRequestRecord;
}

function creationEvent(number: number): RuntimeEvent {
  return {
    sessionId: session.id,
    providerInstanceId: "codex-app-server",
    providerKind: "codex-cli",
    timestamp: `2026-08-10T00:0${number}:00.000Z`,
    type: "tool_call",
    toolCallId: `tool-${number}`,
    name: "gh pr create --fill",
    status: "completed",
    input: "gh pr create --fill",
    output: `https://github.com/owner/repo/pull/${number}`,
  };
}

describe("pull request service", () => {
  test("tracks multiple PRs and refreshes lifecycle state", async () => {
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    const states = new Map([
      [1, pr(1)],
      [2, pr(2)],
    ]);
    const github: GitHubPullRequestClient = {
      getPullRequest: async ({ number }) => states.get(number)!,
      findPullRequestsByHead: async () => [],
    };
    let observedAt = "2026-08-10T00:03:00.000Z";
    const updates: GitHubPullRequestRecord[] = [];
    const service = createPullRequestService({
      db,
      github,
      sessionById: (id) => (id === session.id ? session : undefined),
      contextById: (id) => (id === context.id ? context : undefined),
      clock: () => observedAt,
      onUpdate: ({ pullRequest }) => updates.push(pullRequest),
    });

    service.observeRuntimeEvent(creationEvent(1));
    await service.reconcileNow();
    service.observeRuntimeEvent(creationEvent(2));
    await service.reconcileNow();
    expect(
      service
        .sessionPullRequests(session.id)
        .pullRequests.map((item) => item.number)
        .sort(),
    ).toEqual([1, 2]);

    states.set(1, pr(1, "merged"));
    observedAt = "2026-08-10T00:06:00.000Z";
    await service.reconcileNow();
    expect(
      service.sessionPullRequests(session.id).pullRequests.find((item) => item.number === 1)?.state,
    ).toBe("merged");
    expect(updates.some((item) => item.state === "merged")).toBe(true);
  });
});
