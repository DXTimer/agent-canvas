import { describe, expect, test } from "bun:test";
import type { FilesystemContextRecord, RuntimeEvent } from "@agent-canvas/shared";
import { detectPullRequestCandidates, parseGitHubRepositoryRemote } from "./detector";

const context: FilesystemContextRecord = {
  id: "context-1",
  hostId: "host-1",
  path: "/repo",
  type: "repo_worktree",
  label: "repo",
  repo: {
    root: "/repo",
    branch: "codex/pr-tracking",
    remote: "git@github.com:DXTimer/agent-canvas.git",
  },
  createdAt: "2026-08-10T00:00:00.000Z",
  lastUsedAt: "2026-08-10T00:00:00.000Z",
};

function toolCall(input: Partial<Extract<RuntimeEvent, { type: "tool_call" }>> = {}) {
  return {
    sessionId: "session-1",
    providerInstanceId: "codex-app-server",
    providerKind: "codex-cli",
    timestamp: "2026-08-10T00:01:00.000Z",
    type: "tool_call",
    toolCallId: "tool-1",
    name: "gh pr create",
    status: "completed",
    input: "gh pr create --fill",
    output: "https://github.com/DXTimer/agent-canvas/pull/42\n",
    ...input,
  } satisfies RuntimeEvent;
}

describe("pull request detector", () => {
  test("extracts a confirmed PR from successful gh output", () => {
    expect(detectPullRequestCandidates(toolCall(), () => context)).toEqual([
      {
        githubHost: "github.com",
        repositoryFullName: "DXTimer/agent-canvas",
        pullRequestNumber: 42,
        pullRequestUrl: "https://github.com/DXTimer/agent-canvas/pull/42",
        attribution: "confirmed",
        evidenceSource: "gh_pr_create",
      },
    ]);
  });

  test("supports structured GitHub MCP results", () => {
    const candidates = detectPullRequestCandidates(
      toolCall({
        name: "github/create_pull_request",
        input: { owner: "DXTimer", repo: "agent-canvas" },
        output: {
          pull_request: { html_url: "https://github.com/DXTimer/agent-canvas/pull/43" },
        },
      }),
      () => context,
    );
    expect(candidates[0]).toMatchObject({ pullRequestNumber: 43, evidenceSource: "github_mcp" });
  });

  test("falls back to branch reconciliation when gh omits its URL", () => {
    expect(detectPullRequestCandidates(toolCall({ output: "created" }), () => context)).toEqual([
      {
        githubHost: "github.com",
        repositoryFullName: "DXTimer/agent-canvas",
        headRef: "codex/pr-tracking",
        attribution: "inferred",
        evidenceSource: "branch_reconciliation",
      },
    ]);
  });

  test("recognizes gh creation inside a shell wrapper", () => {
    expect(
      detectPullRequestCandidates(
        toolCall({
          name: "/bin/zsh -lc 'gh pr create --fill'",
          input: undefined,
          output: "https://github.com/DXTimer/agent-canvas/pull/44",
        }),
        () => context,
      )[0],
    ).toMatchObject({ pullRequestNumber: 44, attribution: "confirmed" });
  });

  test("ignores failed calls and unrelated PR mentions", () => {
    expect(detectPullRequestCandidates(toolCall({ status: "failed" }), () => context)).toEqual([]);
    expect(
      detectPullRequestCandidates(
        toolCall({ name: "Bash", input: "echo done", output: "https://github.com/a/b/pull/1" }),
        () => context,
      ),
    ).toEqual([]);
  });

  test("parses common GitHub remote forms", () => {
    expect(parseGitHubRepositoryRemote("git@github.com:owner/repo.git")).toEqual({
      githubHost: "github.com",
      repositoryFullName: "owner/repo",
    });
    expect(parseGitHubRepositoryRemote("https://github.example.com/owner/repo.git")).toEqual({
      githubHost: "github.example.com",
      repositoryFullName: "owner/repo",
    });
  });
});
