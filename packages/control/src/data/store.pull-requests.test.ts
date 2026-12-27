import { strict as assert } from "node:assert";
import test from "node:test";
import type { GitHubPullRequestRecord } from "@agent-canvas/shared";
import { FleetStore } from "./store";

const pullRequest = (state: GitHubPullRequestRecord["state"]): GitHubPullRequestRecord => ({
  id: "github-pr:node",
  githubHost: "github.com",
  repositoryId: "1",
  repositoryFullName: "owner/repo",
  number: 12,
  url: "https://github.com/owner/repo/pull/12",
  title: "Ship it",
  state,
  isDraft: false,
  headRef: "feature",
  headSha: "abc",
  baseRef: "main",
  createdAt: "2026-08-10T00:00:00.000Z",
  updatedAt: "2026-08-10T00:00:00.000Z",
  lastSyncedAt: "2026-08-10T00:01:00.000Z",
});

test("FleetStore upserts PR state and deduplicates session associations", () => {
  const store = new FleetStore();
  const association = {
    sessionId: "session-1",
    pullRequestId: "github-pr:node",
    attribution: "confirmed" as const,
    evidenceSource: "gh_pr_create" as const,
    firstDetectedAt: "2026-08-10T00:00:00.000Z",
    confirmedAt: "2026-08-10T00:00:01.000Z",
  };
  store.applyDelta({ kind: "pull_request", pullRequest: pullRequest("open"), associations: [association] });
  store.applyDelta({ kind: "pull_request", pullRequest: pullRequest("merged"), associations: [association] });

  assert.equal(store.snapshot.pullRequests.length, 1);
  assert.equal(store.snapshot.pullRequests[0].state, "merged");
  assert.equal(store.snapshot.sessionPullRequests.length, 1);
});
