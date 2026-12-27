import { describe, expect, test } from "bun:test";
import { normalizeGitHubPullRequest } from "./github-client";

const payload = {
  number: 42,
  node_id: "PR_node",
  html_url: "https://github.com/DXTimer/agent-canvas/pull/42",
  title: "Track PRs",
  state: "open",
  draft: false,
  created_at: "2026-08-10T00:00:00.000Z",
  updated_at: "2026-08-10T00:00:00.000Z",
  closed_at: null,
  merged_at: null,
  user: { login: "octocat" },
  head: { ref: "feature", sha: "abc" },
  base: {
    ref: "main",
    repo: { id: 100, node_id: "R_node", full_name: "DXTimer/agent-canvas" },
  },
};

describe("GitHub PR normalization", () => {
  test("distinguishes draft, open, merged, and closed", () => {
    expect(normalizeGitHubPullRequest("github.com", { ...payload, draft: true }).state).toBe(
      "draft",
    );
    expect(normalizeGitHubPullRequest("github.com", payload).state).toBe("open");
    expect(
      normalizeGitHubPullRequest("github.com", {
        ...payload,
        state: "closed",
        merged_at: "2026-08-10T00:02:00.000Z",
      }).state,
    ).toBe("merged");
    expect(normalizeGitHubPullRequest("github.com", { ...payload, state: "closed" }).state).toBe(
      "closed",
    );
  });
});
