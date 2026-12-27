import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { GitHubPullRequestRecord } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import {
  associatePullRequest,
  enqueuePullRequestCandidate,
  pendingPullRequestCandidates,
  sessionPullRequests,
  upsertPullRequest,
} from "./store";

function pullRequest(state: GitHubPullRequestRecord["state"] = "open"): GitHubPullRequestRecord {
  return {
    id: "github-pr:PR_node",
    githubHost: "github.com",
    repositoryId: "100",
    repositoryNodeId: "R_node",
    repositoryFullName: "DXTimer/agent-canvas",
    number: 42,
    nodeId: "PR_node",
    url: "https://github.com/DXTimer/agent-canvas/pull/42",
    title: "Track PRs",
    authorLogin: "octocat",
    state,
    isDraft: state === "draft",
    headRef: "feature",
    headSha: "abc",
    baseRef: "main",
    createdAt: "2026-08-10T00:00:00.000Z",
    updatedAt: "2026-08-10T00:00:00.000Z",
    mergedAt: state === "merged" ? "2026-08-10T00:03:00.000Z" : undefined,
    lastSyncedAt: state === "merged" ? "2026-08-10T00:03:00.000Z" : "2026-08-10T00:01:00.000Z",
  };
}

function database() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  return db;
}

describe("pull request store", () => {
  test("keeps multiple PR associations and lifecycle history", () => {
    const db = database();
    upsertPullRequest(db, pullRequest());
    associatePullRequest(db, {
      sessionId: "session-1",
      pullRequestId: "github-pr:PR_node",
      attribution: "confirmed",
      evidenceSource: "gh_pr_create",
      firstDetectedAt: "2026-08-10T00:01:00.000Z",
      confirmedAt: "2026-08-10T00:01:01.000Z",
    });
    upsertPullRequest(db, pullRequest("merged"));

    const result = sessionPullRequests(db, "session-1");
    expect(result.pullRequests).toHaveLength(1);
    expect(result.pullRequests[0].state).toBe("merged");
    expect(result.associations).toHaveLength(1);
    expect(result.history.map((entry) => entry.state)).toEqual(["open", "merged"]);
  });

  test("deduplicates durable candidates", () => {
    const db = database();
    const input = {
      sessionId: "session-1",
      githubHost: "github.com",
      repositoryFullName: "DXTimer/agent-canvas",
      pullRequestNumber: 42,
      pullRequestUrl: "https://github.com/DXTimer/agent-canvas/pull/42",
      attribution: "confirmed" as const,
      evidenceSource: "gh_pr_create" as const,
      toolCallId: "tool-1",
      observedAt: "2026-08-10T00:01:00.000Z",
    };
    enqueuePullRequestCandidate(db, input);
    enqueuePullRequestCandidate(db, input);
    expect(pendingPullRequestCandidates(db, input.observedAt)).toHaveLength(1);
  });
});
