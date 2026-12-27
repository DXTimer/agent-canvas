import type { SourceControlPullRequest } from "./source-control";
export type PullRequestState = "draft" | "open" | "merged" | "closed";

export type PullRequestAttribution = "confirmed" | "inferred";

export type PullRequestEvidenceSource =
  | "github_url"
  | "gh_pr_create"
  | "github_mcp"
  | "branch_reconciliation";

export type GitHubPullRequestRecord = {
  id: string;
  githubHost: string;
  repositoryId: string;
  repositoryNodeId?: string;
  repositoryFullName: string;
  number: number;
  nodeId?: string;
  url: string;
  title: string;
  authorLogin?: string;
  state: PullRequestState;
  isDraft: boolean;
  headRef: string;
  headSha: string;
  baseRef: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
  mergedAt?: string;
  lastSyncedAt: string;
};

export type SessionPullRequestRecord = {
  sessionId: string;
  pullRequestId: string;
  attribution: PullRequestAttribution;
  evidenceSource: PullRequestEvidenceSource;
  providerInstanceId?: string;
  providerKind?: string;
  toolCallId?: string;
  firstDetectedAt: string;
  confirmedAt: string;
};

export type PullRequestStatusHistoryRecord = {
  id: string;
  pullRequestId: string;
  previousState?: PullRequestState;
  state: PullRequestState;
  observedAt: string;
};

export type SessionPullRequestsResponse = {
  sessionId: string;
  linkedPullRequests?: SourceControlPullRequest[];
  pullRequests: GitHubPullRequestRecord[];
  associations: SessionPullRequestRecord[];
  history: PullRequestStatusHistoryRecord[];
};

export type SessionPullRequestSummary = {
  total: number;
  draft: number;
  open: number;
  merged: number;
  closed: number;
};

export function summarizePullRequests(
  pullRequests: readonly Pick<GitHubPullRequestRecord, "state">[],
): SessionPullRequestSummary {
  const summary: SessionPullRequestSummary = {
    total: pullRequests.length,
    draft: 0,
    open: 0,
    merged: 0,
    closed: 0,
  };
  for (const pullRequest of pullRequests) summary[pullRequest.state] += 1;
  return summary;
}
